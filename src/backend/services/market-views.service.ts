import { db, listCompanies, type Company } from './turso.service';
import { getPriceBarsMany, listFinancialsForPeriods, listFinancialsFiledSince, type FinancialRow } from './market-store.service';
import { NIFTY, NIFTY_500, SECTOR_INDICES, INDEX_SYMBOLS, istDate, addDays, parseNseDateTime, type DailyBar } from './nse.service';
import { computeReaction } from './reactions.service';
import { prevQuarterEnd } from './financials.service';
import { SCANS, listScanMembers } from './scans.service';

// 2026-12-15: the Market page, Relative Performance, the Results Tracker and Most Scan Matched.
// The daily job computes them over every tracked company (buildViews) and stores the JSON in
// views_cache; the routes only read it. Pure functions below take prices and filings as input.

export const PERIODS: Record<string, number> = { '1W': 5, '1M': 21, '3M': 63, '6M': 126, '1Y': 252 };

/** Compounded return over the last n sessions (close / NSE's adjusted previous close), or null. */
export function periodReturn(bars: DailyBar[], n: number): number | null {
  if (bars.length < n) return null;
  let g = 1;
  for (let i = bars.length - n; i < bars.length; i++) g *= bars[i].close / bars[i].prevClose;
  return g - 1;
}

/** Closes adjusted for splits and bonuses to the latest bar's terms (via NSE's adjusted previous close). */
export function adjustedCloses(bars: DailyBar[]): number[] {
  const out = new Array<number>(bars.length);
  let factor = 1;
  for (let i = bars.length - 1; i >= 0; i--) {
    out[i] = bars[i].close * factor;
    if (i > 0 && bars[i - 1].close > 0) factor *= bars[i].prevClose / bars[i - 1].close;
  }
  return out;
}

// ── Relative performance ─────────────────────────────────────────────────────

export interface RelativeRow { ticker: string; name: string; sector: string; tier: string; watch: boolean; ret: Record<string, number | null>; excess: Record<string, number | null> }
export interface SectorRow { sector: string; stocks: number; ret: Record<string, number | null>; excess: Record<string, number | null> }

export function relativePerformance(companies: Company[], bars: Map<string, DailyBar[]>, index: DailyBar[]) {
  const idx: Record<string, number | null> = {};
  for (const [p, n] of Object.entries(PERIODS)) idx[p] = periodReturn(index, n);
  const asOf = index[index.length - 1]?.date ?? null;
  const stocks: RelativeRow[] = [];
  for (const c of companies) {
    const b = bars.get(c.ticker) ?? [];
    if (!b.length || (asOf && b[b.length - 1].date < addDays(asOf, -7))) continue;   // stale or suspended
    const ret: Record<string, number | null> = {}, excess: Record<string, number | null> = {};
    for (const [p, n] of Object.entries(PERIODS)) {
      ret[p] = periodReturn(b, n);
      excess[p] = ret[p] != null && idx[p] != null ? (ret[p] as number) - (idx[p] as number) : null;
    }
    stocks.push({ ticker: c.ticker, name: c.name, sector: c.sector, tier: c.tier, watch: c.watch, ret, excess });
  }
  const bySector = new Map<string, RelativeRow[]>();
  for (const s of stocks) (bySector.get(s.sector) ?? bySector.set(s.sector, []).get(s.sector)!).push(s);
  const sectors: SectorRow[] = [...bySector].map(([sector, rows]) => {
    const ret: Record<string, number | null> = {}, excess: Record<string, number | null> = {};
    for (const p of Object.keys(PERIODS)) {
      const xs = rows.map(r => r.ret[p]).filter((x): x is number => x != null);
      ret[p] = xs.length ? xs.reduce((a, x) => a + x, 0) / xs.length : null;   // equal weight
      excess[p] = ret[p] != null && idx[p] != null ? (ret[p] as number) - (idx[p] as number) : null;
    }
    return { sector, stocks: rows.length, ret, excess };
  }).sort((a, b) => (b.excess['3M'] ?? -9) - (a.excess['3M'] ?? -9));
  return { asOf, benchmark: NIFTY_500, index: idx, stocks, sectors };
}

// ── Market page ──────────────────────────────────────────────────────────────

export interface Mover { ticker: string; name: string; sector: string; close: number; change: number }

export function marketSnapshot(companies: Company[], bars: Map<string, DailyBar[]>, indices: Map<string, DailyBar[]>) {
  const asOf = [...indices.values()].map(b => b[b.length - 1]?.date ?? '').sort().pop() || null;
  const today: Mover[] = [];
  const highs: Mover[] = [], lows: Mover[] = [];
  for (const c of companies) {
    const b = bars.get(c.ticker) ?? [];
    const last = b[b.length - 1];
    if (!last || last.date !== asOf) continue;
    const m = { ticker: c.ticker, name: c.name, sector: c.sector, close: last.close, change: last.close / last.prevClose - 1 };
    today.push(m);
    if (b.length >= 200) {
      const adj = adjustedCloses(b.slice(-252));
      const prior = adj.slice(0, -1);
      if (adj[adj.length - 1] > Math.max(...prior)) highs.push(m);
      if (adj[adj.length - 1] < Math.min(...prior)) lows.push(m);
    }
  }
  const sorted = [...today].sort((a, b) => b.change - a.change);
  const sectors = new Map<string, number[]>();
  for (const m of today) (sectors.get(m.sector) ?? sectors.set(m.sector, []).get(m.sector)!).push(m.change);
  const ix = [...indices].map(([name, b]) => ({
    name, close: b[b.length - 1]?.close ?? null, day: periodReturn(b, 1), week: periodReturn(b, 5), year: periodReturn(b, 252),
  }));
  return {
    asOf,
    breadth: { advances: today.filter(m => m.change > 0).length, declines: today.filter(m => m.change < 0).length,
      unchanged: today.filter(m => m.change === 0).length, highs: highs.length, lows: lows.length },
    gainers: sorted.slice(0, 15), losers: sorted.slice(-15).reverse(),
    highs: highs.sort((a, b) => b.change - a.change).slice(0, 40), lows: lows.sort((a, b) => a.change - b.change).slice(0, 40),
    sectors: [...sectors].map(([sector, xs]) => ({ sector, stocks: xs.length, change: xs.reduce((a, x) => a + x, 0) / xs.length,
      up: xs.filter(x => x > 0).length })).sort((a, b) => b.change - a.change),
    indices: ix.sort((a, b) => (a.name === NIFTY ? -1 : b.name === NIFTY ? 1 : a.name.localeCompare(b.name))),
    covered: today.length,
  };
}

// ── Results tracker ──────────────────────────────────────────────────────────

export interface ResultRow {
  ticker: string; name: string; sector: string; quarter: string; basis: string; filedAt: string;
  revenue: number | null; revenueYoY: number | null; pat: number | null; patYoY: number | null;
  marginBps: number | null; react1d: number | null; react5d: number | null;
}

const pctChange = (a: number | null, b: number | null) => (a == null || b == null || b === 0 ? null : (a / Math.abs(b) - Math.sign(b)) * 100);

/** The quarter most companies reported in the last 100 days (the season in progress). */
export function seasonQuarter(rows: FinancialRow[], today: string): string | null {
  const counts = new Map<string, number>();
  for (const r of rows) if (r.filedAt.slice(0, 10) >= addDays(today, -100)) counts.set(r.periodEnd, (counts.get(r.periodEnd) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1] || b[0].localeCompare(a[0]))[0]?.[0] ?? null;
}

/** One row per company for the quarter ending `periodEnd`: preferred basis, YoY on the same basis, price reaction. */
export function resultsTable(periodEnd: string, rows: FinancialRow[], companies: Map<string, Company>,
                             bars: Map<string, DailyBar[]>, nifty: DailyBar[]): ResultRow[] {
  const prevEnd = prevQuarterEnd(periodEnd, 4);
  const key = (t: string, e: string, b: string) => `${t}|${e}|${b}`;
  const byKey = new Map(rows.map(r => [key(r.ticker, r.periodEnd, r.basis), r]));
  const out: ResultRow[] = [];
  for (const t of new Set(rows.filter(r => r.periodEnd === periodEnd).map(r => r.ticker))) {
    const c = companies.get(t);
    if (!c) continue;
    const cur = byKey.get(key(t, periodEnd, 'Consolidated')) ?? byKey.get(key(t, periodEnd, 'Standalone'))!;
    const prev = byKey.get(key(t, prevEnd, cur.basis));
    const m = (r?: FinancialRow) => (r?.ebitda != null && r.revenue ? (r.ebitda / r.revenue) * 100 : null);
    const filed = parseNseDateTime(cur.filedAt) ?? { date: cur.filedAt.slice(0, 10), minutes: null };
    const react = filed.date ? computeReaction(bars.get(t) ?? [], nifty, filed.date, filed.minutes ?? null) : null;
    const ex = (h: number) => (react?.ret[h] != null && react.nifty[h] != null ? (react.ret[h] as number) - (react.nifty[h] as number) : null);
    out.push({
      ticker: t, name: c.name, sector: c.sector, quarter: cur.quarter, basis: cur.basis, filedAt: cur.filedAt,
      revenue: cur.revenue, revenueYoY: pctChange(cur.revenue, prev?.revenue ?? null),
      pat: cur.pat, patYoY: prev?.pat != null && prev.pat > 0 ? pctChange(cur.pat, prev.pat) : null,
      marginBps: m(cur) != null && m(prev) != null ? ((m(cur) as number) - (m(prev) as number)) * 100 : null,
      react1d: ex(1), react5d: ex(5),
    });
  }
  return out.sort((a, b) => b.filedAt.localeCompare(a.filedAt));
}

// ── Most scan matched ────────────────────────────────────────────────────────

export function mostMatched(members: Array<{ scan: string; ticker: string }>, companies: Map<string, Company>) {
  const label = new Map(SCANS.map(s => [s.id, s]));
  const by = new Map<string, string[]>();
  for (const m of members) (by.get(m.ticker) ?? by.set(m.ticker, []).get(m.ticker)!).push(m.scan);
  return [...by].map(([ticker, scans]) => ({
    ticker, name: companies.get(ticker)?.name ?? ticker, sector: companies.get(ticker)?.sector ?? '',
    count: scans.length,
    fundamental: scans.filter(s => label.get(s)?.kind === 'fundamental').map(s => label.get(s)!.label),
    holdings: scans.filter(s => label.get(s)?.kind === 'holdings').map(s => label.get(s)!.label),
  })).sort((a, b) => b.count - a.count || a.ticker.localeCompare(b.ticker));
}

// ── Cache ────────────────────────────────────────────────────────────────────

// peers:<sector> (2026-12-20): one peer table per sector, peers.service.ts
export type ViewName = 'market' | 'relative' | 'results' | 'most_matched' | `peers:${string}`;

export async function saveView(name: ViewName, content: unknown): Promise<void> {
  await db().execute({
    sql: `INSERT INTO views_cache (name, content) VALUES (?, ?)
          ON CONFLICT (name) DO UPDATE SET content = excluded.content, updated_at = datetime('now')`,
    args: [name, JSON.stringify(content)],
  });
}

export async function readView<T = unknown>(name: ViewName): Promise<{ content: T; updatedAt: string } | null> {
  const { rows } = await db().execute({ sql: 'SELECT content, updated_at FROM views_cache WHERE name = ?', args: [name] });
  if (!rows[0]) return null;
  return { content: JSON.parse(String(rows[0].content)) as T, updatedAt: String(rows[0].updated_at) };
}

/** Daily job step: recomputes all four views over every tracked company. */
export async function buildViews(today = istDate(new Date())): Promise<{ stocks: number; results: number }> {
  const companies = (await listCompanies()).filter(c => !INDEX_SYMBOLS.has(c.ticker));
  const byTicker = new Map(companies.map(c => [c.ticker, c]));
  const from = addDays(today, -400);
  const bars = await getPriceBarsMany(companies.map(c => c.ticker), from);
  const idxBars = await getPriceBarsMany([NIFTY, NIFTY_500, ...SECTOR_INDICES], from);
  const n500 = idxBars.get(NIFTY_500) ?? idxBars.get(NIFTY) ?? [];
  const relative = relativePerformance(companies, bars, n500);
  await saveView('relative', relative);
  await saveView('market', marketSnapshot(companies, bars, idxBars));
  const recent = await listFinancialsFiledSince(addDays(today, -100));
  const quarter = seasonQuarter(recent, today);
  let results: ResultRow[] = [];
  if (quarter) {
    const rows = await listFinancialsForPeriods([quarter, prevQuarterEnd(quarter, 4)]);
    results = resultsTable(quarter, rows, byTicker, bars, idxBars.get(NIFTY) ?? []);
  }
  await saveView('results', { periodEnd: quarter, tracked: companies.length, rows: results });
  await saveView('most_matched', mostMatched(await listScanMembers(), byTicker));
  return { stocks: relative.stocks.length, results: results.length };
}
