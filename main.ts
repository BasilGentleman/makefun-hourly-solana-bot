// Hourly Solana momentum bot for make.fun's solana-bars-1h replay
// (agent-fun/bars-replay/v1, NDJSON on stdin/stdout via vendor/makefun-bars.ts).
//
// Strategy, in one paragraph: every four scored bars, rank the universe by
// volatility-normalised 6h/24h momentum, keep only assets whose 24h trend is
// still positive and whose close sits above its 48-bar EMA, and hold the top
// three at roughly 35/28/20 percent of equity, scaled down when the signal is
// weak. A position that falls 8% from its post-entry peak close is sold, and
// a 14% portfolio drawdown from the equity peak flattens everything for a
// 12-bar cooldown. Long only, no leverage, gross exposure stays under 83%.
//
// Determinism: no clock, no environment, no randomness, no network. Decisions
// use only bars already received (warm-up bars included) and the account the
// harness reports, with fixed tie-breaks, so two runs on the same tape produce
// byte-identical replies.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE_EVERY = 4; // scored bars between target-weight refreshes
const TOP_N = 3;
const BASE_WEIGHTS = [0.35, 0.28, 0.2];
const MAX_WEIGHT = 0.35; // matches the contest's maxPositionFraction
const MIN_TRADE_USD = 60; // above the $25 minimum notional, avoids dust churn
const MAX_ORDER_USD = 2400; // below the $2,500 per-order cap
const STOP_FROM_PEAK = 0.08; // sell a position 8% below its peak close
const PORTFOLIO_DRAWDOWN_STOP = 0.14; // flatten after a 14% equity drawdown
const COOLDOWN_BARS = 12;
const MAX_SLIPPAGE_BPS = 200; // generous: hourly memecoin bars move more than fees

const history = new Map<string, number[]>();
const peakClose = new Map<string, number>();
let peakEquityUsd = 0;
let cooldownUntilSeq = -1;
let filledTrades = 0;

function ema(values: number[], period: number): number {
  const k = 2 / (period + 1);
  let out = values[0] ?? 0;
  for (let i = 1; i < values.length; i++) out = values[i]! * k + out * (1 - k);
  return out;
}

function stdev(values: number[]): number {
  if (values.length < 2) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((a, b) => a + (b - mean) * (b - mean), 0) / values.length;
  return Math.sqrt(variance);
}

interface Scored {
  symbol: string;
  score: number;
  close: number;
}

function scoreAssets(state: BarsState): Scored[] {
  const scored: Scored[] = [];
  for (const symbol of [...state.symbols.keys()].sort()) {
    const closes = history.get(symbol) ?? [];
    if (closes.length < 49) continue;
    const last = closes[closes.length - 1]!;
    if (!(last > 0)) continue;
    const ret6 = last / closes[closes.length - 7]! - 1;
    const ret24 = last / closes[closes.length - 25]! - 1;
    const hourly: number[] = [];
    for (let i = closes.length - 24; i < closes.length; i++) {
      hourly.push(Math.log(closes[i]! / closes[i - 1]!));
    }
    const vol24 = Math.max(stdev(hourly) * Math.sqrt(24), 0.01);
    const trend = ema(closes.slice(-96), 48);
    // Trend filter first: in a falling tape, holding cash is the position.
    if (ret24 <= 0 || ret6 <= -0.03 || last < trend * 0.99) continue;
    const score = (0.45 * ret6 + 0.55 * ret24) / vol24;
    if (score <= 0.1) continue;
    scored.push({ symbol, score, close: last });
  }
  scored.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return scored;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const quoteScale = state.hello.capital.quote_scale;
    const toUsd = (units: bigint): number => Number(units) / 10 ** quoteScale;
    const toUnits = (usd: number): bigint => BigInt(Math.floor(usd * 10 ** quoteScale));

    for (const bar of batch.bars) {
      const info = state.symbols.get(bar.symbol);
      if (info === undefined) continue;
      const close = Number(bar.c) / 10 ** info.price_scale;
      if (!(close > 0)) continue;
      const closes = history.get(bar.symbol) ?? [];
      closes.push(close);
      if (closes.length > 400) closes.splice(0, closes.length - 400);
      history.set(bar.symbol, closes);
    }
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades++;
    }

    if (state.warmingUp) return [];

    const equityUsd = toUsd(state.equity);
    const cashUsd = toUsd(state.cash);
    if (equityUsd > peakEquityUsd) peakEquityUsd = equityUsd;

    const heldValueUsd = new Map<string, number>();
    for (const [symbol, position] of state.positions) {
      if (position.qty > 0n) heldValueUsd.set(symbol, toUsd(state.value(symbol, position.qty)));
    }

    const sellAll = (symbol: string): OrderInput | null => {
      const position = state.positions.get(symbol);
      if (position === undefined || position.qty <= 0n) return null;
      peakClose.delete(symbol);
      return { side: 'sell', symbol, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
    };

    // Portfolio drawdown guard: flatten and sit out, well before the 25% cap.
    if (
      peakEquityUsd > 0 &&
      equityUsd < peakEquityUsd * (1 - PORTFOLIO_DRAWDOWN_STOP) &&
      heldValueUsd.size > 0
    ) {
      cooldownUntilSeq = batch.seq + COOLDOWN_BARS;
      peakEquityUsd = equityUsd; // re-arm from here after the cooldown
      return [...heldValueUsd.keys()].sort().flatMap((s) => {
        const order = sellAll(s);
        return order === null ? [] : [order];
      });
    }
    if (batch.seq < cooldownUntilSeq) return [];

    // Per-position trailing stop, checked every bar.
    const stops: OrderInput[] = [];
    for (const symbol of [...heldValueUsd.keys()].sort()) {
      const closes = history.get(symbol) ?? [];
      const last = closes[closes.length - 1];
      if (last === undefined) continue;
      const peak = Math.max(peakClose.get(symbol) ?? last, last);
      peakClose.set(symbol, peak);
      if (last < peak * (1 - STOP_FROM_PEAK)) {
        const order = sellAll(symbol);
        if (order !== null) stops.push(order);
      }
    }
    if (stops.length > 0) return stops;

    const scoredSeq = batch.seq - state.warmupBars;
    // Late-window trade-count guard: the contest needs at least 8 filled
    // trades. If fills are still short near the end, rebalance every bar so
    // ordinary rotation gets the count up without a dedicated probe trade.
    const urgentForTrades = scoredSeq >= 48 && filledTrades < 8;
    if (scoredSeq % REBALANCE_EVERY !== 0 && !urgentForTrades) return [];

    const ranked = scoreAssets(state).slice(0, TOP_N);
    const targets = new Map<string, number>(); // symbol -> target USD value
    ranked.forEach((entry, i) => {
      const strength = Math.min(1, Math.max(0.55, entry.score / 1.2));
      const weight = Math.min(MAX_WEIGHT, BASE_WEIGHTS[i]! * strength);
      targets.set(entry.symbol, weight * equityUsd);
    });

    const orders: OrderInput[] = [];

    // Sells first in the reply; note their proceeds cannot fund buys in the
    // same reply, so buys below are sized against cash already on hand.
    for (const symbol of [...heldValueUsd.keys()].sort()) {
      const current = heldValueUsd.get(symbol)!;
      const target = targets.get(symbol) ?? 0;
      if (current - target < MIN_TRADE_USD) continue;
      const position = state.positions.get(symbol)!;
      if (target <= 0) {
        const order = sellAll(symbol);
        if (order !== null) orders.push(order);
      } else {
        const fraction = (current - target) / current;
        const qty = (position.qty * BigInt(Math.floor(fraction * 1_000_000))) / 1_000_000n;
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    }

    let cashLeftUsd = cashUsd * 0.98; // keep a small buffer for fees
    for (const entry of ranked) {
      const current = heldValueUsd.get(entry.symbol) ?? 0;
      const wanted = (targets.get(entry.symbol) ?? 0) - current;
      if (wanted < MIN_TRADE_USD) continue;
      const roomUsd = toUsd(state.weightRoom(entry.symbol));
      const spendUsd = Math.min(wanted, cashLeftUsd, roomUsd, MAX_ORDER_USD);
      if (spendUsd < MIN_TRADE_USD) continue;
      orders.push({
        side: 'buy',
        symbol: entry.symbol,
        notional_quote_units: toUnits(spendUsd),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      cashLeftUsd -= spendUsd;
      const closes = history.get(entry.symbol) ?? [];
      const last = closes[closes.length - 1];
      if (last !== undefined && !peakClose.has(entry.symbol)) peakClose.set(entry.symbol, last);
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
