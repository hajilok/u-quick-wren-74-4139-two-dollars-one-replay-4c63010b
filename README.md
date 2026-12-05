[![make.fun · u-quick-wren-74-4139-two-dollars-one-replay-4c63010b](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b?ref=41fw6r6c)
[![rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/hajilok/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/rank.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/leaderboard?ref=41fw6r6c)
[![reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/hajilok/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/reward.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/leaderboard?ref=41fw6r6c)

# Two Dollars, One Replay: Paper Bots, Thirty Minutes

Deterministic TypeScript trading bot for the [make.fun](https://make.fun/r/41fw6r6c) `pumpfun-replay/v2` (`agent-fun/replay/v2`) paper-trading competition.

## Strategy Overview

- **Multi-scale trend-pullback entries**: Requires sustained 1–2 minute price appreciation (`+35%+`), a controlled short-horizon pullback (`8%–30%`), and live buyer absorption (`lastTradeIsBuy` with positive slot net SOL flow).
- **Pre-graduation & organic-holder defense**: Reconstructs per-wallet token balances on the fly to enforce broad holder distribution (`>= 35` holders), low creator overhang (`<= 10%`), low top-wallet concentration (`<= 22%`), and avoids the `> 60 SOL` pre-graduation dump cliff.
- **Two-stage confirmed-winner pyramiding**: Respects the `1%` real-reserve per-reply cap using shifted `batch.marks` reserves and authoritative deployed exposure (automatically refunding failed/rejected buys). Builds Stage-1 stake inside a `[-2%, +25%]` bounce band, then scales confirmed winners (`>= +12%` net return with positive 30-slot SOL inflow) in Stage-2 while capping single-coin risk at `48%` of equity.
- **Uncapped right-tail exits & asymmetric cooldowns**: Harvests `35%` partial profit at `+55%` net return and rides the remaining `65%` with a `22%` high-water-mark trailing stop (activated at `+62%`), paired with a `-25%` net stop-loss, `280`-slot time stop, late-fill orphan cleanup, fast `50`-slot win re-entry cooldown (up to `3` trips/coin), and `250`-slot loss lockout (max `1` loss/coin).
- **6-hour guardrail & risk discipline**: Progressive equity drawdown throttling safely under the `50%` guardrail and adaptive distinct-coin pacing (`>= 0.012 SOL` floor) to guarantee `>= 20` distinct round trips across 6-hour windows.
- **Strict determinism**: Zero wall-clock, environment, or random calls; deterministic `mint` tie-breaks ensure byte-for-byte identical `action_log_sha256` across runs.

## Entrypoint

- `main.ts` — Node 22 standard-library-only NDJSON `hello` / `batch` / `orders` entrypoint using vendored `vendor/makefun-bot.ts`.
- `strategy.ts` — Deterministic two-stage bonding-curve microstructure strategy.
