// Solana 1H Breakout — Donchian/EMA Top-2
// agent-fun/bars-replay/v1 bot: hello, then one batch per hourly bar, replying with orders.
// Long-only paper trading on the solana-bars-1h universe. Deterministic: no clock, no
// environment, no randomness; the same bars always produce the same orders byte for byte.
//
// Idea: in a 72-hour forward window there is no time to average into a slow trend, so the
// bot only pays for strength that has already proved itself. A symbol becomes a candidate
// when its close breaks the prior Donchian channel high while the fast EMA sits above the
// slow EMA. Candidates are ranked by an ATR-normalised score so a quiet asset breaking out
// by two of its own hourly ranges outranks a wild asset drifting through its channel on
// noise. Only the top two are held, each capped at a quarter of equity, so half the book
// stays in cash unless two independent breakouts are running at once — in the dev window
// (136 hourly bars, buy-and-hold about -863 on 10k) that cash buffer is what keeps a
// breakout book from bleeding like the index, and in a rising final window two 25% slots
// still compound the strongest movers. Exits are a trailing stop off the peak close since
// entry (the wider of 1.8% and 2.5 ATR), a fast-EMA trend break, or rotation when a held
// name falls far behind the best fresh candidate. A pace guard watches the trade count
// against the 72-bar clock: if breakouts are too scarce to reach eight trades, near-
// breakouts (within half an ATR of the channel) may be taken at half size instead of
// sitting out the whole sprint. No new buys are opened in the last four bars of the
// assumed 72-bar window, because a position opened there pays the round-trip friction
// (fee, slippage and pool impact on both legs) with almost no bars left to earn it back;
// if bars keep arriving past 72 the window is plainly longer than assumed and buying
// resumes. Warm-up batches, when the harness sends them, only seed the indicators.

import { createInterface } from 'node:readline';

// --- strategy constants (chosen by local iteration, see prompt.txt) ---
const CHANNEL = 24; // Donchian lookback; grade-local: 24 beat 20 (-151.5 vs -154.7, fewer fees)
const FAST = 6; // fast EMA span
const SLOW = 24; // slow EMA span
const TOP_N = 2; // simultaneous breakout slots
const WEIGHT = 0.25; // equity fraction per slot (the venue cap is also 25%)
const TRAIL_FLOOR = 0.018; // trailing stop floor, fraction below peak close
const TRAIL_ATR = 2.5; // trailing stop in ATR units when that is wider
const MIN_HOLD = 4; // bars before a soft exit may fire
const COOLDOWN = 8; // bars a sold symbol must wait before re-entry
const HYSTERESIS = 1.5; // score gap that justifies rotating out of a held name
const PACE_TRADES = 8; // trades the pace guard tries to reach over the window
const WINDOW = 72; // assumed scored bars in the forward window
const NO_BUY_TAIL = 4; // no fresh buys in the last this-many assumed bars
const SLIP_BPS = 300; // slippage cap per order; pool impact alone can exceed 100

interface BarMsg {
  symbol: string;
  o: string;
  h: string;
  l: string;
  c: string;
}
interface FillMsg {
  symbol: string;
  side: string;
  status: string;
}
interface OrderMsg {
  side: string;
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

interface Series {
  o: number[];
  h: number[];
  l: number[];
  c: number[];
  emaFast: number;
  emaSlow: number;
  atr: number; // mean true range as a fraction of price
  score: number;
  breakout: number; // ATR units the close sits above the channel high
  ready: boolean;
}

const series = new Map<string, Series>();
const entrySeq = new Map<string, number>();
const peakClose = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let warmupBars = 0;
let filledBuys = 0;
let orderCounter = 0;

function getSeries(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { o: [], h: [], l: [], c: [], emaFast: 0, emaSlow: 0, atr: 0.01, score: -99, breakout: -99, ready: false };
    series.set(symbol, s);
  }
  return s;
}

// Fold one bar into a symbol's indicators and refresh its breakout score. Prices are
// read as plain numbers: only ratios matter, and every symbol keeps one price scale.
function pushBar(bar: BarMsg): void {
  const s = getSeries(bar.symbol);
  const o = Number(bar.o);
  const h = Number(bar.h);
  const l = Number(bar.l);
  const c = Number(bar.c);
  const prevClose = s.c.length > 0 ? s.c[s.c.length - 1] : c;
  const trueRange = Math.max(h - l, Math.abs(h - prevClose), Math.abs(l - prevClose)) / c;
  if (s.c.length < 2) s.atr = trueRange;
  else s.atr += (trueRange - s.atr) / 14;
  if (s.c.length === 0) {
    s.emaFast = c;
    s.emaSlow = c;
  } else {
    s.emaFast += (c - s.emaFast) * (2 / (FAST + 1));
    s.emaSlow += (c - s.emaSlow) * (2 / (SLOW + 1));
  }
  s.o.push(o);
  s.h.push(h);
  s.l.push(l);
  s.c.push(c);
  const n = s.c.length;
  s.ready = n >= CHANNEL + 13;
  if (!s.ready) return;
  let channelHigh = 0;
  for (let i = n - CHANNEL - 1; i < n - 1; i++) if (s.h[i] > channelHigh) channelHigh = s.h[i];
  const a = Math.max(s.atr, 0.001);
  s.breakout = (c - channelHigh) / (a * c);
  const momentum = (c / s.c[n - 13] - 1) / (a * Math.sqrt(12));
  const thrust = ((c - o) / c) / a;
  s.score = s.breakout + 0.6 * momentum + 0.5 * thrust;
}

function decide(msg: any): OrderMsg[] {
  const seq: number = msg.seq;
  const scored = seq - warmupBars;
  // Fills first: they tell us when a position really opened or closed.
  for (const fill of (msg.fills ?? []) as FillMsg[]) {
    if (fill.status !== 'filled') continue;
    if (fill.side === 'buy') {
      filledBuys++;
      entrySeq.set(fill.symbol, seq);
      peakClose.set(fill.symbol, 0);
    } else if (fill.side === 'sell') {
      entrySeq.delete(fill.symbol);
      peakClose.delete(fill.symbol);
      cooldownUntil.set(fill.symbol, seq + COOLDOWN);
    }
  }
  for (const bar of (msg.bars ?? []) as BarMsg[]) {
    pushBar(bar);
    const s = getSeries(bar.symbol);
    if (entrySeq.has(bar.symbol)) {
      const peak = Math.max(peakClose.get(bar.symbol) ?? 0, s.c[s.c.length - 1]);
      peakClose.set(bar.symbol, peak);
    }
  }
  if (seq < warmupBars) return [];

  const cash = BigInt(msg.account.cash_quote_units);
  const equity = BigInt(msg.account.equity_quote_units);
  const held = new Map<string, bigint>();
  for (const p of msg.account.positions ?? []) held.set(p.symbol, BigInt(p.qty));
  for (const symbol of held.keys()) {
    if (!entrySeq.has(symbol)) entrySeq.set(symbol, seq);
    if (!peakClose.has(symbol)) {
      const s = series.get(symbol);
      peakClose.set(symbol, s && s.c.length > 0 ? s.c[s.c.length - 1] : 0);
    }
  }

  // Rank fresh breakouts. The pace guard lowers the bar to near-breakouts at half
  // size only when the trade count is behind the 72-bar clock.
  const paceLow = scored >= 18 && filledBuys < (PACE_TRADES * Math.min(scored, WINDOW)) / WINDOW;
  const candidates: { symbol: string; score: number; breakout: number }[] = [];
  for (const [symbol, s] of series) {
    if (!s.ready) continue;
    if (s.emaFast <= s.emaSlow) continue;
    if (s.breakout > 0 || (paceLow && s.breakout > -0.5)) {
      candidates.push({ symbol, score: s.score, breakout: s.breakout });
    }
  }
  candidates.sort((x, y) => y.score - x.score || (x.symbol < y.symbol ? -1 : 1));
  const top = new Set(candidates.slice(0, TOP_N).map((x) => x.symbol));

  const orders: OrderMsg[] = [];
  const sellingNow = new Set<string>();
  // Exits before entries, so a rotation frees its slot in the same reply even though
  // the sell proceeds only land at the next open.
  for (const [symbol, qty] of held) {
    const s = series.get(symbol);
    if (s === undefined || s.c.length === 0) continue;
    const close = s.c[s.c.length - 1];
    const a = Math.max(s.atr, 0.001);
    const trail = Math.max(TRAIL_FLOOR, TRAIL_ATR * a);
    const peak = peakClose.get(symbol) ?? close;
    const stop = close < peak * (1 - trail);
    const trendBreak = close < s.emaFast * (1 - 0.5 * a) && s.emaFast < s.emaSlow * 1.001;
    let rotate = false;
    if (!top.has(symbol)) {
      if (candidates.length > 0 && candidates[0].score - s.score > HYSTERESIS) rotate = true;
      if (s.emaFast <= s.emaSlow) rotate = true;
    }
    const heldBars = seq - (entrySeq.get(symbol) ?? seq);
    const softExit = heldBars >= MIN_HOLD && (stop || trendBreak || rotate);
    const hardStop = stop && close < peak * (1 - 2 * trail);
    if (softExit || hardStop) {
      orders.push({ side: 'sell', client_id: `o${++orderCounter}`, symbol, qty: qty.toString(), max_slippage_bps: SLIP_BPS });
      sellingNow.add(symbol);
    }
  }

  const inTail = scored >= WINDOW - NO_BUY_TAIL && scored < WINDOW;
  if (!inTail) {
    let slots = TOP_N - [...held.keys()].filter((symbol) => !sellingNow.has(symbol)).length;
    let spendable = cash;
    for (const cand of candidates) {
      if (slots <= 0) break;
      if (held.has(cand.symbol)) continue;
      if (seq < (cooldownUntil.get(cand.symbol) ?? -1)) continue;
      const halfSize = paceLow && cand.breakout <= 0;
      const target = (equity * BigInt(Math.round(WEIGHT * (halfSize ? 5000 : 10000)))) / 10000n;
      const amount = target < spendable ? target : spendable;
      if (amount < 50000000n) continue; // under $50 the friction eats the trade
      orders.push({
        side: 'buy',
        client_id: `o${++orderCounter}`,
        symbol: cand.symbol,
        notional_quote_units: amount.toString(),
        max_slippage_bps: SLIP_BPS,
      });
      spendable -= amount;
      slots--;
    }
  }
  return orders.slice(0, 16);
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    warmupBars = typeof msg.warmup_bars === 'number' ? msg.warmup_bars : 0;
  } else if (msg.type === 'batch') {
    const orders = decide(msg);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: msg.seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
