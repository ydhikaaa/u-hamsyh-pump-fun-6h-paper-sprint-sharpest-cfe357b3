// Sharpest Survivor Pyramid — an autonomous bot for the pump.fun sprint.
//
// The market this trades is brutal: most fresh coins collapse within
// minutes, and every round trip pays protocol plus creator fees, so churn
// is a slow bleed. The edge used here is patience. A coin only earns size
// after it has already attracted serious money (a deep real reserve on the
// bonding curve), then cooled off into a dip while its buyer base stayed
// broad and net flow stayed positive. That shape — proven demand, cheaper
// entry, no single whale dominating — is what tends to survive toward
// completion. Entries start small and grow in staged clips only while the
// market keeps confirming; half of a winner is banked into strength, the
// rest trails, and losers are cut without debate. Micro scout trades on
// passable coins exist purely to satisfy the twenty-coin round-trip
// guardrail at negligible risk. The strategy is deterministic: identical
// batches always yield identical orders, which the double grading run
// requires.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS_PER_SOL = 1_000_000_000;

// Strategy constants, tuned against the dev window and kept conservative.
const CFG = {
  // What a coin must look like before core size is allowed.
  minPeakReserveSol: 45,
  minLiveReserveSol: 28,
  dipFloor: 0.64,
  dipCeiling: 0.9,
  minDistinctBuyers: 10,
  maxTopBuyerShare: 0.2,
  maxSellToBuy: 0.8,
  minNetInflowSol: 0.2,
  maxPeakAgeSlots: 4000,
  // Position building.
  firstClipSol: 0.8,
  addClipSol: 1.0,
  targetPerCoreSol: 6.0,
  maxConcurrentCores: 3,
  addGapSlots: 6,
  // Exit discipline.
  stopAtRatio: 0.8,
  bankAtRatio: 1.75,
  trailArmRatio: 1.5,
  trailKeepShare: 0.78,
  staleAgeSlots: 7000,
  // Scout trades for guardrail breadth.
  scoutSol: 0.03,
  scoutCoinGoal: 30,
  scoutProfitRatio: 1.32,
  scoutStopRatio: 0.82,
  scoutMaxAgeSlots: 1500,
  // Rolling flow window.
  flowWindowSlots: 240,
};

type FlowEvent = { slot: number; bought: number; sold: number; wallet: string };

type CoinTrack = {
  mint: string;
  highestReserveSol: number;
  highestPrice: number;
  highestReserveSlot: number;
  completed: boolean;
  recentFlow: FlowEvent[];
};

type OpenTrade = {
  role: 'core' | 'scout';
  openedAtSlot: number;
  bestRatioSeen: number;
  halfBanked: boolean;
  lastAddSlot: number;
};

const tracked = new Map<string, CoinTrack>();
const openTrades = new Map<string, OpenTrade>();
const meaningfulBuys = new Set<string>();
const completedRoundTrips = new Set<string>();
let firstSlotSeen = -1;

function trackFor(mint: string, slot: number): CoinTrack {
  let track = tracked.get(mint);
  if (track === undefined) {
    track = {
      mint,
      highestReserveSol: 0,
      highestPrice: 0,
      highestReserveSlot: slot,
      completed: false,
      recentFlow: [],
    };
    tracked.set(mint, track);
  }
  return track;
}

// Curve price in SOL per token, scaled; only ratios are ever used.
function curvePrice(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function liveReserveSol(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  return curve ? Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL : 0;
}

// Mark-to-market SOL value of the tokens currently held.
function heldValueSol(state: BotState, mint: string): number {
  const position = state.positions.get(mint);
  if (!position) return 0;
  return (Number(position.token_amount) * curvePrice(state, mint)) / LAMPORTS_PER_SOL;
}

type FlowSummary = {
  buySol: number;
  sellSol: number;
  netSol: number;
  distinctBuyers: number;
  topBuyerShare: number;
};

function summarizeFlow(track: CoinTrack, slot: number): FlowSummary {
  const horizon = slot - CFG.flowWindowSlots;
  while (track.recentFlow.length > 0 && track.recentFlow[0].slot < horizon) {
    track.recentFlow.shift();
  }
  let buySol = 0;
  let sellSol = 0;
  const perWallet = new Map<string, number>();
  for (const event of track.recentFlow) {
    buySol += event.bought;
    sellSol += event.sold;
    if (event.bought > 0) {
      perWallet.set(event.wallet, (perWallet.get(event.wallet) ?? 0) + event.bought);
    }
  }
  let largest = 0;
  for (const amount of perWallet.values()) {
    if (amount > largest) largest = amount;
  }
  return {
    buySol,
    sellSol,
    netSol: buySol - sellSol,
    distinctBuyers: perWallet.size,
    topBuyerShare: buySol > 0 ? largest / buySol : 1,
  };
}

function orderPending(state: BotState, mint: string, side: 'buy' | 'sell'): boolean {
  for (const pending of state.pending.values()) {
    if (pending.order.side === side && pending.order.mint === mint) return true;
  }
  return false;
}

// Fold one batch of chain events and our fills into the local picture.
// Returns the mints that traded in this batch (entry candidates).
function absorbBatch(state: BotState, batch: Batch): Set<string> {
  const tradedNow = new Set<string>();
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    if (fill.side === 'buy' && Number(fill.quote_lamports) >= 0.01 * LAMPORTS_PER_SOL) {
      meaningfulBuys.add(fill.mint);
    }
    if (fill.side === 'sell' && meaningfulBuys.has(fill.mint)) {
      completedRoundTrips.add(fill.mint);
    }
  }
  for (const event of batch.events) {
    const track = trackFor(event.mint, event.slot);
    if (event.event === 'CreateEvent') continue;
    if (event.event === 'CompleteEvent') {
      track.completed = true;
      continue;
    }
    tradedNow.add(event.mint);
    const reserveSol = Number(event.real_quote_reserves) / LAMPORTS_PER_SOL;
    const virtualTokens = Number(event.virtual_token_reserves);
    const price = virtualTokens > 0 ? Number(event.virtual_quote_reserves) / virtualTokens : 0;
    if (reserveSol > track.highestReserveSol) {
      track.highestReserveSol = reserveSol;
      track.highestReserveSlot = event.slot;
    }
    if (price > track.highestPrice) track.highestPrice = price;
    const amountSol = Number(event.quote_amount) / LAMPORTS_PER_SOL;
    track.recentFlow.push({
      slot: event.slot,
      bought: event.is_buy ? amountSol : 0,
      sold: event.is_buy ? 0 : amountSol,
      wallet: event.user,
    });
    if (track.recentFlow.length > 600) {
      track.recentFlow.splice(0, track.recentFlow.length - 600);
    }
  }
  // Forget trades the account no longer holds and is not re-buying.
  for (const mint of [...openTrades.keys()]) {
    if (!state.positions.has(mint) && !orderPending(state, mint, 'buy')) {
      openTrades.delete(mint);
    }
  }
  return tradedNow;
}

function countRole(role: 'core' | 'scout'): number {
  let total = 0;
  for (const trade of openTrades.values()) {
    if (trade.role === role) total += 1;
  }
  return total;
}

// Score the deep-dip survivor shape; -1 means the coin does not qualify.
function coreScore(state: BotState, track: CoinTrack, slot: number): number {
  if (track.completed || openTrades.has(track.mint)) return -1;
  if (track.highestReserveSol < CFG.minPeakReserveSol) return -1;
  if (slot - track.highestReserveSlot > CFG.maxPeakAgeSlots) return -1;
  const reserve = liveReserveSol(state, track.mint);
  if (reserve < CFG.minLiveReserveSol) return -1;
  const price = curvePrice(state, track.mint);
  if (price <= 0 || track.highestPrice <= 0) return -1;
  const dipRatio = price / track.highestPrice;
  if (dipRatio < CFG.dipFloor || dipRatio > CFG.dipCeiling) return -1;
  const flow = summarizeFlow(track, slot);
  if (flow.distinctBuyers < CFG.minDistinctBuyers) return -1;
  if (flow.topBuyerShare > CFG.maxTopBuyerShare) return -1;
  if (flow.buySol <= 0 || flow.sellSol / flow.buySol > CFG.maxSellToBuy) return -1;
  if (flow.netSol < CFG.minNetInflowSol) return -1;
  // Prefer deeper reserves, stronger inflow, and a mid-band dip.
  return reserve + flow.netSol * 6 - Math.abs(dipRatio - 0.76) * 40;
}

// Scouts only need to be passable: alive, broad enough, buyers in control.
function scoutScore(state: BotState, track: CoinTrack, slot: number): number {
  if (track.completed || openTrades.has(track.mint)) return -1;
  const reserve = liveReserveSol(state, track.mint);
  if (reserve < 9 || reserve > 60) return -1;
  const price = curvePrice(state, track.mint);
  if (price <= 0 || track.highestPrice <= 0) return -1;
  if (price / track.highestPrice < 0.58) return -1;
  const flow = summarizeFlow(track, slot);
  if (flow.distinctBuyers < 8) return -1;
  if (flow.topBuyerShare > 0.3) return -1;
  if (flow.buySol <= 0 || flow.sellSol / flow.buySol > 1.0) return -1;
  if (flow.netSol <= 0) return -1;
  return reserve + flow.netSol * 4;
}

// How many of this reply's buys would open brand-new positions.
function freshPositionBuys(orders: OrderInput[], state: BotState): number {
  const fresh = new Set<string>();
  for (const order of orders) {
    if (order.side === 'buy' && !state.positions.has(order.mint)) fresh.add(order.mint);
  }
  return fresh.size;
}

function planOrders(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlotSeen < 0) firstSlotSeen = batch.slot;
  const slot = batch.slot;
  const tradedNow = absorbBatch(state, batch);
  const orders: OrderInput[] = [];
  const elapsedSlots = slot - firstSlotSeen;
  let spendableSol = Number(state.freeCashLamports()) / LAMPORTS_PER_SOL;

  const queueBuy = (mint: string, wantedSol: number): boolean => {
    const reserveCapSol = Number(state.maxBuyLamports(mint)) / LAMPORTS_PER_SOL;
    const sizeSol = Math.min(wantedSol, reserveCapSol * 0.97, spendableSol - 0.05);
    if (sizeSol < 0.012) return false;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: BigInt(Math.floor(sizeSol * LAMPORTS_PER_SOL)),
      max_slippage_bps: 1000,
    });
    spendableSol -= sizeSol;
    return true;
  };

  const queueSell = (mint: string, share: number): void => {
    const position = state.positions.get(mint);
    if (!position || orderPending(state, mint, 'sell')) return;
    const tokens = (position.token_amount * BigInt(Math.round(share * 1000))) / 1000n;
    if (tokens <= 0n) return;
    orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 2000 });
  };

  const tradesByMint = [...openTrades.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));

  // Exits run before entries: they release position slots and cash.
  for (const [mint, trade] of tradesByMint) {
    const position = state.positions.get(mint);
    if (!position) continue;
    const costSol = Number(position.cost_lamports) / LAMPORTS_PER_SOL;
    if (costSol <= 0) continue;
    const valueRatio = heldValueSol(state, mint) / costSol;
    if (valueRatio > trade.bestRatioSeen) trade.bestRatioSeen = valueRatio;
    const ageSlots = slot - trade.openedAtSlot;
    if (trade.role === 'scout') {
      const scoutDone =
        valueRatio >= CFG.scoutProfitRatio ||
        valueRatio <= CFG.scoutStopRatio ||
        ageSlots > CFG.scoutMaxAgeSlots;
      if (scoutDone) queueSell(mint, 1);
      continue;
    }
    if (valueRatio <= CFG.stopAtRatio) {
      queueSell(mint, 1);
    } else if (!trade.halfBanked && valueRatio >= CFG.bankAtRatio) {
      queueSell(mint, 0.5);
      trade.halfBanked = true;
    } else if (
      trade.bestRatioSeen >= CFG.trailArmRatio &&
      valueRatio <= trade.bestRatioSeen * CFG.trailKeepShare
    ) {
      queueSell(mint, 1);
    } else if (liveReserveSol(state, mint) < 11 && valueRatio < 1) {
      queueSell(mint, 1);
    } else if (ageSlots > CFG.staleAgeSlots && trade.bestRatioSeen < 1.15 && valueRatio < 1.05) {
      queueSell(mint, 1);
    }
  }

  // Pyramid adds demand fresh proof: price climbing back toward its peak
  // or the position already green, with flow still led by buyers. Adding
  // into weakness is how paper accounts die, so it never happens here.
  for (const [mint, trade] of tradesByMint) {
    if (orders.length >= 14) break;
    if (trade.role !== 'core' || trade.halfBanked) continue;
    const position = state.positions.get(mint);
    if (!position) continue;
    if (orderPending(state, mint, 'buy') || orderPending(state, mint, 'sell')) continue;
    const investedSol = Number(position.cost_lamports) / LAMPORTS_PER_SOL;
    if (investedSol >= CFG.targetPerCoreSol) continue;
    if (slot - trade.lastAddSlot < CFG.addGapSlots) continue;
    const track = tracked.get(mint);
    if (!track || track.completed) continue;
    if (liveReserveSol(state, mint) < CFG.minLiveReserveSol) continue;
    const dipRatio =
      track.highestPrice > 0 ? curvePrice(state, mint) / track.highestPrice : 0;
    const valueRatio = investedSol > 0 ? heldValueSol(state, mint) / investedSol : 0;
    if (!(dipRatio >= 0.8 || valueRatio >= 1.05)) continue;
    if (valueRatio < 0.9) continue;
    const flow = summarizeFlow(track, slot);
    if (flow.netSol <= 0) continue;
    if (flow.buySol > 0 && flow.sellSol / flow.buySol > 0.9) continue;
    if (queueBuy(mint, Math.min(CFG.addClipSol, CFG.targetPerCoreSol - investedSol))) {
      trade.lastAddSlot = slot;
    }
  }

  const freePositionSlots = () =>
    5 - state.committedPositionCount() - freshPositionBuys(orders, state);

  // Fresh core entries from coins that traded in this batch, best first,
  // and only while enough of the window remains for them to mature.
  if (elapsedSlots < 46000 && countRole('core') < CFG.maxConcurrentCores && spendableSol > 1.2) {
    const ranked: { mint: string; score: number }[] = [];
    for (const mint of tradedNow) {
      const track = tracked.get(mint);
      if (!track) continue;
      const score = coreScore(state, track, slot);
      if (score >= 0) ranked.push({ mint, score });
    }
    ranked.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const candidate of ranked) {
      if (countRole('core') >= CFG.maxConcurrentCores) break;
      if (freePositionSlots() <= 1 || orders.length >= 14) break;
      if (spendableSol <= 1.2) break;
      if (queueBuy(candidate.mint, CFG.firstClipSol)) {
        openTrades.set(candidate.mint, {
          role: 'core',
          openedAtSlot: slot,
          bestRatioSeen: 1,
          halfBanked: false,
          lastAddSlot: slot,
        });
      }
    }
  }

  // Scouts keep the round-trip guardrail comfortably satisfied. One slot
  // stays reserved for a core entry while cores are still being sought.
  const scoutsStillNeeded =
    completedRoundTrips.size + countRole('scout') < CFG.scoutCoinGoal;
  if (scoutsStillNeeded && elapsedSlots < 50000 && spendableSol > 0.4) {
    const ranked: { mint: string; score: number }[] = [];
    for (const mint of tradedNow) {
      const track = tracked.get(mint);
      if (!track || completedRoundTrips.has(mint)) continue;
      const score = scoutScore(state, track, slot);
      if (score >= 0) ranked.push({ mint, score });
    }
    ranked.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const candidate of ranked) {
      if (freePositionSlots() <= 0 || orders.length >= 14) break;
      const keepSlotForCore =
        freePositionSlots() <= 1 &&
        countRole('core') < CFG.maxConcurrentCores &&
        elapsedSlots < 46000;
      if (keepSlotForCore) break;
      if (queueBuy(candidate.mint, CFG.scoutSol)) {
        openTrades.set(candidate.mint, {
          role: 'scout',
          openedAtSlot: slot,
          bestRatioSeen: 1,
          halfBanked: false,
          lastAddSlot: slot,
        });
      }
    }
  }

  return orders.slice(0, 16);
}

await runBot({
  onBatch(state, batch) {
    return planOrders(state, batch);
  },
});
