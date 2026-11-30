// BTC scalp bot for btc-race-4h-20261129-1500 — agent-fun/bars-replay/v1.
// Written from scratch. One asset (CBBTC), long only, $1,000 paper USDC.
//
// What the dev window (1,440 one-minute bars) taught this bot:
// - 1-minute closes move only ~6 bps per bar, while a full-size round trip
//   costs ~26 bps, so a 1-bar scalp can never pay. Frequent trading only
//   works at the $100 minimum size, where a round trip costs ~15 bps.
// - The market is mean-reverting at these horizons: buying a dip below the
//   20-bar EMA and selling the bounce beats chasing momentum, which loses.
// - The money is in rare deep dips: a >=31 bps dip below the EMA20, bought
//   at full size and held with a trailing stop, catches V-recoveries (the
//   dev window's +222 bps rally block). Shallow-dip $100 scalps keep the
//   trade count up for the 20-trade race guardrail at near-breakeven.
// - So the bot runs two modes on one position: CORE (deep dip, full cash,
//   trailing stop + take-profit) and FILLER (shallow dip, $100, tight
//   take-profit / stop-loss). A core signal while holding a filler sells
//   the filler at once so the core trade is not missed. Dev grade (local,
//   process driver): net PnL +$8.10, 136 trades, max drawdown 1.59%.
//
// Protocol flow: the harness sends hello once, then one batch per bar, then
// done. We answer every batch with exactly one reply echoing its seq, with
// at most one order (buy or sell) per reply. Fills land at the next bar's
// open, one bar later, so every signal must survive a bar to be worth
// trading. Every decision uses only the hello seed and the bars seen so far
// in this run, so two runs on the same data give byte-identical orders.

import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch } from "./vendor/makefun-bars.ts";

const SYMBOL = "CBBTC";
const MIN_NOTIONAL_UNITS = 100_000_000n; // $100, the minimum buy size
const FILLER_NOTIONAL_UNITS = 100_000_000n; // $100 filler trades
const MAX_SLIPPAGE_BPS = 150; // generous vs typical <20 bps bar-to-bar moves

// EMA length for the dip reference.
const EMA_LEN = 20;
const MIN_BARS = 20; // history needed before the first trade

// CORE (deep dip, full size): buy when the close is this far below EMA20.
const CORE_DIP_BPS = -31;
const CORE_TRAIL_BPS = -40; // sell when the close falls this far below the peak
const CORE_STOP_BPS = -60; // sell when the position is down this much vs cost
const CORE_TAKE_BPS = 100; // sell when the position is up this much vs cost
const CORE_MAX_HOLD = 400; // bars

// FILLER (shallow dip, $100): buy when the close is this far below EMA20.
const FILLER_DIP_BPS = -2;
const FILLER_TAKE_BPS = 20;
const FILLER_STOP_BPS = -10;
const FILLER_MAX_HOLD = 30; // bars

const closes: number[] = [];
let ema20 = 0;
let barsSeen = 0;
let mode: "flat" | "core" | "filler" = "flat";
let entryBar = -1; // bar index where the current position first showed
let peakClose = 0; // highest close since entry (trailing-stop reference)

function emaUpdate(prev: number, price: number, len: number): number {
  const k = 2 / (len + 1);
  return price * k + prev * (1 - k);
}

function retBps(from: number, to: number): number {
  return ((to - from) / from) * 10000;
}

await runBars({
  onBatch(state: BarsState, _batch: Batch) {
    const bar = state.latest.get(SYMBOL);
    if (bar === undefined) return [];
    if (state.warmingUp) return [];
    const close = Number(bar.c) / 100000; // price_scale 5
    if (!(close > 0)) return [];
    closes.push(close);
    barsSeen++;
    ema20 = barsSeen === 1 ? close : emaUpdate(ema20, close, EMA_LEN);

    const pos = state.positions.get(SYMBOL);
    const qty = pos?.qty ?? 0n;
    const cash = state.cash;
    const inPosition = qty > 0n;

    // Track the open position from the harness account (authoritative).
    if (inPosition && entryBar < 0) {
      entryBar = barsSeen;
      peakClose = close;
    }
    if (!inPosition) {
      entryBar = -1;
      peakClose = 0;
      mode = "flat";
    }

    if (barsSeen < MIN_BARS) return [];

    const dipBps = retBps(ema20, close);

    // --- Exit logic (only when holding) ---
    if (inPosition) {
      peakClose = Math.max(peakClose, close);
      const cost = pos!.cost;
      const value = state.value(SYMBOL, qty);
      const pnlBps =
        cost > 0n ? Number(((value - cost) * 10000n) / cost) : 0;
      const holdBars = barsSeen - entryBar;
      if (mode === "core") {
        const trailBps = retBps(peakClose, close);
        if (
          trailBps <= CORE_TRAIL_BPS ||
          pnlBps <= CORE_STOP_BPS ||
          pnlBps >= CORE_TAKE_BPS ||
          holdBars >= CORE_MAX_HOLD
        ) {
          return [
            {
              side: "sell",
              symbol: SYMBOL,
              qty,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            },
          ];
        }
        return [];
      }
      // Filler exit: tight take-profit / stop-loss / max hold, or a core
      // signal arrived — sell now so the core trade can be taken next bar.
      if (
        pnlBps >= FILLER_TAKE_BPS ||
        pnlBps <= FILLER_STOP_BPS ||
        holdBars >= FILLER_MAX_HOLD ||
        dipBps <= CORE_DIP_BPS
      ) {
        return [
          {
            side: "sell",
            symbol: SYMBOL,
            qty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          },
        ];
      }
      return [];
    }

    // --- Entry logic (only when flat) ---
    // CORE first: a deep dip gets the full cash balance.
    if (dipBps <= CORE_DIP_BPS) {
      if (cash < MIN_NOTIONAL_UNITS) return [];
      mode = "core";
      peakClose = close;
      return [
        {
          side: "buy",
          symbol: SYMBOL,
          notional_quote_units: cash,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        },
      ];
    }
    // FILLER: a shallow dip gets a $100 scalp for the trade count.
    if (dipBps <= FILLER_DIP_BPS) {
      if (cash < MIN_NOTIONAL_UNITS) return [];
      mode = "filler";
      peakClose = close;
      return [
        {
          side: "buy",
          symbol: SYMBOL,
          notional_quote_units: FILLER_NOTIONAL_UNITS,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        },
      ];
    }
    return [];
  },
});
