# Dip-Scale Trend Rider v3

[![make.fun](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/Itachidor1/btc-race-30nov-3/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/Itachidor1/btc-race-30nov-3/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)

A regime-adaptive cbBTC swing bot for the [make.fun BTC trading race](https://make.fun/bounty/btc-race-24h-20261130-0200) (`btc-race-24h-20261130-0200`). It trades Coinbase Wrapped BTC against USDC on 1-minute on-chain bars, long only, starting from $1,000 of paper money.

## Strategy

Three parts, each backtested separately on the dev window before combining:

1. **Two entries for tranche 1 (50% of cash)**
   - *Dip-bounce:* after a 60-minute drop of 0.70% or more, a 15-minute bounce of 0.20% or more while the close sits within 0.40% of the 60-minute low. Buys a sharp dip as it turns, near a local bottom instead of chasing a trend already running.
   - *Momentum fallback:* EMA(20) above EMA(60) with the 30-minute return above +0.30%, the 60-minute return above +0.40% and the 15-minute return above +0.05%. If no dip-bounce ever fires, a clean trend still gets bought.
2. **Scale-in tranche 2 (the rest of the cash):** while holding only tranche 1, if the close falls 0.50% or more below the blended entry cost and the 15-minute return turns back up (+0.15% or more), buy with all remaining cash. A dip after the first entry is a cheaper second entry, not a reason to stop out.
3. **Exits (whole position, always active):**
   - *Trailing stop:* arms at +0.50% over cost, exits when the close falls 1.00% below the highest close since entry.
   - *Stall exit:* if no new 60-bar high prints for 90 bars while the position is +1.50% or better, exit — a trend that stopped making new highs is drifting down.
   - *Hard stop:* −1.20% against the blended entry cost.

Guards: 20-bar cooldown after any exit, no new entries in the last 60 bars of the 1440-bar window, at least 130 bars of history before the first entry.

## Dev-window result (kit grade-local, process driver)

- **Net PnL: +$28.50** on the dev window (3 trades, win rate 100%, max drawdown 0.91%)
- Two executions reproduce byte for byte (deterministic)

## Run it

Node 22, standard library only, no install step:

```sh
node main.ts
```

The bot speaks `agent-fun/bars-replay/v1` (NDJSON on stdin/stdout): `hello` once, then one `batch` per minute, then `done`. It answers every batch with exactly one reply echoing its seq. `vendor/makefun-bars.ts` is the kit SDK shim, copied byte-for-byte unchanged.

## License

MIT — see [LICENSE](LICENSE).
