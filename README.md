# Tidebreaker — deep-curve dip-pyramid bot

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/jewellrydev/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/jewellrydev/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

A deterministic paper-trading bot for make.fun's pump.fun 6-hour replay
(`pumpfun-replay/v2`, 10 SOL paper capital, ranked by net PnL). No real
funds are traded.

## Strategy

Most pump.fun coins bleed, and round-trip fees are about 2.5%, so chasing
momentum is a fee donation. Tidebreaker trades the one pattern that survives
those fees on the dev tape:

- **Deep curves only** — real SOL reserve at least 30, so the harness's
  1%-of-reserve order cap still allows meaningful size, with heavy two-sided
  flow (at least 4 SOL and 8 distinct buyers in the last 50 slots).
- **Buy the mild dip** — entry after a 2–15% dip over 50 slots while buy
  flow stays balanced (42–74%): proven demand, temporarily cheap.
- **Dip-pyramid into proven flow** — add on further dips below cost while
  flow holds up, capped at 30% of equity per coin; probe size scales with
  equity so wins compound.
- **Fast harvest** — sell everything at +4% mark-to-cost and repeat; cut at
  −18%, exit stale or long-flat positions, and cool down 3,000 slots before
  re-entering the same mint.
- **Hard cash floor** — no buy may push free cash below 0.45 SOL.
- **Guardrail pace** — if distinct-mint round trips fall behind the pace
  needed for the 20-mint minimum in a 6-hour window, entry loosens with
  smaller probes.

## Layout

- `main.ts` — the bot (strategy + protocol glue), run as `node main.ts`.
- `vendor/makefun-bot.ts` — the kit's zero-dependency replay shim, copied
  unchanged.

Deterministic: no clock, no randomness, no network, no environment reads.
