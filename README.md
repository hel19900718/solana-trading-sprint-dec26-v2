# Hourly Solana Trading Bot Sprint (Dec 26)

![make.fun bounty](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)
![make.fun rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/hel19900718/solana-trading-sprint-dec26-v2/rank.svg)
![make.fun reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/hel19900718/solana-trading-sprint-dec26-v2/reward.svg)

Entry for the [Hourly Solana Trading Bot Sprint (Dec 26)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2) on make.fun — a free-entry, deterministic TypeScript trading bot scored on hourly Solana token bars.

## Strategy: filtered momentum, long-only

Universe: FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF. Starting capital $10,000 USDC, 10 bps fees, single-asset cap 25% of equity.

Every 12 bars the bot rebalances:

1. **Rank candidates first, then pick**: only symbols passing all three confirmations — trailing 12-bar return positive, clearing **1%** (`MIN_RETURN_BPS = 100`), and trailing 3-bar return positive — enter the ranking, best-first by 12-bar return (compared exactly with BigInt cross-multiplication, ties keep universe order). The whipsaw guard is applied to this ranking: a symbol sold within the last 12 bars is dropped from it.
2. **Target portfolio**: every held symbol still in the candidates' top 5 (`KEEP_RANK = 5`) is kept; unheld candidates fill the remaining slots in rank order, up to 3 slots (capped by `max_open_positions`).
3. **Sells**: on a rebalance bar, every held symbol outside the target portfolio is sold in full.
4. **Order timing**: when a rebalance bar has no sell, the fresh target symbols are bought on the same bar; when it has a sell, the target is stashed and bought on the next batch, so sell proceeds are only spendable at the next open. Buy sizing: free slots = slots minus current holdings; only the first free-slots fresh symbols are bought, available cash split evenly among them, each capped at 25% of equity and skipped below the minimum notional. Buys use `MAX_SLIPPAGE_BPS = 10000`. Held positions are never topped up.
5. **Determinism**: no clock, no environment, no randomness. First rebalance is at the later of the 12-bar lookback and the warm-up length.

`main.ts` runs on the kit's `agent-fun/bars-replay/v1` harness via the vendored SDK (`vendor/makefun-bars.ts`).

## Local grades (kit `grade-local`, `--driver process`, dev window)

| Version | Net PnL | Trades | Win rate | Max drawdown | Compliant |
| --- | --- | --- | --- | --- | --- |
| v1 (no 1% filter) | +$20.06 | 19 | 27.3% | 2.69% | yes (≥8 trades, ≤25% DD) |
| v2 (+`MIN_RETURN_BPS = 100`) | +$68.12 | 15 | 33.3% | 2.22% | yes (≥8 trades, ≤25% DD) |

v1 → v2: added the `MIN_RETURN_BPS = 100` filter — a candidate's trailing 12-bar return must clear 1% (checked exactly in integers, `now * 10000 > then * 10100`), not merely be positive — to drop weak, flat-momentum entries that churn through fees.

Both runs are deterministic: the bot's two grading executions produce byte-identical action logs.

## Files

- `main.ts` — the strategy (entrypoint)
- `vendor/makefun-bars.ts` — the kit SDK, byte-identical to the kit
- `.makefun/owner.json` — payout wallet claim
- `LICENSE` — MIT
