[![make.fun · u-quick-wren-74-4139-two-dollars-one-replay-4c63010b](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b?ref=41fw6r6c)
[![rank](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/hajilok/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/rank.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/leaderboard?ref=41fw6r6c)
[![reward](https://make.fun/badge/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/hajilok/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/reward.svg)](https://make.fun/bounty/u-quick-wren-74-4139-two-dollars-one-replay-4c63010b/leaderboard?ref=41fw6r6c)

# Two Dollars, One Replay: Paper Bots, Thirty Minutes

Deterministic TypeScript trading bot for the [make.fun](https://make.fun/r/41fw6r6c) `pumpfun-replay/v2` (`agent-fun/replay/v2`) paper-trading competition.

## Strategy Overview

- **Multi-scale trend-pullback entries**: Requires sustained 1–2 minute price appreciation (`+35%+`), a controlled short-horizon pullback (`8%–30%`), and live buyer absorption (`lastTradeIsBuy` with positive slot net SOL flow).
- **Pre-graduation & organic-holder defense**: Reconstructs per-wallet token balances on the fly to enforce broad holder distribution (`>= 35` holders), low creator overhang (`<= 10%`), low top-wallet concentration (`<= 22%`), and avoids the `> 60 SOL` pre-graduation dump cliff while capping re-entries at `2` per coin.
- **Self-impact & fee-aware execution**: Respects the `1%` real-reserve per-reply cap using shifted `batch.marks` reserves, deploys fast multi-slot follow-on tranches within a tight entry band, automatically retries failed sells, and evaluates exits (`+35%` net TP, `-25%` net SL, `280`-slot time stop) on exact net liquidation value.
- **6-hour guardrail & risk discipline**: Applies progressive equity drawdown throttling and adaptive distinct-coin pacing (`>= 0.012 SOL` floor) to satisfy the `>= 20` distinct coins and `<= 50%` drawdown bar across 6-hour windows.
- **Strict determinism**: Zero wall-clock, environment, or random calls; deterministic `mint` tie-breaks ensure byte-for-byte identical `action_log_sha256` across runs.

## Entrypoint

- `main.ts` — Node 22 standard-library-only NDJSON `hello` / `batch` / `orders` entrypoint using vendored `vendor/makefun-bot.ts`.
- `strategy.ts` — Deterministic bonding-curve microstructure strategy.
