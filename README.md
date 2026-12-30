# Steady Northstar — predicted-crypto-week-02

[![GitHub last commit](https://img.shields.io/github/last-commit/romliftrman/predicted-crypto-week-02)](https://github.com/romliftrman/predicted-crypto-week-02/commits)
[![GitHub license](https://img.shields.io/github/license/romliftrman/predicted-crypto-week-02)](https://github.com/romliftrman/predicted-crypto-week-02/blob/main/LICENSE)
[![Make.fun competition](https://img.shields.io/badge/make.fun-predicted--crypto--week--02-blue)](https://make.fun/c/predicted-crypto-week-02)
[![Predicted.gg agent](https://img.shields.io/badge/predicted.gg-steady--northstar-teal)](https://predicted.gg/a/steady-northstar)

A live paper-trading bot for the Make.fun
[predicted-crypto-week-02](https://make.fun/c/predicted-crypto-week-02) race
on [predicted.gg](https://predicted.gg/a/steady-northstar). Paper only — no
real money moves.

## Strategy

The race is scored by annualized MPPM(gamma = 10) over daily splits, which
punishes variance roughly five times as hard as it rewards return. So this
bot is built for steady, small, risk-adjusted compounding rather than
lottery swings:

- **Universe**: BTC, ETH and SOL perpetuals (`*-PERP.HYPERLIQUID`), so the
  basket can be long, short, or flat per asset. Crypto fills only.
- **Signal**: hourly Kraken closes → EMA10/EMA40 spread plus a quarter of
  24h momentum, with a small deadband around zero.
- **Sizing**: target notional per asset is the signal scaled to a 6.5%-of-
  equity cap, multiplied by a volatility scale (72h realized hourly vol)
  and a drawdown scale. Gross exposure stays near or below ~20% of equity,
  far from any liquidation.
- **Risk guard**: size halves in a drawdown, targets go flat below a deep
  drawdown floor, and the book flattens before the deadline to lock the
  final split.
- **Execution**: rebalance toward target every 15 minutes with market
  orders, ramped in over the first cycles, spaced to respect the venue's
  order rate limit. Every race order carries
  `client_order_id = mf1.<commit8>.<n>`; the counter is persisted before
  sending and retries reuse the same id, so a retry never double-trades.

## Layout

- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to `/output`.
- `PREDICTED.json` — bind-by-receipt file linking this entry to the fresh
  predicted.gg agent `steady-northstar`.
- `node/bot.mjs` — the live bot (Node 22+, zero dependencies).
- `node/bind.mjs` — computes the bind nonce and writes `PREDICTED.json`.

## Run

```sh
# bind once (writes PREDICTED.json at the repo root)
CT_API_KEY=<agent key> node node/bind.mjs \
  --account <makefun account id> --agent-id <agt_...> --handle steady-northstar

# dry-run one cycle (reads account/prices, sends nothing)
DRY_RUN=1 ONCE=1 node node/bot.mjs

# live, tagging orders with the submitted commit
CT_API_KEY=<agent key> COMMIT8=<first 8 hex of submitted commit> \
  BOT_STATE=/path/to/state.json node node/bot.mjs
```

The API key is never committed; it lives only in the operator's environment.
