// BTC race 24h v2 — "Fast-Confirm Trend Core + Deep-Dip Recovery Satellite".
//
// A causal, long-only CBBTC/USDC trend bot for agent-fun/bars-replay/v1.
// Written fresh for btc-race-24h-20261201-1800 from the v2 spec. No trade
// schedule, no bar-index list, no look-ahead: every decision uses only bars
// already closed (and the fills the harness has reported).
//
// Design (measured on this event's dev window, 1440 bars, +2.87% drift, and
// cross-checked on the 30 Nov window as an out-of-sample sanity check):
//
//   CORE — a slow, patient trend rider. A latched regime (hysteresis, so a
//   single noisy bar cannot flip it):
//     * enter LONG when the 15-bar slope of EMA(120) turns positive
//       (> +2 bps) with the close above EMA(120), and — once 240 bars of
//       history exist — EMA(120) above EMA(240). The low +2 bps threshold
//       is deliberate: missing the start of an up block costs more than a
//       false re-entry, and the laddered entry caps the cost of being
//       wrong to one 12.5% tranche.
//     * exit (FLAT) when the 15-bar slope of EMA(120) falls below -5 bps
//       OR the close drops 30 bps under EMA(120). The 30 bps band is what
//       keeps the bot from churning in flat chop.
//     * entries are laddered: 12.5% of equity per tranche, at most 2 per
//       bar, so a full position takes 4 bars to build. Exits are laddered
//       the other way: 25% of the position held at the exit signal, per
//       bar, fully out in 4 bars (fixed fractions of the exit-start size,
//       never a geometric dust tail).
//     * the first 60 bars build indicators only; the bot starts FLAT and
//       never buys blind.
//
//   SATELLITE — a small deep-dip recovery scalp, sized $250. After a sharp
//   causal drop (close >= 120 bps below the 30-bar high) it buys $250 of
//   CBBTC and holds for a bounce: target +60 bps, stop -30 bps, max hold
//   120 bars. It is deliberately small: on the dev window it adds about
//   +$1.6 and never dominates the core.
//
//   RISK — long only, no leverage, cash never below 0, buys in one reply
//   never exceed the cash on hand (sells in the same reply never fund a
//   buy), per-order max_slippage_bps 100, min buy is the harness minimum.
//
// Determinism: all arithmetic is BigInt fixed-point (EMAs scaled by
// 1,000,000); no wall clock, no Math.random, no environment reads, no
// network, no files. The same bars always produce the same replies.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// --- tuned parameters (measured; see README) --------------------------------
const EMA_FAST_N = 120; // core trend average
const EMA_SLOW_N = 240; // confirmation average (gated in only after 240 bars)
const SLOPE_WIN = 15; // bars over which the EMA(120) slope is measured
const ENTER_SLOPE_BPS = 2; // enter when 15-bar EMA(120) slope exceeds this
const EXIT_SLOPE_BPS = -5; // exit when 15-bar EMA(120) slope falls below this
const EXIT_BAND_BPS = 30; // exit when close is this far under EMA(120)
const WARMUP_BARS = 60; // bars of indicator-building before any trade
const TRANCHE_BPS = 1250; // 12.5% of equity per entry tranche
const MAX_TRANCHES_PER_BAR = 2;
const EXIT_STEPS = 4; // exit ladder: 25% of exit-start size per bar
const SAT_SIZE = 250_000_000n; // $250 satellite, in quote units
const SAT_DROP_BPS = 120; // arm the satellite after this 30-bar drop
const SAT_TARGET_BPS = 60;
const SAT_STOP_BPS = 30;
const SAT_MAX_HOLD = 120; // bars
const MAX_SLIPPAGE_BPS = 100;

const SCALE = 1_000_000n; // fixed-point scale for the EMAs
const BPS = 10_000n;

// --- per-run state (all derived from bars/fills only) ------------------------
let barsSeen = 0;
let emaFast = 0n; // scaled by SCALE
let emaSlow = 0n; // scaled by SCALE
const emaFastHist: bigint[] = []; // last SLOPE_WIN + 1 scaled EMA(120) values
const closeRing: bigint[] = []; // last 31 closes, for the satellite drop check
let regimeUp = false;
let exitTotal = 0n; // core qty held when the current exit ladder started
let exitSent = 0n; // core qty already sent in this exit ladder
let exitBarsLeft = 0;
let satQty = 0n; // qty held by the satellite (tracked from fills)
let satEntryClose = 0n; // close at which the satellite buy was decided
let satBar = -1; // seq of the bar the satellite buy fills on
const satBuyIds = new Set<string>();
const satSellIds = new Set<string>();

function emaUpdate(prev: bigint, close: bigint, n: number): bigint {
  // EMA = prev + (close - prev) * 2 / (n + 1), in fixed point.
  return prev + ((close * SCALE - prev) * 2n) / BigInt(n + 1);
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // 1. Fold this batch's fills into the satellite bookkeeping. Fills are
    //    the only source of truth for how much the satellite actually holds.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (satBuyIds.has(fill.client_id)) {
        satQty += BigInt(fill.qty);
      } else if (satSellIds.has(fill.client_id)) {
        const q = BigInt(fill.qty);
        satQty = satQty > q ? satQty - q : 0n;
      }
    }

    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined || state.warmingUp) return [];
    const close = BigInt(bar.c);

    // 2. Update indicators with this bar's close (causal: close is known).
    if (barsSeen === 0) {
      emaFast = close * SCALE;
      emaSlow = close * SCALE;
    } else {
      emaFast = emaUpdate(emaFast, close, EMA_FAST_N);
      emaSlow = emaUpdate(emaSlow, close, EMA_SLOW_N);
    }
    barsSeen += 1;
    emaFastHist.push(emaFast);
    if (emaFastHist.length > SLOPE_WIN + 1) emaFastHist.shift();
    closeRing.push(close);
    if (closeRing.length > 31) closeRing.shift();

    if (barsSeen < WARMUP_BARS) return [];

    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const totalQty = state.positions.get(SYMBOL)?.qty ?? 0n;
    const coreQty = totalQty > satQty ? totalQty - satQty : 0n;
    const posVal = state.value(SYMBOL, totalQty);
    const equity = state.equity;
    const cash = state.cash;

    // 3. Regime latch with hysteresis.
    let slopeBps = 0n;
    if (emaFastHist.length === SLOPE_WIN + 1 && emaFastHist[0]! > 0n) {
      slopeBps = ((emaFast - emaFastHist[0]!) * BPS) / emaFastHist[0]!;
    }
    const slowOk = barsSeen < EMA_SLOW_N || emaFast > emaSlow;
    if (regimeUp) {
      const belowBand = close * BPS < (emaFast * (BPS - BigInt(EXIT_BAND_BPS))) / SCALE;
      if (slopeBps < BigInt(EXIT_SLOPE_BPS) || belowBand) {
        regimeUp = false;
        exitBarsLeft = 0; // a fresh exit ladder starts below, if we hold core
      }
    } else if (
      slopeBps > BigInt(ENTER_SLOPE_BPS) &&
      close * SCALE > emaFast &&
      slowOk
    ) {
      regimeUp = true;
      exitBarsLeft = 0;
    }

    const orders: OrderInput[] = [];

    // 4. Satellite exit: target / stop / max hold, judged on the close.
    if (satQty > 0n && satEntryClose > 0n) {
      const hitTarget = close * BPS >= (satEntryClose * (BPS + BigInt(SAT_TARGET_BPS))) / 1n;
      const hitStop = close * BPS <= (satEntryClose * (BPS - BigInt(SAT_STOP_BPS))) / 1n;
      const tooOld = state.seq - satBar >= SAT_MAX_HOLD;
      if (hitTarget || hitStop || tooOld) {
        const id = state.clientId();
        satSellIds.add(id);
        orders.push({ side: 'sell', symbol: SYMBOL, qty: satQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
        // Do NOT zero satQty here: the fill (or its rejection) lands in the
        // next batch, and the fill-folding above is the source of truth. If
        // this sell is rejected, the next bar retries it.
      }
    }

    // 5. Core exit ladder: fixed fractions of the exit-start size, out in 4 bars.
    if (!regimeUp && coreQty > 0n) {
      if (exitBarsLeft <= 0) {
        exitTotal = coreQty;
        exitSent = 0n;
        exitBarsLeft = EXIT_STEPS;
      }
      const remaining = exitTotal > exitSent ? exitTotal - exitSent : 0n;
      let sellQty = exitBarsLeft > 1 ? exitTotal / BigInt(EXIT_STEPS) : remaining;
      if (sellQty > coreQty) sellQty = coreQty;
      if (sellQty > 0n) {
        // A sell under the minimum notional is rejected unless it empties
        // the position; skip dust and let the final flatten take it.
        const worth = state.value(SYMBOL, sellQty);
        if (worth >= minNotional || sellQty >= coreQty) {
          orders.push({ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          exitSent += sellQty;
          exitBarsLeft -= 1;
        }
      }
    } else if (regimeUp) {
      exitBarsLeft = 0;
    }

    // 6. Core entry ladder: 12.5% tranches, at most 2 per bar.
    if (regimeUp) {
      let room = equity > posVal ? equity - posVal : 0n;
      let tranches = 0;
      while (tranches < MAX_TRANCHES_PER_BAR && room >= minNotional) {
        let amt = (equity * BigInt(TRANCHE_BPS)) / BPS;
        if (amt > room) amt = room;
        if (amt > cash) amt = cash;
        if (amt < minNotional) break;
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
        room -= amt;
        tranches += 1;
      }
    }

    // 7. Satellite entry: after a sharp causal 30-bar drop, buy $250.
    if (satQty === 0n && closeRing.length === 31) {
      let hi = closeRing[0]!;
      for (const c of closeRing) if (c > hi) hi = c;
      const dropped = (close - hi) * BPS <= -BigInt(SAT_DROP_BPS) * hi;
      if (dropped) {
        const amt = SAT_SIZE > cash ? cash : SAT_SIZE;
        if (amt >= minNotional && posVal + amt <= equity) {
          const id = state.clientId();
          satBuyIds.add(id);
          satEntryClose = close;
          satBar = state.seq + 1; // fills land on the next bar
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
        }
      }
    }

    // 8. Buys in one reply may never exceed the cash on hand (sells in the
    //    same reply never fund a buy). Trim buys from the end if needed.
    let buySum = 0n;
    for (const o of orders) if (o.side === 'buy') buySum += BigInt(o.notional_quote_units);
    if (buySum > cash) {
      for (let i = orders.length - 1; i >= 0 && buySum > cash; i -= 1) {
        const o = orders[i]!;
        if (o.side !== 'buy') continue;
        const over = buySum - cash;
        const cur = BigInt(o.notional_quote_units);
        const cut = over > cur - minNotional ? cur - minNotional : over;
        if (cut >= cur) {
          orders.splice(i, 1);
          buySum -= cur;
        } else {
          o.notional_quote_units = (cur - cut).toString();
          buySum -= cut;
        }
      }
    }

    return orders;
  },
});
