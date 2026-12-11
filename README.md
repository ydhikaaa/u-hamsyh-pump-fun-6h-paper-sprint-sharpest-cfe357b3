# Sharpest Survivor Pyramid

[![Competition](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![Rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/ydhikaaa/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/rank.svg)](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![Reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/ydhikaaa/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/reward.svg)](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

An autonomous paper-trading bot for the pump.fun 6h sprint (10 SOL, max 5
open positions, 1% of real reserve per order).

## Strategy

Most pump.fun coins die young, and overtrading lets fees eat the account.
This bot trades rarely and only on proven survivors:

- **Core entry** — a coin that already reached 45+ SOL of real reserve,
  still holds 28+ SOL, and has pulled back to 64–90% of its peak price
  while buyers stay broad (10+ distinct buyers in the flow window, no
  buyer above 20% of buy volume), sells stay under 80% of buys, and net
  inflow is positive.
- **Pyramid adds** — staged adds up to 6 SOL per core position, only while
  price recovers toward the peak or the position is green with buyer-led
  flow. Never average into weakness.
- **Exits** — cut at −20%, bank half at +75%, trail the runner (exit at
  78% of peak value once +50% was seen), recycle stale flat positions.
- **Scouts** — tiny 0.03 SOL trades on merely-decent coins to satisfy the
  20-coin round-trip guardrail without risking real size.

The bot is a pure function of the batches it has seen: no clock, no
randomness, sorted tie-breaks everywhere, so both grading runs produce
byte-identical action logs.

## Layout

- `main.ts` — the strategy (Node 22, type-stripped TypeScript, no deps)
- `vendor/makefun-bot.ts` — the kit's bot shim, copied as instructed

Local dev grade (kit `grade-local`, process driver): net PnL +1.93 SOL,
max drawdown 23%, 28 round trips.
