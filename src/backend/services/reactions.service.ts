import { fetchDailyBars, addDays, istDate, MARKET_CLOSE_MINUTES, NIFTY, describeFetchError, type DailyBar } from './nse.service';
import {
  getPriceRange, savePriceBars, savePriceRows, priceCountsByDate, getPriceBars, getPriceBarsMany, listEventsNeedingReaction, upsertReactions,
  type MarketEvent, type ReactionRow,
} from './market-store.service';
import { fetchBhavcopy } from './market-feeds.service';
import { listCompanies, watchedTickers } from './turso.service';

export const HORIZONS = [1, 5, 20] as const;

// ── Return maths (pure) ───────────────────────────────────────────────────────

/**
 * Index of the last close before the market could react.
 * - Known time at/after 15:30 IST: the event day's own close is the base.
 * - During or before market hours, or time unknown: the previous session's close,
 *   so day 1 is the event day. Unknown is treated as "during" so the reaction is
 *   never missed; at worst day 1 includes some pre-event movement.
 */
export function baseIndex(bars: DailyBar[], eventDate: string, minutes: number | null): number {
  const afterClose = minutes != null && minutes >= MARKET_CLOSE_MINUTES;
  let idx = -1;
  for (let i = 0; i < bars.length; i++) {
    if (afterClose ? bars[i].date <= eventDate : bars[i].date < eventDate) idx = i;
    else break;
  }
  return idx;
}

/**
 * Compounds close/prevClose. NSE's prevClose is adjusted on split, bonus and
 * dividend ex-dates, so a 1:10 split doesn't show up as a -90% "reaction".
 */
export function compound(bars: DailyBar[], fromExclusive: number, toInclusive: number): number {
  let growth = 1;
  for (let i = fromExclusive + 1; i <= toInclusive; i++) growth *= bars[i].close / bars[i].prevClose;
  return growth - 1;
}

/** Index return between two dates, compounding the index's own daily moves. */
export function indexReturn(index: DailyBar[], fromExclusive: string, toInclusive: string): number | null {
  const days = index.filter(b => b.date > fromExclusive && b.date <= toInclusive);
  if (!days.length) return null;
  return days.reduce((g, b) => g * (b.close / b.prevClose), 1) - 1;
}

export interface Reaction {
  baseDate: string | null;
  ret:      Record<number, number | null>;
  nifty:    Record<number, number | null>;
  complete: boolean;
}

export function computeReaction(stock: DailyBar[], index: DailyBar[], eventDate: string, minutes: number | null): Reaction {
  const base = baseIndex(stock, eventDate, minutes);
  const ret: Record<number, number | null> = {};
  const nifty: Record<number, number | null> = {};
  for (const h of HORIZONS) { ret[h] = null; nifty[h] = null; }
  if (base < 0) return { baseDate: null, ret, nifty, complete: false };
  for (const h of HORIZONS) {
    const end = base + h;
    if (end >= stock.length) continue;
    ret[h] = compound(stock, base, end);
    nifty[h] = indexReturn(index, stock[base].date, stock[end].date);
  }
  return { baseDate: stock[base].date, ret, nifty, complete: ret[20] != null };
}

// ── Summary (pure) ────────────────────────────────────────────────────────────

export interface BucketStats {
  eventType:  string;
  label:      string;
  n:          number;
  horizons: Record<number, {
    n:          number;
    avgReturn:  number | null;   // %
    avgExcess:  number | null;   // % vs NIFTY 50
    medianExcess: number | null;
    hitRate:    number | null;   // % of events that beat NIFTY 50
  }>;
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

export function summarize(rows: ReactionRow[]): BucketStats[] {
  const groups = new Map<string, ReactionRow[]>();
  for (const r of rows) {
    const k = `${r.eventType}|${r.label}`;
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(r);
  }
  const pick = (r: ReactionRow, h: number) =>
    h === 1 ? [r.ret1, r.nifty1] : h === 5 ? [r.ret5, r.nifty5] : [r.ret20, r.nifty20];

  return [...groups].map(([k, rs]) => {
    const [eventType, label] = k.split('|');
    const horizons: BucketStats['horizons'] = {};
    for (const h of HORIZONS) {
      const pairs = rs.map(r => pick(r, h)).filter(([a]) => a != null) as Array<[number, number | null]>;
      const excess = pairs.filter(([, b]) => b != null).map(([a, b]) => (a - (b as number)) * 100);
      horizons[h] = {
        n:            pairs.length,
        avgReturn:    mean(pairs.map(([a]) => a * 100)),
        avgExcess:    mean(excess),
        medianExcess: median(excess),
        hitRate:      excess.length ? (excess.filter(x => x > 0).length / excess.length) * 100 : null,
      };
    }
    return { eventType, label, n: rs.length, horizons };
  }).sort((a, b) => a.eventType.localeCompare(b.eventType) || b.label.localeCompare(a.label));
}

// ── Sync ──────────────────────────────────────────────────────────────────────

const LOOKBACK_DAYS = 400; // events older than this aren't backfilled

/** Fills price_history for `symbol` so it covers [fromIso, today]. */
export async function ensurePrices(symbol: string, fromIso: string, todayIso: string): Promise<void> {
  const { min, max } = await getPriceRange(symbol);
  const ranges: Array<[string, string]> = [];
  if (!min || !max) ranges.push([fromIso, todayIso]);
  else {
    if (fromIso < min) ranges.push([fromIso, addDays(min, -1)]);
    // Re-read the last few days: NSE sometimes posts a day's bar late.
    if (max < todayIso) ranges.push([addDays(max, -3), todayIso]);
  }
  for (const [a, b] of ranges) {
    if (a > b) continue;
    await savePriceBars(symbol, await fetchDailyBars(symbol, a, b));
  }
}

/**
 * 2026-12-15 (coverage plan, phase 2): every tracked stock's daily bar from NSE's one-file-per-
 * session price list, instead of a history request per company. A session is (re)read when fewer
 * than 70% of the tracked companies have a bar that day, so newly added companies get their
 * history on the next run. Weekends are skipped; a holiday answers 404 and is skipped too.
 */
export async function syncMarketPrices(fromIso: string, toIso: string, tickers: string[],
                                       budgetMinutes = Number(process.env.PRICE_BACKFILL_MINUTES) || 15): Promise<{ days: number; bars: number; remaining: number; failures: string[] }> {
  const tracked = new Set(tickers);
  const counts = await priceCountsByDate(fromIso, toIso);
  const need = Math.max(1, Math.floor(tracked.size * 0.7));
  const failures: string[] = [];
  const deadline = Date.now() + budgetMinutes * 60_000;
  let days = 0, bars = 0, remaining = 0;
  // newest first: the recent sessions every page needs are filled before the old history
  for (let d = toIso; d >= fromIso; d = addDays(d, -1)) {
    const dow = new Date(`${d}T00:00:00Z`).getUTCDay();
    if (dow === 0 || dow === 6) continue;
    if ((counts.get(d) ?? 0) >= need && d < addDays(toIso, -3)) continue;   // re-read the last few days
    if (Date.now() > deadline) { remaining++; continue; }
    try {
      const rows = await fetchBhavcopy(d);
      if (!rows) continue;
      const best = new Map<string, { ticker: string } & DailyBar>();
      for (const r of rows) {
        if (!tracked.has(r.symbol)) continue;
        if (!best.has(r.symbol) || r.series === 'EQ') best.set(r.symbol, { ticker: r.symbol, date: r.date, close: r.close, prevClose: r.prevClose });
      }
      await savePriceRows([...best.values()]);
      days++;
      bars += best.size;
    } catch (err) {
      failures.push(`prices ${d}: ${String((err as Error).message ?? err).slice(0, 60)}`);
    }
  }
  return { days, bars, remaining, failures };
}

/**
 * 2026-12-21: the daily step took ~35 minutes at market-wide coverage (one NSE history request and
 * one read per company, one write per event), so the 55-minute job timed out before the later steps
 * ran. Now: the market-wide `prices` step is the price source for every company; NSE history is
 * fetched per company only for deep-tier and watched ones (fetch: 'all' for the backfill script),
 * within `budgetMinutes`; bars are read in one bulk query and reactions written in batches. An event
 * whose prices aren't stored yet stays incomplete and is measured on a later run.
 */
export async function syncPriceReactions(opts: { fetch?: 'all' | 'deep_and_watched'; budgetMinutes?: number } = {}): Promise<{ updated: number; failures: string[] }> {
  const today = istDate(new Date());
  const since = addDays(today, -LOOKBACK_DAYS);
  const events = await listEventsNeedingReaction(since);
  if (!events.length) return { updated: 0, failures: [] };
  const failures: string[] = [];
  const earliest = events.reduce((m, e) => (e.date < m ? e.date : m), today);
  const from = addDays(earliest, -10);
  try {
    await ensurePrices(NIFTY, from, today);
  } catch (err) {
    return { updated: 0, failures: [`NIFTY 50 prices: ${describeFetchError(err)}`] };
  }
  const index = await getPriceBars(NIFTY, from);
  const byTicker = new Map<string, MarketEvent[]>();
  for (const e of events) (byTicker.get(e.ticker) ?? byTicker.set(e.ticker, []).get(e.ticker)!).push(e);

  const fetchAll = opts.fetch === 'all';
  const fetchSet = fetchAll ? null : new Set([
    ...(await listCompanies(['deep'])).map(c => c.ticker), ...(await watchedTickers()),
  ]);
  const budget = opts.budgetMinutes ?? (Number(process.env.REACTIONS_FETCH_MINUTES) || 10);
  const deadline = Date.now() + budget * 60_000;
  const earliestBy = (evs: MarketEvent[]) => addDays(evs.reduce((m, e) => (e.date < m ? e.date : m), today), -10);
  for (const [ticker, evs] of byTicker) {
    if (!fetchAll && !fetchSet!.has(ticker)) continue;
    if (Date.now() > deadline) break;   // the rest use what's stored; tomorrow's run continues
    try {
      await ensurePrices(ticker, earliestBy(evs), today);
    } catch (err) {
      failures.push(`${ticker} prices: ${describeFetchError(err)}`);
    }
  }
  const bars = await getPriceBarsMany([...byTicker.keys()], from);
  const rows: ReactionRow[] = [];
  for (const [ticker, evs] of byTicker) {
    const b = bars.get(ticker) ?? [];
    for (const e of evs) {
      const r = computeReaction(b, index, e.date, e.minutes);
      rows.push({
        eventType: e.type, eventId: e.id, ticker, eventDate: e.date, label: e.label, category: e.category,
        baseDate: r.baseDate, ret1: r.ret[1], ret5: r.ret[5], ret20: r.ret[20],
        nifty1: r.nifty[1], nifty5: r.nifty[5], nifty20: r.nifty[20], complete: r.complete,
      });
    }
  }
  await upsertReactions(rows);
  return { updated: rows.length, failures };
}
