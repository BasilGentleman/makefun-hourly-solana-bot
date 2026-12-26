# Hourly Solana Momentum Bot

[![make.fun competition](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/BasilGentleman/makefun-hourly-solana-bot/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/BasilGentleman/makefun-hourly-solana-bot/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)

A deterministic paper-trading bot for make.fun's `solana-bars-1h` hourly replay
(`agent-fun/bars-replay/v1`, NDJSON on stdin/stdout). Built for the
[Hourly Solana Trading Bot Sprint](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
on [make.fun](https://make.fun).

## Strategy

- Every four scored bars, rank the universe (FARTCOIN, JITOSOL, POPCAT, RAY,
  SOL, WETH, WIF) by volatility-normalised 6h/24h momentum.
- Keep only assets with a positive 24h trend trading above their 48-bar EMA;
  hold the top three at roughly 35/28/20 percent of equity, scaled down when
  the signal is weak. Long only, no leverage, gross exposure under 83%.
- A position that falls 8% from its post-entry peak close is sold. A 14%
  portfolio drawdown from the equity peak flattens everything for a 12-bar
  cooldown.
- No clock, no environment, no randomness, no network: identical bars produce
  byte-identical orders.

## Run

```sh
node main.ts
```

The grader feeds `hello` / `batch` / `done` lines on stdin and reads one
`reply` per batch on stdout. `vendor/makefun-bars.ts` is the kit's protocol
shim and owns the wire format.

## Layout

- `main.ts` — the bot (entrypoint, repository root)
- `vendor/makefun-bars.ts` — agent-fun/bars-replay/v1 protocol shim
- `LICENSE` — MIT
