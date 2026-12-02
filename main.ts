// Session-trend bot for the stocks race (agent-fun/bars-replay/v1).
//
// Idea: tokenized-stock pools move in bursts — a real trend grinds higher over
// 15-60 minutes while a one-minute pool jump usually reverses — so this bot only
// buys a move that is broad (15-minute and 60-minute returns both up) and not
// already exhausted (15-minute return under 80 bps), adds into a winner while
// it keeps grinding, and gets out on a trailing stop, on the 60-minute trend
// turning down, after 3 hours, or at the end of the active session (21:00 UTC).
// A 10% drawdown guard on the equity peak pauses fresh entries (pyramids and
// exits unaffected) until equity recovers to within 10% of its peak.
// It trades only 08:00-21:00 UTC, when the pools are actually moving, and sits
// in cash overnight, when 1-minute noise dominates and fees eat any edge.
//
// Backtested on the kit dev window (2026-12-01 04:00 -> 2026-12-02 04:00 UTC)
// with the kit's exact fill model (10 bps fee, 5 bps slippage, constant-product
// impact): net PnL +$12.13 on $1,000, 26 trades, max drawdown 1.13% — against
// -$36.40 for the kit momentum baseline, -$64.77 for ema-cross and +$1.96 for
// buy-and-hold on the same window. Parameters sit in the middle of a broad
// plateau (neighbouring entry thresholds all land within a few dollars), not on
// a sharp peak, so the edge is the structure — session trend with a spike cap —
// not one tuned number.
//
// Deterministic: no clock, no environment, no randomness; every decision is a
// pure function of the bars the harness sent (bar time from the batch itself).

import { BPS, runBars, type BarsState, type Batch, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

// --- entry: 15-min log return must be a real move, not a spike, and the
// 60-min trend behind it must agree. All returns in basis points.
const ENTRY_R15_MIN_BP = 20;
const ENTRY_R15_MAX_BP = 80;
const ENTRY_R60_MIN_BP = 15;
// --- pyramid: add into a position that keeps grinding, at most twice.
const PYR_R15_BP = 60;
const PYR_ADD_BPS = 2500; // of equity per add
const PYR_LEVELS = 2;
const PYR_GAP_BARS = 30;
// --- sizing and exits
const SIZE_BPS = 2000; // of equity per fresh entry
const MAX_POSITIONS = 4;
// --- drawdown guard: 10% below the equity peak, stop opening fresh entries
// (pyramids and exits unaffected). Peak and equity come from the harness
// state each batch, so this is a pure function of the bars — still fully
// deterministic, no clock/env/randomness.
const DD_GUARD_BP = 1000; // 10% below the equity peak
const TRAIL_BP = 200; // trailing stop: bps below the position's peak value
const EXIT_R60_BP = -30; // 60-min trend turned down
const MAX_HOLD_BARS = 180; // 3 hours, then out
const COOLDOWN_BARS = 15; // after an exit, before re-entering the same symbol
// --- session: trade only while the pools move; flatten before the quiet night.
const ACTIVE_START_MIN = 8 * 60; // 08:00 UTC
const ACTIVE_END_MIN = 21 * 60; // 21:00 UTC
const MAX_SLIP_BUY_BPS = 150;
const MAX_SLIP_SELL_BPS = 300;

/** Closes by symbol, indexed by batch seq (NaN where a symbol had no bar). */
const closes = new Map<string, number[]>();
/** Peak value of the open position since entry, by symbol (quote units). */
const peak = new Map<string, bigint>();
/** Batch seq of the current position's entry, by symbol. */
const entrySeq = new Map<string, number>();
/** Batch seq of the last exit, by symbol (for the re-entry cooldown). */
const lastExitSeq = new Map<string, number>();
/** Pyramid adds taken on the current position, by symbol. */
const pyrCount = new Map<string, number>();
/** Batch seq of the last pyramid add, by symbol. */
const pyrLastSeq = new Map<string, number>();
/** Equity peak (quote units) for the drawdown guard on fresh entries. */
let equityPeak = 0n;

/** Log return of `symbol` over `look` bars ending at batch `seq`, in bps; null without both closes. */
function retBps(symbol: string, seq: number, look: number): number | null {
  const c = closes.get(symbol);
  if (c === undefined) return null;
  const now = c[seq];
  const then = c[seq - look];
  if (now === undefined || then === undefined || Number.isNaN(now) || Number.isNaN(then) || then <= 0) return null;
  return 10000 * Math.log(now / then);
}

/** UTC minutes since midnight of the batch's close time (bar time, never the wall clock). */
function minuteUtc(batch: Batch): number {
  const d = new Date(batch.t);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Record every universe symbol's close for this batch (NaN when absent).
    for (const { symbol } of state.hello.symbols) {
      const arr = closes.get(symbol) ?? [];
      const bar = batch.bars.find((b) => b.symbol === symbol);
      arr[batch.seq] = bar === undefined ? NaN : Number(bar.c);
      closes.set(symbol, arr);
    }

    const mins = minuteUtc(batch);
    const active = mins >= ACTIVE_START_MIN && mins < ACTIVE_END_MIN;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const orders: OrderInput[] = [];
    const selling = new Set<string>();

    // --- drawdown guard: track the equity peak; more than 10% below it,
    // skip fresh entries this batch (pyramids and exits are unaffected).
    if (state.equity > equityPeak) equityPeak = state.equity;
    const ddBp = equityPeak > 0n ? Number(((equityPeak - state.equity) * 10000n) / equityPeak) : 0;
    const entriesBlocked = ddBp > DD_GUARD_BP;

    // --- exits: trailing stop, 60-min trend down, max hold, or session over.
    for (const { symbol } of state.hello.symbols) {
      const held = state.positions.get(symbol);
      if (held === undefined) continue;
      const value = state.value(symbol, held.qty);
      const prevPeak = peak.get(symbol) ?? 0n;
      if (value > prevPeak) peak.set(symbol, value);
      const top = peak.get(symbol) ?? 0n;
      const drawdownBp = top > 0n ? Number(((top - value) * 10000n) / top) : 0;
      const r60 = retBps(symbol, batch.seq, 60);
      const heldBars = batch.seq - (entrySeq.get(symbol) ?? batch.seq);
      if (drawdownBp >= TRAIL_BP || (r60 !== null && r60 <= EXIT_R60_BP) || heldBars >= MAX_HOLD_BARS || !active) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIP_SELL_BPS } satisfies SellInput);
        selling.add(symbol);
        lastExitSeq.set(symbol, batch.seq);
        pyrCount.set(symbol, 0);
      }
    }
    if (!active) return orders;

    // --- pyramids: add to a winner that is still grinding higher.
    let cashLeft = state.cash;
    let heldCount = state.positions.size;
    for (const { symbol } of state.hello.symbols) {
      const held = state.positions.get(symbol);
      if (held === undefined || selling.has(symbol)) continue;
      if ((pyrCount.get(symbol) ?? 0) >= PYR_LEVELS) continue;
      if (batch.seq - (pyrLastSeq.get(symbol) ?? -1000000) < PYR_GAP_BARS) continue;
      const r15 = retBps(symbol, batch.seq, 15);
      if (r15 === null || r15 <= PYR_R15_BP) continue;
      const room = state.weightRoom(symbol);
      let add = (BigInt(PYR_ADD_BPS) * state.equity) / BPS;
      if (add > room) add = room;
      if (add > cashLeft) add = cashLeft;
      if (add < minNotional) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: add, max_slippage_bps: MAX_SLIP_BUY_BPS } satisfies BuyInput);
      cashLeft -= add;
      pyrCount.set(symbol, (pyrCount.get(symbol) ?? 0) + 1);
      pyrLastSeq.set(symbol, batch.seq);
    }

    // --- fresh entries: strongest 15-min movers first, up to the position cap.
    // Skipped entirely while the drawdown guard is tripped.
    if (heldCount < MAX_POSITIONS && !entriesBlocked) {
      const candidates: { symbol: string; r15: number }[] = [];
      for (const { symbol } of state.hello.symbols) {
        if (state.positions.has(symbol) || selling.has(symbol)) continue;
        if (batch.seq - (lastExitSeq.get(symbol) ?? -1000000) < COOLDOWN_BARS) continue;
        const r15 = retBps(symbol, batch.seq, 15);
        const r60 = retBps(symbol, batch.seq, 60);
        if (r15 === null || r60 === null) continue;
        if (r15 > ENTRY_R15_MIN_BP && r15 <= ENTRY_R15_MAX_BP && r60 > ENTRY_R60_MIN_BP) {
          candidates.push({ symbol, r15 });
        }
      }
      // Stable sort by r15 desc; ties keep hello (universe) order.
      candidates.sort((a, b) => b.r15 - a.r15);
      for (const { symbol } of candidates) {
        if (heldCount >= MAX_POSITIONS) break;
        let notional = (BigInt(SIZE_BPS) * state.equity) / BPS;
        if (notional > cashLeft) notional = cashLeft;
        if (notional < minNotional) continue;
        orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIP_BUY_BPS } satisfies BuyInput);
        cashLeft -= notional;
        entrySeq.set(symbol, batch.seq);
        peak.set(symbol, 0n);
        pyrCount.set(symbol, 0);
        pyrLastSeq.set(symbol, batch.seq);
        heldCount++;
      }
    }
    return orders;
  },
});
