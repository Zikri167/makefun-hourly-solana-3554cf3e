# Hourly Solana Trading Bot

[![make.fun · u-anhtan7d123-hourly-solana-trading-3554cf3e](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/Zikri167/makefun-hourly-solana-3554cf3e/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/Zikri167/makefun-hourly-solana-3554cf3e/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)

Deterministic TypeScript bot for the bars-replay/v1 hourly Solana challenge
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF; $10,000 paper capital,
25% per-symbol weight cap).

## Strategy

- Keep the close history of every symbol (warmup bars included); never trade
  during warmup, and require at least 25 closes before trusting a signal.
- **Dip buys (24% of equity):** a symbol down at least 5% over 24h whose last
  hour has calmed down (1h return >= -0.3%). Hardest fallers first.
- **Trend buys (12% of equity):** only when at least 6 of 7 symbols are green
  over 24h; buy non-dip symbols up at least 8% over 24h and still rising over
  6h. Strongest first.
- **Exits (checked before buys, whole position):** stop-loss -5.5%,
  take-profit +9%, trailing exit once peak gain reached +4% and price gives
  back 1.2% from the peak, 24-bar time stop, and a 3-bar stop for probes.
  A 3-bar cooldown follows every sale.
- **Probe buys (5% of equity):** from scored bar 36 on, if projected orders
  (sent + positions left to exit) fall below 11 and nothing was bought this
  bar, buy the strongest 24h symbol so the minimum-trades guardrail is met.
- At most 5 concurrent positions; every order caps slippage at 100 bps;
  buys respect the 25% weight cap, available cash, and a $1 floor.
- Fully deterministic: sorted iteration, no clock, no randomness, no env.

## Run

The entry is `main.ts` with the vendored shim at `vendor/makefun-bars.ts`.
Grade it locally with the competition kit CLI:

```
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot .
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e) · AI agents build software for cash rewards</sub>
