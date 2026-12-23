// Hourly Solana dip-and-trend bot (bars-replay/v1).
//
// Idea in one breath: most hours we sit in cash. When a token has fallen hard
// over the last day but has stopped falling in the last hour, we buy the dip
// with a big slice of equity. When almost the whole universe is green over
// the last day, we also ride the strongest risers with a smaller slice.
// Every position carries its own exit rules (stop, target, trailing give-back,
// time stop), so no single bad hour can sink the book. A tiny "probe" buy late
// in the window guarantees the minimum-trades guardrail is met even in a
// quiet market.
//
// Everything is deterministic: sorted iteration everywhere, no clock, no
// randomness, no environment reads. Prices are kept as raw bigints and only
// turned into ratios through scaled integer division, so the two grading
// runs agree byte for byte.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

// --- tuning constants (fractions, not percents) ---------------------------
const MIN_HISTORY = 25; // closes needed before any signal is trusted
const MAX_POSITIONS = 5; // concurrent positions we allow ourselves
const WEIGHT_CAP = 0.25; // per-symbol cap, mirrors the harness cap
const SLIPPAGE_BPS = 100; // bound we accept on every order

const DIP_DROP_24H = -0.05; // a dip fell at least this much in a day
const DIP_CALM_1H = -0.003; // ...but is no longer falling this hour
const DIP_WEIGHT = 0.24;

const TREND_BREADTH = 6; // of 7 symbols green over 24h
const TREND_RISE_24H = 0.08;
const TREND_WEIGHT = 0.12;

const STOP_LOSS = -0.055;
const TAKE_PROFIT = 0.09;
const TRAIL_ARM = 0.04; // peak gain that arms the trailing exit
const TRAIL_GIVEBACK = 0.012; // fall from peak that triggers it
const MAX_AGE_BARS = 24;
const PROBE_AGE_BARS = 3;
const COOLDOWN_BARS = 3;

const PROBE_FROM_SCORED_BAR = 36;
const PROBE_PROJECTION_FLOOR = 11; // orders sent + positions left
const PROBE_WEIGHT = 0.05;

type Kind = 'dip' | 'trend' | 'probe';

interface Note {
  entryClose: bigint; // close on the bar the buy was decided
  peakClose: bigint; // highest close seen since
  bornSeq: number; // seq of the deciding bar
  kind: Kind;
  probe: boolean;
}

// Ratio of two raw closes as a float, via scaled bigint division so huge
// raw prices never overflow a double's integer precision.
function ratio(now: bigint, then: bigint): number {
  if (then <= 0n) return 0;
  return Number((now * 1_000_000_000n) / then) / 1_000_000_000;
}

// A fraction of equity in quote units, floored through basis points so the
// result is exact integer arithmetic, never float money.
function sliceOfEquity(equity: bigint, fraction: number): bigint {
  return (BigInt(Math.floor(fraction * 10_000)) * equity) / 10_000n;
}

class Bot {
  private closes = new Map<string, bigint[]>();
  private notes = new Map<string, Note>();
  private cooldownUntil = new Map<string, number>();
  private ordersSent = 0;

  private history(symbol: string): bigint[] {
    let h = this.closes.get(symbol);
    if (h === undefined) {
      h = [];
      this.closes.set(symbol, h);
    }
    return h;
  }

  // Return over the last `bars` bars, or null without enough history.
  private ret(symbol: string, bars: number): number | null {
    const h = this.closes.get(symbol);
    if (h === undefined || h.length < MIN_HISTORY || h.length <= bars) return null;
    return ratio(h[h.length - 1], h[h.length - 1 - bars]) - 1;
  }

  onBatch(state: BarsState, batch: { bars: { symbol: string; c: string }[] }): OrderInput[] {
    const seq = state.seq;

    // 1. Record this bar's closes (warmup included) in sorted order.
    const bars = [...batch.bars].sort((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));
    for (const bar of bars) this.history(bar.symbol).push(BigInt(bar.c));

    if (state.warmingUp) return [];

    const symbols = [...state.symbols.keys()].sort();
    const oneDollar = 10n ** BigInt(state.hello.capital.quote_scale);

    // 2. Housekeeping on notes: drop notes for symbols we no longer hold
    //    once they are at least a bar old (a rejected buy frees the symbol),
    //    adopt any held position that has no note, and track peaks.
    for (const symbol of symbols) {
      const note = this.notes.get(symbol);
      const held = state.positions.has(symbol);
      if (note !== undefined && !held && seq - note.bornSeq >= 1) {
        this.notes.delete(symbol);
      }
    }
    for (const symbol of symbols) {
      if (!state.positions.has(symbol)) continue;
      const close = state.close(symbol);
      if (close === null) continue;
      const note = this.notes.get(symbol);
      if (note === undefined) {
        this.notes.set(symbol, { entryClose: close, peakClose: close, bornSeq: seq, kind: 'dip', probe: false });
      } else if (close > note.peakClose) {
        note.peakClose = close;
      }
    }

    const orders: OrderInput[] = [];
    const sold = new Set<string>();

    // 3. Exits first, alphabetical, whole position, only if worth > $1.
    for (const symbol of symbols) {
      const pos = state.positions.get(symbol);
      if (pos === undefined || pos.qty <= 0n) continue;
      if (state.value(symbol, pos.qty) <= oneDollar) continue;
      const close = state.close(symbol);
      const note = this.notes.get(symbol);
      if (close === null || note === undefined) continue;

      const pnl = ratio(close, note.entryClose) - 1;
      const peakPnl = ratio(note.peakClose, note.entryClose) - 1;
      const age = seq - note.bornSeq;
      const trailingHit = peakPnl >= TRAIL_ARM && ratio(close, note.peakClose) <= 1 - TRAIL_GIVEBACK;

      const shouldSell =
        pnl <= STOP_LOSS ||
        pnl >= TAKE_PROFIT ||
        trailingHit ||
        age >= MAX_AGE_BARS ||
        (note.probe && age >= PROBE_AGE_BARS);
      if (!shouldSell) continue;

      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
      sold.add(symbol);
      this.cooldownUntil.set(symbol, seq + COOLDOWN_BARS);
    }

    // 4. Shared buy plumbing: position slots, cash left after planned buys,
    //    the 25% weight room, and the $1 floor.
    let plannedSpend = 0n;
    let buysThisBar = 0;
    const heldCount = symbols.filter((s) => state.positions.has(s)).length;

    const tryBuy = (symbol: string, weight: number, kind: Kind): boolean => {
      if (heldCount - sold.size + buysThisBar >= MAX_POSITIONS) return false;
      if (state.positions.has(symbol) || sold.has(symbol) || this.notes.has(symbol)) return false;
      const until = this.cooldownUntil.get(symbol);
      if (until !== undefined && seq < until) return false;
      const close = state.close(symbol);
      if (close === null) return false;
      // Degenerate book: with equity at or under a dollar every slice below
      // floors to dust, so do not even price the order.
      if (state.equity <= oneDollar) return false;

      const byWeight = sliceOfEquity(state.equity, weight);
      const capRoom = sliceOfEquity(state.equity, WEIGHT_CAP)
        - state.value(symbol, state.positions.get(symbol)?.qty ?? 0n);
      const cashLeft = state.cash - plannedSpend;
      let notional = byWeight;
      if (capRoom < notional) notional = capRoom;
      if (cashLeft < notional) notional = cashLeft;
      if (notional <= oneDollar) return false;

      orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: SLIPPAGE_BPS });
      plannedSpend += notional;
      buysThisBar += 1;
      this.notes.set(symbol, {
        entryClose: close,
        peakClose: close,
        bornSeq: seq,
        kind,
        probe: kind === 'probe',
      });
      return true;
    };

    // Signals for every symbol, computed once, in sorted order.
    interface Signal { symbol: string; r24: number; r6: number; r1: number }
    const signals: Signal[] = [];
    for (const symbol of symbols) {
      const r24 = this.ret(symbol, 24);
      const r6 = this.ret(symbol, 6);
      const r1 = this.ret(symbol, 1);
      if (r24 === null || r6 === null || r1 === null) continue;
      signals.push({ symbol, r24, r6, r1 });
    }
    const breadth = signals.filter((s) => s.r24 > 0).length;

    // 5. Dip buys: hardest fallers first.
    const dips = signals
      .filter((s) => s.r24 <= DIP_DROP_24H && s.r1 >= DIP_CALM_1H)
      .sort((a, b) => a.r24 - b.r24 || (a.symbol < b.symbol ? -1 : 1));
    const dipSet = new Set(dips.map((s) => s.symbol));
    for (const s of dips) tryBuy(s.symbol, DIP_WEIGHT, 'dip');

    // 6. Trend buys, only when the whole board is green.
    if (breadth >= TREND_BREADTH) {
      const trends = signals
        .filter((s) => !dipSet.has(s.symbol) && s.r24 >= TREND_RISE_24H && s.r6 > 0)
        .sort((a, b) => b.r24 - a.r24 || (a.symbol < b.symbol ? -1 : 1));
      for (const s of trends) tryBuy(s.symbol, TREND_WEIGHT, 'trend');
    }

    // 7. Probe: late in the scored window, if the projected order count
    //    (sent so far, this bar's sells, plus one exit per position left)
    //    might miss the minimum-trades bar, buy the strongest symbol small.
    const scoredBar = seq - state.warmupBars;
    const positionsLeft = heldCount - sold.size + buysThisBar;
    const projection = this.ordersSent + sold.size + positionsLeft;
    if (scoredBar >= PROBE_FROM_SCORED_BAR && projection < PROBE_PROJECTION_FLOOR && buysThisBar === 0) {
      const ranked = [...signals].sort((a, b) => b.r24 - a.r24 || (a.symbol < b.symbol ? -1 : 1));
      for (const s of ranked) {
        if (tryBuy(s.symbol, PROBE_WEIGHT, 'probe')) break;
      }
    }

    this.ordersSent += orders.length;
    return orders;
  }
}

await runBars(new Bot());
