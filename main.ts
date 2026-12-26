// Hourly Solana Trading Bot Sprint (Dec 26) — filtered-momentum bot, v2.
//
// Strategy (Wave 2 filtered momentum, long-only, hourly bars):
//   * Every 12 bars, build the candidate ranking: only symbols passing
//     all three confirmations — trailing 12-bar return positive, clearing
//     1% (MIN_RETURN_BPS = 100), and trailing 3-bar return positive —
//     are ranked, best-first by 12-bar return.
//   * The whipsaw guard is applied to the candidate ranking first: a
//     symbol sold within the last 12 bars is dropped from it.
//   * Target portfolio: every held symbol still in the candidates' top 5
//     (KEEP_RANK) is kept; unheld candidates fill the remaining slots in
//     rank order, up to 3 slots (capped by max_open_positions).
//   * Sells go out on the rebalance bar (every held symbol outside the
//     target, sold in full). When there is no sell, the fresh target
//     symbols are bought on the same bar; when there is a sell, the
//     target is stashed and bought on the next batch, so sell proceeds
//     are only spendable at the next open.
//   * Buy sizing: free slots = slots minus current holdings; only the
//     first free-slots fresh symbols are bought, available cash split
//     evenly among them, each capped at max_weight_bps of equity and
//     skipped below the minimum notional.
//   * Fully deterministic: no clock, no environment, no randomness. Return
//     comparisons use exact BigInt cross-multiplication, and ties keep the
//     universe order (stable sort).
//
// v2: adds the MIN_RETURN_BPS = 100 filter — a candidate's trailing
// 12-bar return must clear 1% (checked exactly in integers), not merely
// be positive. v1's only buy confirmations were a positive 12-bar return
// and a positive 3-bar return; the filter drops weak, flat-momentum
// entries that used to churn through fees.

import { BPS, runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, BuyInput, OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 12;
const CONFIRM = 3;
const TOP_N = 3;
const KEEP_RANK = 5;
const REBALANCE_EVERY = 12;
const WHIPSAW_BARS = 12;
const MIN_RETURN_BPS = 100;
const MAX_SLIPPAGE_BPS = 10000;

// The universe order, taken from hello.symbols in onHello; this literal is
// only the fallback shape and is replaced before any batch is answered.
let universe: string[] = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];

// Per-symbol close history, oldest first, one entry per batch that carried
// a bar for the symbol. Empty (no entry) before the symbol's first bar.
const closes = new Map<string, bigint[]>();

// The bar seq on which each symbol was last sold (whipsaw guard).
const lastSellBar = new Map<string, number>();

// Symbols picked at a rebalance bar that had sells, to be bought on the
// next batch (only those still unheld then).
let pendingBuys: string[] = [];

// First bar on which a rebalance may happen: the later of the lookback and
// the warm-up length, set in onHello.
let firstRebalanceBar = LOOKBACK;

// The close `back` bars ago for a symbol, or null when not enough bars
// have been seen yet. back = 0 is the latest close.
function closeBack(symbol: string, back: number): bigint | null {
  const hist = closes.get(symbol);
  if (hist === undefined || hist.length <= back) return null;
  return hist[hist.length - 1 - back]!;
}

// True when the symbol's return over the last `bars` bars is positive
// (latest close strictly above the close `bars` bars ago).
function isRising(symbol: string, bars: number): boolean {
  const now = closeBack(symbol, 0);
  const then = closeBack(symbol, bars);
  if (now === null || then === null) return false;
  return now > then;
}

// True when the symbol's trailing 12-bar return clears MIN_RETURN_BPS:
// now / then > 1 + MIN_RETURN_BPS / 10000, checked exactly as
// now * 10000 > then * (10000 + MIN_RETURN_BPS), with no division and no
// floating point.
function exceedsMinReturn(symbol: string): boolean {
  const now = closeBack(symbol, 0);
  const then = closeBack(symbol, LOOKBACK);
  if (now === null || then === null) return false;
  return now * BPS > then * (BPS + BigInt(MIN_RETURN_BPS));
}

// Candidate ranking: only symbols passing all three confirmations —
// trailing 12-bar return positive, clearing MIN_RETURN_BPS, and
// trailing 3-bar return positive — are ranked, best-first by trailing
// 12-bar return. Returns are compared exactly: a beats b when
// a.now / a.then > b.now / b.then, i.e. a.now * b.then > b.now * a.then.
// Equal returns keep the universe order (Array.sort is stable).
// Symbols without a full lookback of history never qualify.
function candidateRanking(): string[] {
  const candidates = universe.filter((s) => {
    if (closeBack(s, LOOKBACK) === null) return false;
    if (!isRising(s, LOOKBACK)) return false;
    if (!exceedsMinReturn(s)) return false;
    if (!isRising(s, CONFIRM)) return false;
    return true;
  });
  candidates.sort((a, b) => {
    const aNow = closeBack(a, 0)!;
    const aThen = closeBack(a, LOOKBACK)!;
    const bNow = closeBack(b, 0)!;
    const bThen = closeBack(b, LOOKBACK)!;
    const left = aNow * bThen;
    const right = bNow * aThen;
    if (left > right) return -1;
    if (left < right) return 1;
    return 0;
  });
  return candidates;
}

// Buy the given fresh symbols: only the first free-slots of them (free
// slots = slots minus current holdings), only those still unheld. The
// available cash is split evenly across them, each buy capped at the
// weight room the caps leave for that symbol, and a buy below the
// minimum notional is skipped. Held positions are never topped up.
function executeBuys(state: BarsState, symbols: string[]): OrderInput[] {
  const orders: OrderInput[] = [];
  const slots = Math.min(TOP_N, state.hello.caps.max_open_positions);
  let heldCount = 0;
  for (const [, pos] of state.positions) {
    if (pos.qty > 0n) heldCount++;
  }
  const freeSlots = Math.max(0, slots - heldCount);
  const fresh = symbols
    .filter((s) => {
      const pos = state.positions.get(s);
      return pos === undefined || pos.qty === 0n;
    })
    .slice(0, freeSlots);
  if (fresh.length === 0) return orders;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const perSymbol = state.cash / BigInt(fresh.length);
  for (const symbol of fresh) {
    const room = state.weightRoom(symbol);
    const amount = perSymbol < room ? perSymbol : room;
    if (amount < minNotional) continue;
    const buy: BuyInput = {
      side: 'buy',
      symbol,
      notional_quote_units: amount,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    };
    orders.push(buy);
  }
  return orders;
}

// One rebalance step, run on a rebalance bar. The target portfolio is
// built from the whipsaw-filtered candidate ranking: held symbols still
// in the candidates' top KEEP_RANK are kept, unheld candidates fill the
// remaining slots in rank order. Sells (every held symbol outside the
// target, sold in full) go out now; when there is no sell, the fresh
// target symbols are bought on this bar, and when there is a sell the
// target is stashed for the next batch. Returns all orders for the bar.
function rebalance(state: BarsState): OrderInput[] {
  const orders: OrderInput[] = [];
  const slots = Math.min(TOP_N, state.hello.caps.max_open_positions);

  // Candidates first, whipsaw guard applied to the ranking itself.
  const candidates = candidateRanking().filter((s) => {
    const lastSell = lastSellBar.get(s);
    return lastSell === undefined || state.seq - lastSell >= WHIPSAW_BARS;
  });

  const held = new Set<string>();
  for (const [symbol, pos] of state.positions) {
    if (pos.qty > 0n) held.add(symbol);
  }

  // Target portfolio: keep held symbols in the candidates' top KEEP_RANK,
  // then fill the remaining slots with unheld candidates in rank order.
  const target: string[] = [];
  for (let i = 0; i < KEEP_RANK && i < candidates.length; i++) {
    const symbol = candidates[i]!;
    if (held.has(symbol)) target.push(symbol);
  }
  for (const symbol of candidates) {
    if (target.length >= slots) break;
    if (held.has(symbol) || target.includes(symbol)) continue;
    target.push(symbol);
  }
  const targetSet = new Set(target);

  // Sell every held symbol outside the target portfolio, in full.
  const sells: OrderInput[] = [];
  for (const symbol of held) {
    if (targetSet.has(symbol)) continue;
    const pos = state.positions.get(symbol)!;
    sells.push({
      side: 'sell',
      symbol,
      qty: pos.qty,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    lastSellBar.set(symbol, state.seq);
  }
  orders.push(...sells);

  const fresh = target.filter((s) => !held.has(s));
  if (sells.length === 0) {
    // No sells: buy the fresh target symbols on this bar.
    orders.push(...executeBuys(state, fresh));
  } else {
    // Sells this bar: stash the target and buy on the next batch, so
    // sell proceeds are only spendable at the next open.
    pendingBuys = fresh;
  }
  return orders;
}

async function onHello(state: BarsState): Promise<void> {
  universe = state.hello.symbols.map((s) => s.symbol);
  firstRebalanceBar = Math.max(LOOKBACK, state.warmupBars);
}

async function onBatch(state: BarsState, batch: Batch): Promise<OrderInput[]> {
  for (const bar of batch.bars) {
    let hist = closes.get(bar.symbol);
    if (hist === undefined) {
      hist = [];
      closes.set(bar.symbol, hist);
    }
    hist.push(BigInt(bar.c));
  }

  // Warm-up batches cannot trade; only build history.
  if (state.warmingUp) return [];

  const orders: OrderInput[] = [];
  if (pendingBuys.length > 0) {
    const queued = pendingBuys;
    pendingBuys = [];
    orders.push(...executeBuys(state, queued));
  }
  if (state.seq >= firstRebalanceBar && (state.seq - firstRebalanceBar) % REBALANCE_EVERY === 0) {
    orders.push(...rebalance(state));
  }
  return orders;
}

await runBars({ onHello, onBatch });
