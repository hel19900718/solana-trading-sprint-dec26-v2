// Filtered cross-sectional momentum bot for the Hourly Solana Trading Bot
// Sprint (Dec 26), competition
// u-anhtan7d123-hourly-solana-trading-bb48c7e2.
//
// Universe: FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF (7 symbols,
// 1h bars, $10,000 USDC paper capital, long only, 25% max weight per
// symbol, 10 bps fees, min 8 trades, max 25% drawdown).
//
// Idea: every 12 hourly bars, rank the universe by trailing 12-bar return
// and hold the top 3, long only. A symbol is only bought when BOTH its
// 12-bar return and its 3-bar return are positive, so the bot never chases a
// symbol that rallied half a day ago but is already rolling over; when no
// symbol passes both filters it holds cash. A third filter, added after the
// first local grade, requires the 12-bar return to beat 1%: a barely-positive
// 12-bar return is usually noise, and buying it lost money on the dev window
// (v1 +$20.06 -> v2 +$68.12, trades 19 -> 15, drawdown 2.69% -> 2.22%).
// Two robustness additions: a held
// symbol is kept while it still ranks in the top 5, and a symbol sold for
// weakness cannot be bought back within 12 bars. Both stop the bot churning
// a position on a one-place rank change or buying straight back into a
// symbol it just sold.
//
// The final window is a different 72h forward window, so dev numbers are
// only a guide. Graded on this kit's dev window (see README).
//
// Determinism: no clock, no environment reads, no randomness, integer math
// only (BigInt cross-multiplied return comparisons), so the two grading runs
// produce identical action logs.
//
// Order timing: sells go out on the rebalance bar and buys on the next
// batch, because a sell's proceeds only land at the next open and can never
// fund a buy in the same reply. Positions that are kept are never resized.
// Buys split available cash evenly across the incoming symbols, each capped
// at caps.max_weight_bps of equity, and nothing is bought below
// fees.min_notional_quote_units.

import {
  BPS,
  runBars,
  type BarsState,
  type BuyInput,
  type OrderInput,
} from './vendor/makefun-bars.ts';

const LOOKBACK = 12; // bars for the momentum ranking
const CONFIRM = 3; // bars for the short-term confirmation filter
const MIN_RETURN_BPS = 100; // 12-bar return must beat 1% (100 bps) to buy: skip weak-positive noise
const TOP_N = 3; // max positions held
const KEEP_RANK = 5; // a held symbol is kept while it still ranks in the top 5, so a rebalance does not churn a position on a one-place rank change
const MAX_SLIPPAGE_BPS = 10_000;

// Latest close per symbol, one entry per batch seen so far (null before a
// symbol's first bar).
const closesBySymbol = new Map<string, (bigint | null)[]>();

// First bar on which a rebalance may happen; set from hello.
let nextRebalanceBar = LOOKBACK;
// Symbols chosen on the last rebalance bar, to buy on this batch now that
// the sells from that bar have filled.
let pendingBuys: string[] | null = null;
// Last bar on which each symbol was sold, so a symbol just sold for
// weakness is not bought straight back on the next rebalance (whipsaw guard).
const lastSoldBar = new Map<string, number>();

/** Open-position slots available: TOP_N, tightened by the venue caps. */
function slots(state: BarsState): number {
  const { caps } = state.hello;
  return Math.min(TOP_N, caps.max_open_positions, caps.max_orders_per_bar);
}

interface Return {
  now: bigint;
  then: bigint;
}

/** Trailing return of `symbol` over `bars` ending at batch `seq`, or null when the window is not full yet. */
function trailingReturn(
  state: BarsState,
  symbol: string,
  seq: number,
  bars: number,
): Return | null {
  const closes = closesBySymbol.get(symbol);
  if (!closes) return null;
  const now = closes[seq];
  const then = closes[seq - bars];
  if (now === null || now === undefined || then === null || then === undefined) return null;
  return { now, then };
}

/** Exact comparison a.now/a.then > b.now/b.then, via cross-multiplication. */
function returnGreater(a: Return, b: Return): boolean {
  return a.now * b.then > b.now * a.then;
}

/**
 * All symbols ranked by 12-bar return among those whose 12-bar and 3-bar
 * returns are both positive, best first. The caller applies the top-N cut
 * and the hold hysteresis, so this stays a pure ranking.
 */
function rankCandidates(state: BarsState, seq: number): string[] {
  const candidates: { symbol: string; momentum: Return }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const longReturn = trailingReturn(state, symbol, seq, LOOKBACK);
    const shortReturn = trailingReturn(state, symbol, seq, CONFIRM);
    if (longReturn === null || shortReturn === null) continue;
    if (longReturn.now <= longReturn.then) continue; // 12-bar return not positive
    // 12-bar return must beat MIN_RETURN_BPS, so a barely-positive return
    // (usually noise that reverses) is not bought. Exact integer check:
    // now/then > 1 + MIN_RETURN_BPS/10000.
    if (longReturn.now * 10_000n <= longReturn.then * BigInt(10_000 + MIN_RETURN_BPS)) continue;
    if (shortReturn.now <= shortReturn.then) continue; // 3-bar return not positive
    candidates.push({ symbol, momentum: longReturn });
  }
  // Stable sort, so ties keep universe order.
  candidates.sort((a, b) => {
    if (returnGreater(a.momentum, b.momentum)) return -1;
    if (returnGreater(b.momentum, a.momentum)) return 1;
    return 0;
  });
  return candidates.map((c) => c.symbol);
}

/**
 * Symbols to hold as of batch `seq`: held symbols are kept while they still
 * rank in the top KEEP_RANK (they already passed both return filters to be
 * ranked at all, so a lapsed hold is sold), then the best unheld ranked
 * symbols fill the remaining slots.
 */
function pickTargets(state: BarsState, seq: number): string[] {
  const ranked = rankCandidates(state, seq).filter((s) => {
    const soldAt = lastSoldBar.get(s);
    return soldAt === undefined || seq - soldAt >= LOOKBACK; // not just sold
  });
  const held = [...state.positions.keys()];
  const kept = held.filter((s) => ranked.indexOf(s) !== -1 && ranked.indexOf(s) < KEEP_RANK);
  const wanted = [...kept, ...ranked.filter((s) => !kept.includes(s))];
  return wanted.slice(0, slots(state));
}

/** Buy orders for the incoming symbols, splitting cash evenly with the weight cap applied. */
function buildBuys(state: BarsState, symbols: readonly string[]): BuyInput[] {
  const { caps, fees } = state.hello;
  const freeSlots = slots(state) - state.positions.size;
  if (freeSlots <= 0) return [];
  const incoming = symbols
    .filter((s) => !state.positions.has(s) && state.close(s) !== null)
    .slice(0, freeSlots);
  if (incoming.length === 0) return [];
  const evenSplit = state.cash / BigInt(incoming.length);
  const weightCap = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
  const size = evenSplit < weightCap ? evenSplit : weightCap;
  if (size === 0n || size < BigInt(fees.min_notional_quote_units)) return [];
  return incoming.map((symbol) => ({
    side: 'buy',
    symbol,
    notional_quote_units: size,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  }));
}

await runBars({
  onHello(state) {
    nextRebalanceBar = Math.max(LOOKBACK, state.warmupBars);
  },
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const closes = closesBySymbol.get(symbol) ?? [];
      closes.push(state.close(symbol));
      closesBySymbol.set(symbol, closes);
    }
    if (pendingBuys !== null) {
      const orders = buildBuys(state, pendingBuys);
      pendingBuys = null;
      return orders;
    }
    if (batch.seq < nextRebalanceBar) return [];
    nextRebalanceBar = batch.seq + LOOKBACK;
    const wanted = pickTargets(state, batch.seq);
    const sells: OrderInput[] = [...state.positions]
      .filter(([symbol]) => !wanted.includes(symbol))
      .map(([symbol, position]) => {
        lastSoldBar.set(symbol, batch.seq);
        return {
          side: 'sell',
          symbol,
          qty: position.qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        };
      });
    if (sells.length === 0) return buildBuys(state, wanted);
    pendingBuys = wanted;
    return sells;
  },
});
