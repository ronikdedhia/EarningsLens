import { db, listCompanies, watchedTickers, firstTimeTickers, markChecked } from './turso.service';
import { escapeHtml } from './telegram.service';
import { listFinancials, getPriceBars, latestPledge, type SignalRow } from './market-store.service';
import { listShareholding, type ShareholdingRow } from './shareholding.service';
import { computeMetrics, type FundamentalMetrics } from './fundamentals.service';
import { istDate, addDays } from './nse.service';
import { mapLimit } from '../utils/concurrency';

// 2026-12-14: fixed fundamental and holdings scans over the tracked companies, in the spirit of
// StockScans' ready-made scans. The rules are written down here, not tuned per company. The
// daily job stores who matches each scan (scan_members) and sends one Telegram message when a
// company enters or leaves a fundamental scan. Holdings changes already get a per-company
// message from shareholding.service, so holdings scans are shown on the web page and /scans only.

export type ScanKind = 'fundamental' | 'holdings';

export interface ScanInput {
  metrics:  FundamentalMetrics;
  holdings: ShareholdingRow[];          // oldest first
  pledge:   PledgeState | null;
  today?:   string;                     // YYYY-MM-DD, default today in India
}

export interface PledgeState {
  pctOfPromoter: number | null;   // pledged shares as % of the promoter holding
  rising:        boolean;
  asOf:          string;
}

/** null: not enough data to tell. */
export type ScanResult = { match: boolean; detail: string } | null;

export interface ScanDef {
  id:    string;
  label: string;
  kind:  ScanKind;
  rule:  string;   // shown on the page, so the reader knows exactly what matched
  test:  (i: ScanInput) => ScanResult;
}

const f1 = (v: number) => v.toFixed(1);
const signed = (v: number, unit = '%') => `${v >= 0 ? '+' : ''}${v.toFixed(1)}${unit}`;
const all = (...xs: Array<number | null>) => xs.every(x => x != null);

/** The latest two shareholding quarters, if the newer one is within ~7 months. */
function lastTwo(rows: ShareholdingRow[], today = istDate(new Date())): [ShareholdingRow, ShareholdingRow] | null {
  if (rows.length < 2) return null;
  const cur = rows[rows.length - 1], prev = rows[rows.length - 2];
  return cur.periodEnd >= addDays(today, -215) ? [prev, cur] : null;
}

function holdingDelta(field: 'promoter' | 'fii' | 'dii' | 'mf', min: number, up: boolean, label: string) {
  return (i: ScanInput): ScanResult => {
    const pair = lastTwo(i.holdings, i.today);
    if (!pair || pair[0][field] == null || pair[1][field] == null) return null;
    const d = (pair[1][field] as number) - (pair[0][field] as number);
    return { match: up ? d >= min : d <= -min, detail: `${label} ${signed(d, ' pp')} to ${f1(pair[1][field] as number)}% (${pair[1].periodEnd})` };
  };
}

export const SCANS: ScanDef[] = [
  // ── Fundamental ──
  {
    id: 'high_growth', label: 'High growth', kind: 'fundamental',
    rule: 'Latest quarter revenue +15% or more and PAT +20% or more year on year',
    test: ({ metrics: m }) => {
      if (!all(m.revenueYoY, m.patYoY)) return null;
      return { match: m.revenueYoY! >= 15 && m.patYoY! >= 20, detail: `${m.quarter}: revenue ${signed(m.revenueYoY!)}, PAT ${signed(m.patYoY!)} YoY` };
    },
  },
  {
    id: 'super_growth', label: 'Growth leader', kind: 'fundamental',
    rule: 'High growth, ROCE 15%+, debt/equity under 1, price above its 50-day average and that above the 200-day, within 15% of the 52-week high',
    test: ({ metrics: m }) => {
      if (!all(m.revenueYoY, m.patYoY, m.roce, m.debtToEquity, m.close, m.sma50, m.sma200, m.fromHighPct)) return null;
      const match = m.revenueYoY! >= 15 && m.patYoY! >= 20 && m.roce! >= 15 && m.debtToEquity! < 1
        && m.close! > m.sma50! && m.sma50! > m.sma200! && m.fromHighPct! <= 15;
      return { match, detail: `revenue ${signed(m.revenueYoY!)}, PAT ${signed(m.patYoY!)}, ROCE ${f1(m.roce!)}%, ${f1(m.fromHighPct!)}% below 52w high` };
    },
  },
  {
    id: 'margin_expansion', label: 'Margin expansion', kind: 'fundamental',
    rule: 'TTM EBITDA margin up 100 bp or more year on year, with TTM revenue growing',
    test: ({ metrics: m }) => {
      if (!all(m.marginChangeBps, m.ttmRevenueYoY, m.ttmEbitdaMargin)) return null;
      return { match: m.marginChangeBps! >= 100 && m.ttmRevenueYoY! > 0, detail: `TTM EBITDA margin ${f1(m.ttmEbitdaMargin!)}% (${signed(m.marginChangeBps!, ' bp')}), revenue ${signed(m.ttmRevenueYoY!)}` };
    },
  },
  {
    id: 'deleveraging', label: 'Cutting debt', kind: 'fundamental',
    rule: 'Borrowings down 15% or more from a year earlier, with TTM profit growing',
    test: ({ metrics: m }) => {
      if (!all(m.debtChangePct, m.ttmPatYoY)) return null;
      return { match: m.debtChangePct! <= -15 && m.ttmPatYoY! > 0, detail: `debt ${signed(m.debtChangePct!)} to ${m.balanceSheetDate}, TTM PAT ${signed(m.ttmPatYoY!)}` };
    },
  },
  {
    id: 'capex_expansion', label: 'Heavy capex', kind: 'fundamental',
    rule: 'Capital work in progress 15%+ of fixed assets, with revenue +15% or more year on year',
    test: ({ metrics: m }) => {
      if (!all(m.cwipPct, m.revenueYoY)) return null;
      return { match: m.cwipPct! >= 15 && m.revenueYoY! >= 15, detail: `CWIP ${f1(m.cwipPct!)}% of fixed assets (${m.balanceSheetDate}), revenue ${signed(m.revenueYoY!)}` };
    },
  },
  {
    id: 'quality', label: 'High ROCE, low debt', kind: 'fundamental',
    rule: 'ROCE 20%+ and debt/equity 0.5 or less, profitable over the last four quarters',
    test: ({ metrics: m }) => {
      if (!all(m.roce, m.debtToEquity, m.ttmPat)) return null;
      return { match: m.roce! >= 20 && m.debtToEquity! <= 0.5 && m.ttmPat! > 0, detail: `ROCE ${f1(m.roce!)}%, debt/equity ${m.debtToEquity!.toFixed(2)}` };
    },
  },
  // ── Holdings ──
  { id: 'promoter_buying', label: 'Promoter buying', kind: 'holdings', rule: 'Promoter holding up 0.5 pp or more in the latest quarter', test: holdingDelta('promoter', 0.5, true, 'Promoter') },
  { id: 'promoter_selling', label: 'Promoter selling', kind: 'holdings', rule: 'Promoter holding down 0.5 pp or more in the latest quarter', test: holdingDelta('promoter', 0.5, false, 'Promoter') },
  { id: 'fii_buying', label: 'FII buying', kind: 'holdings', rule: 'FII holding up 1 pp or more in the latest quarter', test: holdingDelta('fii', 1, true, 'FII') },
  { id: 'fii_selling', label: 'FII selling', kind: 'holdings', rule: 'FII holding down 1 pp or more in the latest quarter', test: holdingDelta('fii', 1, false, 'FII') },
  {
    id: 'mf_buying', label: 'Mutual funds buying', kind: 'holdings',
    rule: 'Mutual fund holding up 0.5 pp or more, or a new fund at 1%+, in the latest quarter',
    test: ({ holdings, today }) => {
      const pair = lastTwo(holdings, today);
      if (!pair || pair[0].mf == null || pair[1].mf == null) return null;
      const d = pair[1].mf - pair[0].mf;
      const before = new Set(pair[0].holders.map(h => h.name.toUpperCase()));
      const fresh = pair[1].holders.filter(h => h.category === 'MF' && !before.has(h.name.toUpperCase()));
      return { match: d >= 0.5 || fresh.length > 0, detail: `MF ${signed(d, ' pp')} to ${f1(pair[1].mf)}%${fresh.length ? `; new: ${fresh.map(h => h.name).join(', ')}` : ''}` };
    },
  },
  {
    id: 'retail_surge', label: 'Retail rush', kind: 'holdings',
    rule: 'Number of shareholders up 15% or more in the latest quarter',
    test: ({ holdings, today }) => {
      const pair = lastTwo(holdings, today);
      if (!pair || !pair[0].shareholders || pair[1].shareholders == null) return null;
      const g = ((pair[1].shareholders - pair[0].shareholders) / pair[0].shareholders) * 100;
      return { match: g >= 15, detail: `shareholders ${signed(g)} to ${pair[1].shareholders.toLocaleString('en-IN')}` };
    },
  },
  {
    id: 'pledge_high', label: 'High promoter pledge', kind: 'holdings',
    rule: '10%+ of the promoter holding pledged',
    test: ({ pledge }) => {
      if (!pledge || pledge.pctOfPromoter == null) return null;
      return { match: pledge.pctOfPromoter >= 10, detail: `${f1(pledge.pctOfPromoter)}% of promoter shares pledged${pledge.rising ? ', rising' : ''} (${pledge.asOf})` };
    },
  },
];

export const scanDef = (id: string) => SCANS.find(s => s.id === id);

/** Pledge as % of the promoter holding, from the snapshot signalsService stores. */
export function pledgeState(s: SignalRow | null): PledgeState | null {
  if (!s) return null;
  const m = s.detail.match(/\(([\d.]+)% of promoter holding\)/);
  return { pctOfPromoter: m ? Number(m[1]) : null, rising: s.direction === 'increase', asOf: s.eventDate };
}

export interface ScanMatch { scan: string; ticker: string; detail: string }

export function evaluateScans(ticker: string, input: ScanInput): { matches: ScanMatch[]; unknown: string[] } {
  const matches: ScanMatch[] = [];
  const unknown: string[] = [];
  for (const s of SCANS) {
    const r = s.test(input);
    if (r == null) unknown.push(s.id);
    else if (r.match) matches.push({ scan: s.id, ticker, detail: r.detail });
  }
  return { matches, unknown };
}

/** What changed between the stored members and today's matches (key: scan|ticker). */
export function diffMembers(prev: ScanMatch[], cur: ScanMatch[]): { entered: ScanMatch[]; left: ScanMatch[]; stayed: ScanMatch[] } {
  const key = (m: ScanMatch) => `${m.scan}|${m.ticker}`;
  const before = new Map(prev.map(m => [key(m), m]));
  const now = new Set(cur.map(key));
  return {
    entered: cur.filter(m => !before.has(key(m))),
    stayed:  cur.filter(m => before.has(key(m))),
    left:    prev.filter(m => !now.has(key(m))),
  };
}

/** One Telegram message for fundamental-scan entries and exits; null when nothing moved. */
export function formatScanChanges(entered: ScanMatch[], left: ScanMatch[]): string | null {
  const fundamental = (m: ScanMatch) => scanDef(m.scan)?.kind === 'fundamental';
  const e = entered.filter(fundamental), l = left.filter(fundamental);
  if (!e.length && !l.length) return null;
  const label = (m: ScanMatch) => escapeHtml(scanDef(m.scan)?.label ?? m.scan);
  const lines = ['🔎 <b>Scans</b>'];
  for (const m of e) lines.push(`  ✅ <b>${escapeHtml(m.ticker)}</b> entered <i>${label(m)}</i>: ${escapeHtml(m.detail)}`);
  for (const m of l) lines.push(`  ✖ <b>${escapeHtml(m.ticker)}</b> left <i>${label(m)}</i>`);
  return lines.join('\n');
}

// ── Store ─────────────────────────────────────────────────────────────────────

export interface ScanMember extends ScanMatch { since: string; updatedAt: string }

export async function listScanMembers(opts: { scan?: string; ticker?: string } = {}): Promise<ScanMember[]> {
  const where: string[] = [];
  const args: string[] = [];
  if (opts.scan)   { where.push('scan = ?');   args.push(opts.scan); }
  if (opts.ticker) { where.push('ticker = ?'); args.push(opts.ticker); }
  const { rows } = await db().execute({
    sql: `SELECT scan, ticker, detail, since, updated_at FROM scan_members
          ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY scan, ticker`,
    args,
  });
  return rows.map(r => ({ scan: String(r.scan), ticker: String(r.ticker), detail: String(r.detail ?? ''),
    since: String(r.since ?? ''), updatedAt: String(r.updated_at ?? '') }));
}

export async function scanInputFor(ticker: string, today = istDate(new Date())): Promise<ScanInput> {
  const [rows, bars, holdings, pledge] = await Promise.all([
    listFinancials(ticker), getPriceBars(ticker, addDays(today, -400)), listShareholding(ticker), latestPledge(ticker),
  ]);
  return { metrics: computeMetrics(rows, bars), holdings, pledge: pledgeState(pledge), today };
}

/**
 * Re-evaluates every scan for every tracked company and stores the result. The first run
 * (empty table) only records members: announcing every existing match as "entered" would
 * be one long message of old news.
 */
export async function runScans(opts: { tickers?: string[] } = {}): Promise<{ message: string | null; matches: number; failures: string[] }> {
  const tickers = opts.tickers ?? (await listCompanies()).map(c => c.ticker);
  const failures: string[] = [];
  const cur: ScanMatch[] = [];
  const done = new Set<string>();
  await mapLimit(tickers, 8, async t => {
    try {
      cur.push(...evaluateScans(t, await scanInputFor(t)).matches);
      done.add(t);
    } catch (err) {
      failures.push(`${t}: ${String((err as Error).message ?? err).slice(0, 80)}`);
    }
  });
  // A company that failed to load keeps its stored memberships instead of "leaving" every scan
  const stored = await listScanMembers();
  const firstRun = !stored.length;
  const watched = await watchedTickers();   // 2026-12-15: alerts only for watched companies
  const baseline = await firstTimeTickers('scanned_at');   // a company's first run is a baseline
  const news = (m: ScanMatch) => !baseline.has(m.ticker);
  const prev = stored.filter(m => done.has(m.ticker));
  const { entered, left, stayed } = diffMembers(prev, cur);
  const stmts = [
    ...entered.map(m => ({ sql: `INSERT INTO scan_members (scan, ticker, detail) VALUES (?, ?, ?)
                                 ON CONFLICT (scan, ticker) DO UPDATE SET detail = excluded.detail, updated_at = datetime('now')`,
                           args: [m.scan, m.ticker, m.detail] })),
    ...stayed.map(m => ({ sql: `UPDATE scan_members SET detail = ?, updated_at = datetime('now') WHERE scan = ? AND ticker = ?`,
                          args: [m.detail, m.scan, m.ticker] })),
    ...left.map(m => ({ sql: 'DELETE FROM scan_members WHERE scan = ? AND ticker = ?', args: [m.scan, m.ticker] })),
    // 2026-12-15: history for the Saturday digest (not on the first run: those aren't news)
    ...(firstRun ? [] : [
      ...entered.filter(news).map(m => ({ sql: `INSERT INTO scan_history (scan, ticker, event, detail) VALUES (?, ?, 'entered', ?)`, args: [m.scan, m.ticker, m.detail] })),
      ...left.map(m => ({ sql: `INSERT INTO scan_history (scan, ticker, event, detail) VALUES (?, ?, 'left', '')`, args: [m.scan, m.ticker] })),
    ]),
  ];
  for (let i = 0; i < stmts.length; i += 200) await db().batch(stmts.slice(i, i + 200), 'write');
  const message = firstRun
    ? (cur.length ? `🔎 <b>Scans</b> set up: ${cur.length} matches across ${new Set(cur.map(m => m.ticker)).size} companies. From now on you get entries and exits.` : null)
    : formatScanChanges(entered.filter(m => watched.has(m.ticker) && news(m)), left.filter(m => watched.has(m.ticker)));
  await markChecked('scanned_at', [...done].filter(t => baseline.has(t)));
  return { message, matches: cur.length, failures };
}

/** /scans [TICKER] in Telegram. */
export function formatScansMessage(members: ScanMatch[], ticker?: string): string {
  if (!members.length) return ticker ? `${escapeHtml(ticker)} is in no scan right now.` : 'No company matches any scan right now.';
  const lines = [ticker ? `🔎 <b>${escapeHtml(ticker)}</b> scans` : '🔎 <b>Scans</b>'];
  for (const s of SCANS) {
    const hits = members.filter(m => m.scan === s.id);
    if (!hits.length) continue;
    lines.push(ticker ? `  · <i>${escapeHtml(s.label)}</i>: ${escapeHtml(hits[0].detail)}`
      : `  · <i>${escapeHtml(s.label)}</i>: ${hits.map(h => escapeHtml(h.ticker)).join(', ')}`);
  }
  return lines.join('\n');
}
