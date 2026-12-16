# Reserve-boundary ladder — pump.fun 6H paper sprint

[![competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/mikeytenji/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/mikeytenji/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for make.fun's `pumpfun-replay`
template (`pumpfun-forward-6h`, ranked by net PnL). Paper money
only; no real funds are traded.

## How it works

The harness opens with a hello (bankroll, caps, fees), then streams
one batch per slot with that slot's curve events, marks and fills;
the bot answers each batch with the orders decided on that slot.
Decisions use only data already delivered, and nothing reads a
clock, the environment or a random source, so two runs over the
same stream produce identical orders.

- **Seeds** go to very young curves that already hold a meaningful
  real SOL reserve, reached through a handful of distinct buyers
  with the creator barely buying and never selling — organic
  launches with real supply behind them.
- **Adds concentrate**: nearly every batch, at most of the
  per-batch reserve cap, mainly into the held curve with the
  deepest recorded reserve, sized against current equity so banked
  profit compounds into later ladders.
- **Cuts** trigger when a seed fails to grow its recorded reserve
  several-fold inside the progress window, collapses from its
  peak, or goes stale. Exits are sliced so each slice's proceeds
  stay inside the real reserve it fills against.
- **Harvest**: once the recorded reserve is high (or the real
  token side is drained), the bot skims a micro-chunk every batch,
  clamped to the reserve, banking profit while a core rides.
- **Probes**: small round trips on liquid curves, paced across the
  window, keep the distinct-coin guardrail fed if the main ladder
  touches too few coins.

## Layout

- `main.ts` — the strategy (run by the grader as `node main.ts`)
- `vendor/makefun-bot.ts` — the official replay SDK shim, vendored
- `LICENSE` — MIT
