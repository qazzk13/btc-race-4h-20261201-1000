// Grid-scalp bot for the BTC 1-minute scalp race (agent-fun/bars-replay/v1).
//
// Idea, designed from the dev window's own behaviour: cbBTC's 1-minute closes
// oscillate a few tens of bps around a slow-moving centre while drifting with
// the broader trend, and a full-size round trip costs ~26 bps, so frequent
// full-size trading bleeds out. This bot instead trades $100 clips around a
// fast centre (EMA-30 of closes) and lets the position breathe:
//
//   - Uptrend (close above EMA-120, or trend unknown in the first 122 bars):
//     buy a $100 clip when the close dips 10 bps below EMA-30, or after a
//     sharp 1-bar drop of 25 bps; sell a ~$110 clip when the close rallies
//     10 bps above EMA-30, or after a sharp 1-bar pop of 25 bps.
//   - Downtrend (close below EMA-120): stop chasing the fall. Only buy a
//     $100 clip on a deep 40 bps dip below EMA-30, cap the position at 50%
//     of equity, and sell a ~$110 clip on a 12 bps rally above EMA-30.
//   - One order per batch at most; a buy is preferred over a sell when both
//     signals fire; sells are sized ~$110 so they stay above the $100
//     minimum notional after truncation.
//
// Small clips keep price impact near 1 bps a leg, so a round trip costs
// ~14 bps against a ~20 bps grid step. No wall clock, no randomness, no
// environment reads: every decision is a pure function of the bars seen,
// so two runs produce byte-identical action logs.
//
// The bot also never orders on a window's last batch: such an order is
// rejected (after_end) because there is no next bar for it to fill at, and
// the protocol sends no end-of-window signal, so the last batch is derived
// from its seq and the two window lengths RULES.txt fixes (240 race bars,
// 1,440 dev bars).

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
// $100 in micro-USDC (quote units): the smallest buy the replay accepts.
const CLIP = 100_000_000n;
// Sells are sized ~$110 at the latest close so the fill stays above the
// $100 minimum notional even after the value truncation.
const SELL_TARGET = 110_000_000n;
// The replay rejects a fill that would move more than this from the latest
// close; 300 bps is far above any 1-minute move in the dev window.
const MAX_SLIPPAGE_BPS = 300;

// Strategy parameters (tuned on the published dev window only).
const MID_N = 30; // centre: EMA of closes
const TREND_N = 120; // regime: EMA of closes
const GATE_BARS = 32; // bars of history before the first order
const BUY_BAND_BPS = 10; // uptrend: buy this far below the centre
const SELL_BAND_BPS = 10; // uptrend: sell this far above the centre
const DOWN_BUY_BAND_BPS = 40; // downtrend: only buy a deep dip
const DOWN_SELL_BAND_BPS = 12; // downtrend: sell on a quick rally
const DOWN_CAP_BPS = 5000; // downtrend: position at most 50% of equity
const POP_BPS = 25; // sharp 1-bar pop: sell a clip
const DIP_BPS = 25; // sharp 1-bar drop: buy a clip

// Window lengths in 1-minute bars, fixed by RULES.txt (race 240, dev 1,440).
// Batches are numbered from seq 0, one per minute, so a window's last batch
// is seq warmupBars + length - 1.
const RACE_BARS = 240;
const DEV_BARS = 1440;

// EMA state, updated incrementally from the first close (seeded at it).
let emaMid: number | null = null;
let emaTrend: number | null = null;
let closes = 0;
let prevClose: bigint | null = null;

function emaUpdate(prev: number | null, price: number, n: number): number {
  if (prev === null) return price;
  const k = 2 / (n + 1);
  return price * k + prev * (1 - k);
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const close = state.close(SYMBOL);
  if (close === null) return [];
  const price = Number(close);
  emaMid = emaUpdate(emaMid, price, MID_N);
  emaTrend = emaUpdate(emaTrend, price, TREND_N);
  closes += 1;

  if (closes < GATE_BARS || emaMid === null || emaTrend === null) {
    prevClose = close;
    return [];
  }

  // Last-batch guard: an order decided on the last batch can never fill —
  // the replay rejects it (after_end) because there is no next bar's open.
  // The protocol carries no end-of-window signal (`done` only arrives
  // after the last batch), so the bot derives the last batch from its seq:
  // warmupBars + 239 is the race window's last batch, warmupBars + 1,439
  // the dev window's. Skipping seq 239 also costs the dev run at most one
  // mid-window trade, far less than a wasted rejection.
  if (
    batch.seq === state.warmupBars + RACE_BARS - 1 ||
    batch.seq === state.warmupBars + DEV_BARS - 1
  ) {
    prevClose = close;
    return [];
  }

  // 1-bar return in bps, from the previous close.
  const ret1Bps =
    prevClose === null
      ? 0
      : (Number(close - prevClose) * 10_000) / Number(prevClose);
  prevClose = close;

  // Regime: above the slow EMA is an uptrend. Before the slow EMA has seen
  // TREND_N bars it is not trusted yet, so the bot assumes an uptrend and
  // trades the grid; the regime filter takes over once it exists.
  const up = closes < TREND_N + 2 ? true : price > emaTrend;

  const buyBand = up ? BUY_BAND_BPS : DOWN_BUY_BAND_BPS;
  const sellBand = up ? SELL_BAND_BPS : DOWN_SELL_BAND_BPS;
  const capBps = up ? 10_000 : DOWN_CAP_BPS;

  const qty = state.positions.get(SYMBOL)?.qty ?? 0n;
  const posValue = state.value(SYMBOL, qty);
  const buySignal =
    price < emaMid * (1 - buyBand / 10_000) || ret1Bps <= -DIP_BPS;
  const sellSignal =
    price > emaMid * (1 + sellBand / 10_000) || ret1Bps >= POP_BPS;

  if (buySignal && (posValue * 10_000n) / state.equity < BigInt(capBps)) {
    const amount = CLIP < state.cash ? CLIP : state.cash;
    if (amount >= CLIP) {
      return [
        {
          side: 'buy',
          symbol: SYMBOL,
          notional_quote_units: amount,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        },
      ];
    }
  }

  if (sellSignal && qty > 0n) {
    // Quantity worth SELL_TARGET at the latest close (value = q*c/10^7).
    let q = (SELL_TARGET * 10_000_000n) / close;
    if (q > qty) q = qty;
    if (q > 0n && (state.value(SYMBOL, q) >= CLIP || q === qty)) {
      return [
        {
          side: 'sell',
          symbol: SYMBOL,
          qty: q,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        },
      ];
    }
  }

  return [];
}

await runBars({ onBatch });
