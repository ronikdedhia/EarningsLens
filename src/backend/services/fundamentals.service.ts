import { prevQuarterEnd } from './financials.service';
import type { FinancialRow, Statements } from './market-store.service';
import type { DailyBar } from './nse.service';

// 2026-12-14: the numbers the fundamental scans (scans.service.ts) and forensic checks
// (forensic.service.ts) read, computed from the results XBRL already stored. Pure functions:
// no network, no DB. Every figure is null when the filings needed for it aren't stored yet,
// and a scan treats null as "not enough data", never as a match.

/** Banks, NBFCs, insurers: lending and guarantees are their business (forensic checks, annual reports). */
// 2026-12-20: moved here from forensic.service.ts, so annual-report.service.ts can share it without an import cycle
export const FINANCIAL_SECTOR = /bank|financ|nbfc|insur|lending|capital market/i;

export interface FundamentalMetrics {
  quarter:          string | null;   // latest quarter on the chosen basis
  periodEnd:        string | null;
  basis:            FinancialRow['basis'] | null;
  revenueYoY:       number | null;   // % latest quarter vs the same quarter a year earlier
  patYoY:           number | null;
  ttmRevenue:       number | null;   // last four quarters, full rupees
  ttmPat:           number | null;
  ttmRevenueYoY:    number | null;   // % vs the four quarters a year earlier
  ttmPatYoY:        number | null;
  ttmEbitdaMargin:  number | null;   // %
  marginChangeBps:  number | null;   // TTM EBITDA margin vs a year earlier, basis points
  balanceSheetDate: string | null;
  equity:           number | null;
  debt:             number | null;
  debtYearAgo:      number | null;
  debtChangePct:    number | null;
  debtToEquity:     number | null;
  roce:             number | null;   // % TTM EBIT / (equity + debt) at the latest balance sheet
  cwipPct:          number | null;   // capital work in progress as % of property, plant and equipment
  close:            number | null;
  sma50:            number | null;
  sma200:           number | null;
  high52w:          number | null;
  fromHighPct:      number | null;   // % below the 52-week closing high (0 = at the high)
}

const pct = (cur: number | null, prev: number | null) =>
  cur == null || prev == null || prev === 0 ? null : ((cur - prev) / Math.abs(prev)) * 100;

/** One basis for every comparison: consolidated when the latest quarter has it, else standalone. */
export function chooseBasis(rows: FinancialRow[]): FinancialRow[] {
  if (!rows.length) return [];
  const latest = rows.reduce((a, r) => (r.periodEnd > a ? r.periodEnd : a), '');
  const basis = rows.some(r => r.periodEnd === latest && r.basis === 'Consolidated') ? 'Consolidated' : 'Standalone';
  return rows.filter(r => r.basis === basis).sort((a, b) => a.periodEnd.localeCompare(b.periodEnd));
}

/** Operating profit before interest: PBT − exceptional items + finance costs. */
export function ebit(r: FinancialRow): number | null {
  if (r.pbt == null || r.financeCosts == null) return null;
  return r.pbt - (r.exceptional ?? 0) + r.financeCosts;
}

type Field = (r: FinancialRow) => number | null;

/** Sum of the four quarters ending at `end`; null when any of them is missing. */
export function ttmAt(byEnd: Map<string, FinancialRow>, end: string, field: Field): number | null {
  let total = 0;
  for (let k = 0; k < 4; k++) {
    const r = byEnd.get(prevQuarterEnd(end, k));
    const v = r ? field(r) : null;
    if (v == null) return null;
    total += v;
  }
  return total;
}

/** Balance-sheet debt; a balance sheet without any borrowings line means no debt. */
export function debtOf(r: FinancialRow | undefined): number | null {
  if (!r) return null;
  if (r.debt != null) return r.debt;
  return r.statements?.equity != null ? 0 : null;
}

const hasBalanceSheet = (r: FinancialRow) => r.statements?.equity != null;

export function latestBalanceSheet(rows: FinancialRow[]): FinancialRow | undefined {
  return [...rows].reverse().find(hasBalanceSheet);
}

function sma(closes: number[], n: number): number | null {
  if (closes.length < n) return null;
  return closes.slice(-n).reduce((a, b) => a + b, 0) / n;
}

export function computeMetrics(allRows: FinancialRow[], bars: DailyBar[] = []): FundamentalMetrics {
  const rows = chooseBasis(allRows);
  const byEnd = new Map(rows.map(r => [r.periodEnd, r]));
  const last = rows[rows.length - 1];
  const m: FundamentalMetrics = {
    quarter: last?.quarter ?? null, periodEnd: last?.periodEnd ?? null, basis: last?.basis ?? null,
    revenueYoY: null, patYoY: null, ttmRevenue: null, ttmPat: null, ttmRevenueYoY: null, ttmPatYoY: null,
    ttmEbitdaMargin: null, marginChangeBps: null, balanceSheetDate: null, equity: null, debt: null,
    debtYearAgo: null, debtChangePct: null, debtToEquity: null, roce: null, cwipPct: null,
    close: null, sma50: null, sma200: null, high52w: null, fromHighPct: null,
  };
  if (last) {
    const yearAgo = byEnd.get(prevQuarterEnd(last.periodEnd, 4));
    m.revenueYoY = pct(last.revenue, yearAgo?.revenue ?? null);
    // PAT growth from a loss (or to one) isn't growth in any useful sense
    m.patYoY = last.pat != null && yearAgo?.pat != null && yearAgo.pat > 0 ? pct(last.pat, yearAgo.pat) : null;
    const end = last.periodEnd, endYearAgo = prevQuarterEnd(last.periodEnd, 4);
    m.ttmRevenue = ttmAt(byEnd, end, r => r.revenue);
    m.ttmPat = ttmAt(byEnd, end, r => r.pat);
    const revPrev = ttmAt(byEnd, endYearAgo, r => r.revenue);
    const patPrev = ttmAt(byEnd, endYearAgo, r => r.pat);
    m.ttmRevenueYoY = pct(m.ttmRevenue, revPrev);
    m.ttmPatYoY = m.ttmPat != null && patPrev != null && patPrev > 0 ? pct(m.ttmPat, patPrev) : null;
    const ebitdaNow = ttmAt(byEnd, end, r => r.ebitda);
    const ebitdaPrev = ttmAt(byEnd, endYearAgo, r => r.ebitda);
    m.ttmEbitdaMargin = ebitdaNow != null && m.ttmRevenue ? (ebitdaNow / m.ttmRevenue) * 100 : null;
    const marginPrev = ebitdaPrev != null && revPrev ? (ebitdaPrev / revPrev) * 100 : null;
    m.marginChangeBps = m.ttmEbitdaMargin != null && marginPrev != null ? (m.ttmEbitdaMargin - marginPrev) * 100 : null;
  }
  const bs = latestBalanceSheet(rows);
  if (bs) {
    const s = bs.statements as Statements;
    m.balanceSheetDate = bs.periodEnd;
    m.equity = s.equity;
    m.debt = debtOf(bs);
    m.debtYearAgo = debtOf(byEnd.get(prevQuarterEnd(bs.periodEnd, 4)));
    m.debtChangePct = m.debt != null && m.debtYearAgo ? pct(m.debt, m.debtYearAgo) : null;
    m.debtToEquity = m.debt != null && s.equity && s.equity > 0 ? m.debt / s.equity : null;
    const ebitTtm = ttmAt(byEnd, bs.periodEnd, ebit);
    const capital = s.equity != null && m.debt != null ? s.equity + m.debt : null;
    m.roce = ebitTtm != null && capital && capital > 0 ? (ebitTtm / capital) * 100 : null;
    m.cwipPct = s.cwip != null && s.fixedAssets ? (s.cwip / s.fixedAssets) * 100 : null;
  }
  const closes = [...bars].sort((a, b) => a.date.localeCompare(b.date)).map(b => b.close).filter(c => c > 0);
  if (closes.length) {
    m.close = closes[closes.length - 1];
    m.sma50 = sma(closes, 50);
    m.sma200 = sma(closes, 200);
    if (closes.length >= 200) {
      m.high52w = Math.max(...closes.slice(-252));
      m.fromHighPct = ((m.high52w - m.close) / m.high52w) * 100;
    }
  }
  return m;
}
