// 2026-12-20: does a kind of event predict the stock's move against NIFTY 50, or is the average
// just noise? The reaction summary (reactions.service.ts, summarize) shows averages; this adds the
// test behind them. Pure functions: the route passes in rows from price_reactions.
//
// Rules, fixed before looking at any result:
// - One observation per company and base date: several events from the same filing or transcript
//   (e.g. three red flags in one call) share one price move, so they are averaged, not counted three
//   times.
// - Observations are then averaged per block of calendar days as long as the horizon
//   (BLOCK_DAYS), and the test runs on the block means. Windows that overlap in time share market
//   moves; blocking keeps them from counting as independent evidence.
// - t = mean / (sd / sqrt(blocks)) on the block means of the excess return (stock minus NIFTY 50).
// - The same test on the earlier and the later half of the blocks (split at the middle block).
// - Verdict:
//     too_few  fewer than MIN_BLOCKS blocks
//     signal   |t| >= 3 and both halves move the same way as the whole
//     weak     |t| >= 2 and both halves move the same way
//     none     anything else
//   The bar is t >= 3, not 2, because every event type x label x horizon is a separate test: with
//   ~30 of them, one or two will reach |t| 2 by chance alone (Harvey, Liu & Zhu 2016 argue for 3).
import type { EventType, ReactionRow } from './market-store.service';
import { HORIZONS } from './reactions.service';

export const MIN_BLOCKS = 20;
export const SIGNAL_T = 3;
export const WEAK_T = 2;
/** Calendar days per block: a horizon of h sessions spans about h x 7/5 calendar days. */
export const BLOCK_DAYS: Record<number, number> = { 1: 1, 5: 7, 20: 28 };

export type Verdict = 'too_few' | 'signal' | 'weak' | 'none';

export interface HalfStats { blocks: number; mean: number | null; t: number | null }

export interface HorizonCheck {
  horizon:  number;
  events:   number;          // raw events with a return at this horizon
  obs:      number;          // after merging same company, same base date
  blocks:   number;
  meanExcess: number | null; // % per block mean
  t:        number | null;
  earlier:  HalfStats;
  later:    HalfStats;
  from:     string | null;   // first and last base date used
  to:       string | null;
  verdict:  Verdict;
}

export interface BucketCheck {
  eventType: EventType;
  label:     string;
  horizons:  HorizonCheck[];
}

export interface SignalCheck {
  buckets: BucketCheck[];
  /** Tests with enough data, and how many of them would reach |t| >= 2 by chance (5%). */
  tests:   number;
  expectedWeakByChance: number;
}

const DAY_MS = 86_400_000;
const dayNumber = (iso: string) => Math.floor(Date.parse(`${iso}T00:00:00Z`) / DAY_MS);

function stats(xs: number[]): { mean: number | null; t: number | null } {
  const n = xs.length;
  if (!n) return { mean: null, t: null };
  const mean = xs.reduce((a, b) => a + b, 0) / n;
  if (n < 2) return { mean, t: null };
  const variance = xs.reduce((a, x) => a + (x - mean) ** 2, 0) / (n - 1);
  const sd = Math.sqrt(variance);
  return { mean, t: sd > 0 ? mean / (sd / Math.sqrt(n)) : null };
}

const pick = (r: ReactionRow, h: number): [number | null, number | null] =>
  h === 1 ? [r.ret1, r.nifty1] : h === 5 ? [r.ret5, r.nifty5] : [r.ret20, r.nifty20];

/** Block means of the excess return (in %) for one horizon, oldest block first. */
export function blockMeans(rows: ReactionRow[], horizon: number): { events: number; obs: number; blocks: Array<{ key: number; mean: number }>; from: string | null; to: string | null } {
  const byObs = new Map<string, { date: string; xs: number[] }>();
  let events = 0;
  for (const r of rows) {
    const [ret, nifty] = pick(r, horizon);
    if (ret == null || nifty == null || !r.baseDate) continue;
    events++;
    const k = `${r.ticker}|${r.baseDate}`;
    const o = byObs.get(k) ?? byObs.set(k, { date: r.baseDate, xs: [] }).get(k)!;
    o.xs.push((ret - nifty) * 100);
  }
  const days = BLOCK_DAYS[horizon] ?? horizon;
  const byBlock = new Map<number, number[]>();
  let from: string | null = null;
  let to: string | null = null;
  for (const o of byObs.values()) {
    const key = Math.floor(dayNumber(o.date) / days);
    (byBlock.get(key) ?? byBlock.set(key, []).get(key)!).push(o.xs.reduce((a, b) => a + b, 0) / o.xs.length);
    if (from == null || o.date < from) from = o.date;
    if (to == null || o.date > to) to = o.date;
  }
  const blocks = [...byBlock].sort((a, b) => a[0] - b[0])
    .map(([key, xs]) => ({ key, mean: xs.reduce((a, b) => a + b, 0) / xs.length }));
  return { events, obs: byObs.size, blocks, from, to };
}

export function verdict(blocks: number, t: number | null, mean: number | null, earlier: HalfStats, later: HalfStats): Verdict {
  if (blocks < MIN_BLOCKS) return 'too_few';
  if (t == null || mean == null) return 'none';   // no spread at all: nothing to test against
  const sign = Math.sign(mean);
  const agree = sign !== 0 && Math.sign(earlier.mean ?? 0) === sign && Math.sign(later.mean ?? 0) === sign;
  if (agree && Math.abs(t) >= SIGNAL_T) return 'signal';
  if (agree && Math.abs(t) >= WEAK_T) return 'weak';
  return 'none';
}

export function checkHorizon(rows: ReactionRow[], horizon: number): HorizonCheck {
  const { events, obs, blocks, from, to } = blockMeans(rows, horizon);
  const xs = blocks.map(b => b.mean);
  const all = stats(xs);
  const mid = Math.floor(xs.length / 2);
  const e = stats(xs.slice(0, mid));
  const l = stats(xs.slice(mid));
  const earlier = { blocks: mid, ...e };
  const later = { blocks: xs.length - mid, ...l };
  return {
    horizon, events, obs, blocks: xs.length, meanExcess: all.mean, t: all.t, earlier, later, from, to,
    verdict: verdict(xs.length, all.t, all.mean, earlier, later),
  };
}

/** Every event type x label, every horizon. */
export function checkSignals(rows: ReactionRow[]): SignalCheck {
  const groups = new Map<string, ReactionRow[]>();
  for (const r of rows) {
    const k = `${r.eventType}|${r.label}`;
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(r);
  }
  const buckets: BucketCheck[] = [...groups].map(([k, rs]) => {
    const [eventType, label] = k.split('|') as [EventType, string];
    return { eventType, label, horizons: HORIZONS.map(h => checkHorizon(rs, h)) };
  }).sort((a, b) => a.eventType.localeCompare(b.eventType) || a.label.localeCompare(b.label));
  const tests = buckets.reduce((n, b) => n + b.horizons.filter(h => h.verdict !== 'too_few').length, 0);
  return { buckets, tests, expectedWeakByChance: Math.round(tests * 0.05 * 10) / 10 };
}
