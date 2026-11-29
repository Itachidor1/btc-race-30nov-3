// Dip-Scale Trend Rider v3 — a third design for the BTC 24h race (btc-race-24h-20261130-0200).
//
// The bot speaks agent-fun/bars-replay/v1: hello once, then one batch per minute
// (1440 bars), then done. It answers every batch with exactly one reply echoing
// its seq, carrying at most one buy or sell order. Orders decided on the batch of
// bar t fill at the open of bar t+1, so every signal is judged on closes only.
//
// Design (three parts, each tested separately on the dev window before combining):
//
//  1. Two independent entries for tranche 1 (50% of cash):
//     a. Dip-bounce: after a 60-minute drop of 0.70% or more, a 15-minute bounce
//        of 0.20% or more while the close sits within 0.40% of the 60-minute low.
//        This buys a sharp dip as it turns, instead of chasing a trend already
//        running — it fires near a local bottom, not after the move.
//     b. Momentum fallback: EMA(20) above EMA(60) with the 30-minute return above
//        +0.30%, the 60-minute return above +0.40% and the 15-minute return above
//        +0.05%. If no dip-bounce ever fires, a clean trend still gets bought.
//  2. Scale-in tranche 2 (the rest of the cash): while holding only tranche 1,
//     if the close falls 0.50% or more below the blended entry cost and the
//     15-minute return turns back up (+0.15% or more), buy with all remaining
//     cash. A dip after the first entry is treated as a cheaper second entry,
//     not as a reason to stop out — the average cost drops and the same exit
//     then pays on a bigger, cheaper position.
//  3. Exits, whole position, always active (even in the last 60 bars):
//     - Trailing stop: arms once the position is +0.50% over cost, then exits
//       when the close falls 1.00% below the highest close since entry.
//     - Stall exit: if no new 60-bar high has printed for 90 bars while the
//       position is +1.50% or better, exit — a trend that has stopped making
//       new highs is drifting down, and waiting for the trailing stop to bite
//       gives the drift back.
//     - Hard stop: -1.20% against the blended entry cost.
//
// Guards: 20-bar cooldown after any exit, no new entries in the last 60 bars of
// the 1440-bar window, at least 130 bars of history before the first entry.
// Long only, at most one open position, at most 16 orders per reply (this bot
// sends at most one). Deterministic: no wall clock, no randomness, every
// decision a pure function of the bars seen so far.

import { runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const TOTAL_BARS = 1440;
const WARMUP_BARS = 130;
const NO_ENTRY_LAST_BARS = 60;
const COOLDOWN_BARS = 20;
const MAX_SLIPPAGE_BPS = 200;

// Dip-bounce entry.
const DIP_DROP_60 = -0.007; // 60-minute return below -0.70%
const DIP_BOUNCE_15 = 0.002; // 15-minute return above +0.20%
const DIP_NEAR_LOW = 0.004; // close within 0.40% of the 60-minute low
// Momentum entry.
const MOM_R30 = 0.003;
const MOM_R60 = 0.004;
const MOM_R15 = 0.0005;
// Scale-in tranche 2.
const REDIP_BELOW_COST = 0.005; // close 0.50% under the blended entry cost
const REDIP_BOUNCE_15 = 0.0015;
// Exits.
const TRAIL_ARM = 0.005;
const TRAIL_PCT = 0.01;
const STALL_BARS = 90;
const STALL_MIN_PROFIT = 0.015;
const HARD_STOP = -0.012;

const FIRST_FRAC_NUM = 1n;
const FIRST_FRAC_DEN = 2n; // tranche 1 is half the cash

interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

const closes: number[] = [];
const ema20: Ema = { span: 20, warm: [], value: null };
const ema60: Ema = { span: 60, warm: [], value: null };

let lastSellSeq = -100000;
let holding = false;
let tranche2Done = false;
let armed = false;
let peakSinceEntry = 0;
let entryCostPx = 0; // blended entry price (raw price units), from fills
let entryQty = 0;
let barsSinceHigh = 0;

function stepEma(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

/** Return of closes over the last n bars ending at the latest close. */
function retN(n: number): number | null {
  const len = closes.length;
  if (len <= n) return null;
  return closes[len - 1] / closes[len - 1 - n] - 1;
}

function lowN(n: number): number | null {
  // Lowest close over the last n bars plus the current one (n+1 closes), matching
  // the backtester's min(C[i-n..i]).
  const len = closes.length;
  if (len < n + 1) return null;
  let lo = Infinity;
  for (let i = len - (n + 1); i < len; i++) if (closes[i] < lo) lo = closes[i];
  return lo;
}

function highN(n: number): number {
  // Highest close over the last n bars plus the current one (n+1 closes).
  const len = closes.length;
  let hi = -Infinity;
  for (let i = Math.max(0, len - (n + 1)); i < len; i++) if (closes[i] > hi) hi = closes[i];
  return hi;
}

/** Fold this batch's fills into the tracked entry cost (fills of earlier orders). */
function applyFills(state: BarsState, batch: { fills: { client_id: string; side: string; status: string; price: string; qty: string }[] }): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled' || f.symbol !== SYMBOL) continue;
    if (f.side === 'buy') {
      const px = Number(f.price);
      const q = Number(f.qty);
      if (q > 0) {
        entryCostPx = (entryCostPx * entryQty + px * q) / (entryQty + q);
        entryQty += q;
      }
    } else if (f.side === 'sell') {
      const q = Number(f.qty);
      entryQty = Math.max(0, entryQty - q);
      if (entryQty === 0) entryCostPx = 0;
    }
  }
  // Keep the tracked position in sync with the account the harness reports.
  const held = state.positions.get(SYMBOL);
  if (held === undefined) {
    holding = false;
    entryQty = 0;
    entryCostPx = 0;
  } else {
    holding = true;
  }
}

await runBars({
  onBatch(state, batch) {
    applyFills(state, batch);
    for (const bar of batch.bars as Bar[]) {
      if (bar.symbol !== SYMBOL) continue;
      const c = Number(bar.c);
      closes.push(c);
      stepEma(ema20, c);
      stepEma(ema60, c);
    }
    if (state.warmingUp || closes.length <= WARMUP_BARS) return [];
    const c = closes[closes.length - 1];
    const held = state.positions.get(SYMBOL);
    const r15 = retN(15);
    const r30 = retN(30);
    const r60 = retN(60);
    if (r15 === null || r30 === null || r60 === null) return [];

    // ---- exits: always active, even in the last bars of the window ----
    if (held !== undefined) {
      if (c > peakSinceEntry) peakSinceEntry = c;
      const value = state.value(SYMBOL, held.qty);
      const pnlPct = value === 0n || held.cost === 0n ? 0 : Number(value) / Number(held.cost) - 1;
      if (pnlPct >= TRAIL_ARM) armed = true;
      if (armed && c <= peakSinceEntry * (1 - TRAIL_PCT)) {
        lastSellSeq = state.seq;
        holding = false;
        tranche2Done = false;
        armed = false;
        peakSinceEntry = 0;
        barsSinceHigh = 0;
        return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
      }
      if (pnlPct <= HARD_STOP) {
        lastSellSeq = state.seq;
        holding = false;
        tranche2Done = false;
        armed = false;
        peakSinceEntry = 0;
        barsSinceHigh = 0;
        return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
      }
      // Stall exit: no new 60-bar high for STALL_BARS bars while well in profit.
      if (c >= highN(60)) barsSinceHigh = 0;
      else barsSinceHigh += 1;
      if (pnlPct >= STALL_MIN_PROFIT && barsSinceHigh >= STALL_BARS) {
        lastSellSeq = state.seq;
        holding = false;
        tranche2Done = false;
        armed = false;
        peakSinceEntry = 0;
        barsSinceHigh = 0;
        return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
      }
      // ---- scale-in tranche 2: re-dip below the blended entry cost, bouncing ----
      if (!tranche2Done && state.cash > 1000000n && entryCostPx > 0 && entryQty > 0
        && c <= entryCostPx * (1 - REDIP_BELOW_COST) && r15 > REDIP_BOUNCE_15) {
        tranche2Done = true;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput];
      }
      return [];
    }

    // ---- entries: blocked in the last bars of the window and during cooldown ----
    if (state.seq >= TOTAL_BARS - NO_ENTRY_LAST_BARS) return [];
    if (state.seq - lastSellSeq < COOLDOWN_BARS) return [];
    const lo60 = lowN(60);
    const dipOk = lo60 !== null && r60 < DIP_DROP_60 && r15 > DIP_BOUNCE_15
      && (c - lo60) / lo60 < DIP_NEAR_LOW;
    const momOk = ema20.value !== null && ema60.value !== null && ema20.value > ema60.value
      && r30 > MOM_R30 && r60 > MOM_R60 && r15 > MOM_R15;
    if (!dipOk && !momOk) return [];
    const notional = (state.cash * FIRST_FRAC_NUM) / FIRST_FRAC_DEN;
    if (notional < BigInt(state.hello.fees.min_notional_quote_units)) return [];
    peakSinceEntry = c;
    armed = false;
    tranche2Done = false;
    barsSinceHigh = 0;
    holding = true;
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput];
  },
});

// The bot sizes orders as fractions of its cash, so it needs no BPS weight math;
// the harness caps (max 1 open position, max 100% of equity) bound every order.
