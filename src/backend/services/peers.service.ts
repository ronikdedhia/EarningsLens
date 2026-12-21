// 2026-12-20: peer comparison. Every tracked company next to the others in its sector, on filed
// numbers (results XBRL) and on what EarningsLens reads from the calls: management score, promises
// kept, red flags in the latest call. No prices or anything calculated from them.
//
// Built by the daily job (one row per sector in views_cache, name "peers:<sector>") and read by
// GET /api/company/peers. Pure functions first; the loader is at the bottom.
import { db, listCompanies, type Company } from './turso.service';
import { computeMetrics } from './fundamentals.service';
import { addDays, istDate, INDEX_SYMBOLS } from './nse.service';
import type { FinancialRow } from './market-store.service';
import { listFinancialsFrom } from './market-store.service';
import { saveView, readView } from './market-views.service';

export interface PeerRow {
  ticker:   string;
  name:     string;
  quarter:  string | null;     // latest results quarter on the chosen basis
  periodEnd: string | null;
  basis:    string | null;
  stale:    boolean;           // latest results a quarter or more behind the sector's newest
  ttmRevenue:      number | null;   // full rupees
  revenueYoY:      number | null;   // %
  patYoY:          number | null;   // %
  ttmEbitdaMargin: number | null;   // %
  marginChangeBps: number | null;
  roce:            number | null;   // %
  debtToEquity:    number | null;
  management:      number | null;   // latest composite score, 0-100
  managementQuarter: string | null;
  promisesKept:    number | null;   // % of resolved promises delivered (partial counts half)
  promisesResolved: number;
  redFlags:        number | null;   // Medium + High flags in the latest scanned call
  redFlagQuarter:  string | null;
}

/** Columns that are compared, and which way is better. */
export const PEER_METRICS = {
  ttmRevenue:      'higher',
  revenueYoY:      'higher',
  patYoY:          'higher',
  ttmEbitdaMargin: 'higher',
  marginChangeBps: 'higher',
  roce:            'higher',
  debtToEquity:    'lower',
  management:      'higher',
  promisesKept:    'higher',
  redFlags:        'lower',
} as const;
export type PeerMetric = keyof typeof PEER_METRICS;
/** Lenders and insurers: EBITDA margin, ROCE and debt/equity don't mean the same thing there. */
const NOT_FOR_LENDERS: PeerMetric[] = ['ttmEbitdaMargin', 'marginChangeBps', 'roce', 'debtToEquity'];
export const MIN_PEERS = 3;

export interface PeerSector {
  sector:  string;
  lenders: boolean;
  rows:    PeerRow[];
  medians: Partial<Record<PeerMetric, number | null>>;
  /** rank[ticker][metric] = 1 for the best value in the sector; null without a value. */
  ranks:   Record<string, Partial<Record<PeerMetric, number | null>>>;
  /** companies with a value, per metric (the "of N" in "rank 2 of N"). */
  counts:  Partial<Record<PeerMetric, number>>;
}

const LENDER_RE = /bank|financ|nbfc|insur|lending|housing finance|capital markets/i;
export const isLenderSector = (sector: string) => LENDER_RE.test(sector);

export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** "Q2FY27" -> 20272; unknown formats sort first. */
export function quarterKey(q: string | null | undefined): number {
  const m = String(q ?? '').match(/^Q([1-4])FY(\d{2,4})$/i);
  if (!m) return 0;
  const fy = m[2].length === 2 ? 2000 + Number(m[2]) : Number(m[2]);
  return fy * 10 + Number(m[1]);
}

export interface CallInputs {
  management: Map<string, { quarter: string; composite: number }>;
  promises:   Map<string, { delivered: number; partial: number; missed: number }>;
  redFlags:   Map<string, { quarter: string; count: number }>;
}

export function peerRow(c: Company, financials: FinancialRow[], calls: CallInputs): PeerRow {
  const m = computeMetrics(financials);   // no price bars: filed numbers only
  const mg = calls.management.get(c.ticker);
  const pr = calls.promises.get(c.ticker);
  const rf = calls.redFlags.get(c.ticker);
  const resolved = pr ? pr.delivered + pr.partial + pr.missed : 0;
  return {
    ticker: c.ticker, name: c.name, quarter: m.quarter, periodEnd: m.periodEnd, basis: m.basis, stale: false,
    ttmRevenue: m.ttmRevenue, revenueYoY: m.revenueYoY, patYoY: m.patYoY,
    ttmEbitdaMargin: m.ttmEbitdaMargin, marginChangeBps: m.marginChangeBps, roce: m.roce, debtToEquity: m.debtToEquity,
    management: mg?.composite ?? null, managementQuarter: mg?.quarter ?? null,
    promisesKept: pr && resolved ? ((pr.delivered + pr.partial / 2) / resolved) * 100 : null,
    promisesResolved: resolved,
    redFlags: rf?.count ?? null, redFlagQuarter: rf?.quarter ?? null,
  };
}

export function buildSector(sector: string, rows: PeerRow[]): PeerSector {
  const lenders = isLenderSector(sector);
  const clean = rows.map(r => {
    if (!lenders) return { ...r };
    const out = { ...r };
    for (const k of NOT_FOR_LENDERS) (out as Record<string, unknown>)[k] = null;
    return out;
  });
  const newest = clean.reduce((a, r) => (r.periodEnd && r.periodEnd > a ? r.periodEnd : a), '');
  for (const r of clean) r.stale = !!newest && (!r.periodEnd || r.periodEnd < newest);
  const medians: PeerSector['medians'] = {};
  const counts: PeerSector['counts'] = {};
  const ranks: PeerSector['ranks'] = Object.fromEntries(clean.map(r => [r.ticker, {}]));
  for (const [metric, better] of Object.entries(PEER_METRICS) as Array<[PeerMetric, 'higher' | 'lower']>) {
    const have = clean.filter(r => r[metric] != null) as Array<PeerRow & Record<PeerMetric, number>>;
    medians[metric] = median(have.map(r => r[metric]));
    counts[metric] = have.length;
    const sorted = [...have].sort((a, b) => (better === 'higher' ? b[metric] - a[metric] : a[metric] - b[metric]));
    // ties share the better rank
    let rank = 0;
    sorted.forEach((r, i) => {
      if (i === 0 || r[metric] !== sorted[i - 1][metric]) rank = i + 1;
      ranks[r.ticker][metric] = rank;
    });
    for (const r of clean) if (r[metric] == null) ranks[r.ticker][metric] = null;
  }
  clean.sort((a, b) => (b.ttmRevenue ?? -1) - (a.ttmRevenue ?? -1) || a.ticker.localeCompare(b.ticker));
  return { sector, lenders, rows: clean, medians, ranks, counts };
}

// ── Loader (daily job) ────────────────────────────────────────────────────────

export const viewName = (sector: string) => `peers:${sector}` as const;

async function callInputs(): Promise<CallInputs> {
  const [mg, pr, rf, calls] = await Promise.all([
    db().execute('SELECT ticker, quarter, composite FROM management_scores'),
    db().execute(`SELECT ticker, status, COUNT(*) AS n FROM guidance_promises
                  WHERE status IN ('delivered', 'partial', 'missed') GROUP BY ticker, status`),
    db().execute(`SELECT ticker, quarter, SUM(CASE WHEN severity IN ('Medium', 'High') THEN 1 ELSE 0 END) AS n
                  FROM red_flags GROUP BY ticker, quarter`),
    // Red flags are scanned when a transcript is ingested, so the latest ingested call is the
    // latest scanned one; a clean call has no red_flags rows and counts 0.
    db().execute('SELECT ticker, quarter FROM quarter_index WHERE ingested_at IS NOT NULL'),
  ]);
  const management: CallInputs['management'] = new Map();
  for (const r of mg.rows) {
    const t = String(r.ticker), q = String(r.quarter);
    const cur = management.get(t);
    if (!cur || quarterKey(q) > quarterKey(cur.quarter)) management.set(t, { quarter: q, composite: Number(r.composite) });
  }
  const promises: CallInputs['promises'] = new Map();
  for (const r of pr.rows) {
    const t = String(r.ticker);
    const p = promises.get(t) ?? promises.set(t, { delivered: 0, partial: 0, missed: 0 }).get(t)!;
    p[r.status as 'delivered' | 'partial' | 'missed'] = Number(r.n);
  }
  const flagCount = new Map(rf.rows.map(r => [`${r.ticker}|${r.quarter}`, Number(r.n)]));
  const redFlags: CallInputs['redFlags'] = new Map();
  for (const r of calls.rows) {
    const t = String(r.ticker), q = String(r.quarter);
    const cur = redFlags.get(t);
    if (!cur || quarterKey(q) > quarterKey(cur.quarter)) redFlags.set(t, { quarter: q, count: flagCount.get(`${t}|${q}`) ?? 0 });
  }
  return { management, promises, redFlags };
}

/** Daily job step: one cached view per sector. Returns the sectors and companies covered. */
export async function buildPeerViews(today = istDate(new Date())): Promise<{ sectors: number; companies: number }> {
  const companies = (await listCompanies()).filter(c => !INDEX_SYMBOLS.has(c.ticker) && c.sector.trim());
  // three years of quarters: TTM a year ago needs eight, and the balance sheet is half-yearly
  const [financials, calls] = await Promise.all([listFinancialsFrom(addDays(today, -3 * 365)), callInputs()]);
  const byTicker = new Map<string, FinancialRow[]>();
  for (const f of financials) (byTicker.get(f.ticker) ?? byTicker.set(f.ticker, []).get(f.ticker)!).push(f);
  const bySector = new Map<string, Company[]>();
  for (const c of companies) (bySector.get(c.sector) ?? bySector.set(c.sector, []).get(c.sector)!).push(c);
  let sectors = 0;
  for (const [sector, cs] of bySector) {
    await saveView(viewName(sector), buildSector(sector, cs.map(c => peerRow(c, byTicker.get(c.ticker) ?? [], calls))));
    sectors++;
  }
  return { sectors, companies: companies.length };
}

export async function readPeers(sector: string) {
  return readView<PeerSector>(viewName(sector));
}
