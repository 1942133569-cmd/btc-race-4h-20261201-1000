// Pace-aware dip-ladder grid bot for the BTC scalp race (bars-replay/v1).
//
// Idea: cbBTC on 1-minute bars moves in small oscillations around a drifting
// centre, while a full-size round trip costs ~26 bps in fees, slippage and
// pool impact. This bot trades the oscillations in small ($100) tranches, so
// each round trip pays only ~15 bps, and only sells a tranche once the price
// has moved a full grid step above its cost. It buys dips below a moving
// reference, sells rips above the position's average cost, cuts any tranche
// that falls 0.75% under its buy price, and paces itself so it clears the
// 20-trade guardrail inside any 4-hour window: when it falls behind the
// trade pace it tightens the grid, and in the last 50 bars it trades any
// crossing to make the count. All decisions use only bars the bot has
// already seen (closes, fills, account); no clock, no network, no randomness,
// no data about the window beyond what the harness sends. The same rules run
// on the dev window and on the race window.

import { runBars, type BarsState, type Batch, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const PRICE_SCALE = 5; // price p means p / 10^5 USDC
const QTY_SCALE = 8; // qty q means q / 10^8 cbBTC
const QUOTE_SCALE = 6; // quote units are micro-USDC

/** One tranche: $100 of notional, the minimum the harness accepts. */
const UNIT_QUOTE = 100_000_000n;
/** A sell targets $101 of value at the latest close, so it always clears the $100 minimum notional. */
const SELL_TARGET_QUOTE = 101_000_000n;
/** At most this many $100 tranches open at once (max $800 long). */
const MAX_UNITS = 8;
/** Base grid step: 20 bps. */
const G_BASE = 0.002;
/** A tranche is cut when the price falls this far under its buy price. */
const UNIT_STOP = 0.0075;
/** Trade pace: this many filled trades per 240 bars. */
const PACER_TARGET = 26;
/** Endgame: after this many bars, if fewer than 20 trades are filled, trade any crossing. */
const ENDGAME_BAR = 190;
const ENDGAME_G = 0.0007;
/** Max slippage allowed from the latest close, as the house baselines use. */
const MAX_SLIPPAGE_BPS = 100;

function toUsd(raw: bigint): number {
  return Number(raw) / 10 ** PRICE_SCALE;
}

/** Quote units (micro-USDC) that `qty` raw units are worth at `price` raw units. */
function valueQuote(qty: bigint, price: bigint): bigint {
  return (qty * price * 10n ** BigInt(QUOTE_SCALE)) / 10n ** BigInt(QTY_SCALE + PRICE_SCALE);
}

/** Raw qty units worth `targetQuote` at `price` raw units, truncated. */
function qtyForQuote(targetQuote: bigint, price: bigint): bigint {
  return (targetQuote * 10n ** BigInt(QTY_SCALE + PRICE_SCALE)) / (price * 10n ** BigInt(QUOTE_SCALE));
}

interface Lot {
  qty: bigint;
  price: number; // fill price in USD
}

const lots: Lot[] = [];
const closes: number[] = [];
let ref: number | null = null; // last trade/reference close in USD
let trades = 0; // filled orders so far

/** Remove `qty` from lots, oldest first; returns the qty actually removed. */
function removeQtyFifo(qty: bigint): bigint {
  let left = qty;
  while (left > 0n && lots.length > 0) {
    const first = lots[0]!;
    if (first.qty <= left) {
      left -= first.qty;
      lots.shift();
    } else {
      first.qty -= left;
      left = 0n;
    }
  }
  return qty - left;
}

/** Remove the lot with the highest buy price, up to `qty` of it. */
function removeWorstLot(qty: bigint): void {
  let worst = 0;
  for (let i = 1; i < lots.length; i++) if (lots[i]!.price > lots[worst]!.price) worst = i;
  const lot = lots[worst]!;
  if (lot.qty <= qty) {
    lots.splice(worst, 1);
  } else {
    lot.qty -= qty;
  }
}

function avgCost(): number | null {
  if (lots.length === 0) return null;
  let q = 0n;
  let v = 0;
  for (const lot of lots) {
    q += lot.qty;
    v += Number(lot.qty) * lot.price;
  }
  return q === 0n ? null : v / Number(q);
}

function worstPrice(): number | null {
  if (lots.length === 0) return null;
  let w = lots[0]!.price;
  for (const lot of lots) if (lot.price > w) w = lot.price;
  return w;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // 1) Fold in the fills of the orders decided on the previous batch.
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL || fill.status !== 'filled') continue;
      trades += 1;
      const price = toUsd(BigInt(fill.price));
      const qty = BigInt(fill.qty);
      if (fill.side === 'buy') {
        // One order may carry several $100 tranches; split it into unit lots.
        const unitQty = qtyForQuote(UNIT_QUOTE, BigInt(fill.price));
        let left = qty;
        let n = 0;
        while (left >= unitQty && unitQty > 0n) {
          lots.push({ qty: unitQty, price });
          left -= unitQty;
          n += 1;
        }
        if (left > 0n) lots.push({ qty: left, price });
        void n;
      } else {
        removeQtyFifo(qty);
      }
    }

    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const closeRaw = BigInt(bar.c);
    const close = toUsd(closeRaw);
    closes.push(close);

    if (state.warmingUp) {
      ref = close;
      return [];
    }
    if (ref === null) {
      ref = close;
      return [];
    }

    const held = state.positions.get(SYMBOL);
    const qtyHeld = held === undefined ? 0n : held.qty;
    const elapsed = state.seq - state.warmupBars;
    const raceMode = elapsed < 240;

    // 2) Effective grid step: the pacer tightens it while the trade count
    // lags the pace, and loosens it while it runs ahead.
    let g = G_BASE;
    let deficit = 0;
    let endgame = false;
    if (raceMode) {
      const expected = ((elapsed + 1) * PACER_TARGET) / 240;
      deficit = expected - trades;
      if (elapsed > ENDGAME_BAR && trades < 20) {
        g = ENDGAME_G;
        endgame = true;
      } else if (deficit > 4) {
        g = Math.max(0.001, G_BASE - 0.0003 * deficit);
      } else if (deficit > 1) {
        g = Math.max(0.0012, G_BASE * 0.8);
      } else if (deficit < -4) {
        g = Math.min(0.006, G_BASE * 1.25);
      }
    }
    const bounceLoss = Math.min(2 + 0.5 * Math.max(0, deficit), 8);

    const n30 = closes.length;
    const tr30 = n30 > 30 ? closes[n30 - 1]! / closes[n30 - 31]! - 1 : 0;
    const avg = avgCost();
    const worst = worstPrice();
    const up = close >= ref * (1 + g);
    const dn = close <= ref * (1 - g);

    const sellQtyFor = (units: number): bigint => {
      const want = qtyForQuote(SELL_TARGET_QUOTE * BigInt(units), closeRaw);
      return want < qtyHeld ? want : qtyHeld;
    };
    const sellValueOk = (q: bigint): boolean => {
      if (q >= qtyHeld && qtyHeld > 0n) return true; // emptying the position is always allowed
      return valueQuote(q, closeRaw) >= UNIT_QUOTE;
    };

    // 3) Cut the worst tranche when it falls 0.75% under its buy price.
    if (lots.length > 0 && worst !== null && qtyHeld > 0n && close < worst * (1 - UNIT_STOP)) {
      const q = sellQtyFor(1);
      if (q > 0n && sellValueOk(q)) {
        removeWorstLot(q);
        ref = close;
        const order: SellInput = { side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS };
        return [order];
      }
    }

    // 4) Endgame: behind on trades in the last stretch, take any crossing.
    if (endgame && (up || dn) && lots.length < MAX_UNITS && state.cash >= UNIT_QUOTE) {
      if (dn || (up && lots.length < MAX_UNITS / 2)) {
        ref = close;
        const order: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: UNIT_QUOTE, max_slippage_bps: MAX_SLIPPAGE_BPS };
        return [order];
      }
    }

    // 5) Sell on an up-crossing: at a profit over average cost, or a bounded-loss
    // bounce sale that frees a slot for the next dip.
    if (up && qtyHeld > 0n && lots.length > 0) {
      if (avg !== null && close >= avg * (1 + g)) {
        const k = Math.min(Math.max(1, Math.floor((close / avg - 1) / g)), lots.length);
        const q = sellQtyFor(k);
        if (q > 0n && sellValueOk(q)) {
          removeQtyFifo(q);
          ref = close;
          const order: SellInput = { side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS };
          return [order];
        }
      } else if (worst !== null && worst > close && worst - close <= bounceLoss * g * close) {
        const q = sellQtyFor(1);
        if (q > 0n && sellValueOk(q)) {
          removeWorstLot(q);
          ref = close;
          const order: SellInput = { side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS };
          return [order];
        }
      }
      ref = close;
      return [];
    }

    // 6) Buy on a down-crossing, one tranche per grid step fallen.
    if (dn) {
      const room = MAX_UNITS - lots.length;
      const afford = Number(state.cash / UNIT_QUOTE);
      if (room > 0 && afford > 0) {
        const k = Math.min(Math.max(1, Math.floor((ref / close - 1) / g)), room, afford);
        if (k >= 1) {
          ref = close;
          const order: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: UNIT_QUOTE * BigInt(k), max_slippage_bps: MAX_SLIPPAGE_BPS };
          return [order];
        }
      }
      ref = close;
      return [];
    }

    // 7) Flat and rising with a non-negative 30-bar trend: chase the move.
    if (up && lots.length === 0 && tr30 >= 0 && state.cash >= UNIT_QUOTE) {
      ref = close;
      const order: BuyInput = { side: 'buy', symbol: SYMBOL, notional_quote_units: UNIT_QUOTE, max_slippage_bps: MAX_SLIPPAGE_BPS };
      return [order];
    }

    return [];
  },
});
