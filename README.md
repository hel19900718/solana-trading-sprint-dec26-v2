# Solana Trading Sprint — Dec 26 (v2)

![make.fun](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)
![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/hel19900718/solana-trading-sprint-dec26-v2/rank.svg)
![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/hel19900718/solana-trading-sprint-dec26-v2/reward.svg)

Entry for the make.fun bounty [Hourly Solana Trading Bot Sprint (Dec 26)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2) — free entry, top 10 paid.

## Strategy: Wave 2 filtered cross-sectional momentum

Universe: FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF (7 symbols, 1h bars, $10,000 USDC paper capital, long only, 25% max weight per symbol, 10 bps fees).

Every 12 hourly bars the bot rebalances: it ranks the universe by trailing 12-bar return and holds the top 3. A symbol is bought only when **both** its 12-bar return and its 3-bar return are positive, so it never chases a symbol that rallied half a day ago but is already rolling over. A third filter requires the 12-bar return to beat 1% (`MIN_RETURN_BPS=100`): a barely-positive 12-bar return is usually noise.

Two robustness rules:

- **Hold hysteresis (`KEEP_RANK=5`)** — a held symbol is kept while it still ranks in the top 5, so a rebalance does not churn a position on a one-place rank change.
- **Whipsaw guard (12 bars)** — a symbol sold for weakness cannot be bought back within 12 bars.

Order timing: sells go out on the rebalance bar and buys on the next batch, because a sell's proceeds only land at the next open and can never fund a buy in the same reply. Positions that are kept are never resized. Buys split available cash evenly across the incoming symbols, each capped at 25% of equity, and nothing is bought below the minimum notional.

Determinism: no clock, no environment reads, no randomness — return comparisons use BigInt cross-multiplication, so the two grading runs produce identical action logs.

## Local results (kit dev window)

Graded with the kit's own grader (`node cli/makefun.mjs grade-local --kit . --bot . --driver process`).

| Version | Net PnL | Trades | Win rate | Max drawdown | Guardrails |
| ------- | ------- | ------ | -------- | ------------ | ---------- |
| v1 (no 1% filter) | +$20.06 | 19 | 27.27% | 2.69% | met |
| v2 (+ MIN_RETURN_BPS=100) | +$68.12 | 15 | 33.33% | 2.22% | met |

v2 action log reproduced byte for byte on regrade. The final window is a different 72h forward window, so dev numbers are only a guide. No parameters were tuned to chase the dev score — the 1% filter is the single documented improvement from v1 to v2.

## Files

- `main.ts` — the bot (bars-replay/v1, `runBars` from the kit SDK)
- `vendor/makefun-bars.ts` — kit SDK, byte-identical to `sdk/makefun-bars.ts`
- `.makefun/owner.json` — payout wallet
- `LICENSE` — MIT
