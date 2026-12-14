import { db, listCompanies, type Company } from './turso.service';
import { escapeHtml, notifyAsync } from './telegram.service';
import { listFinancialsFiledSince, listFinancialsForPeriods, getPriceBarsMany } from './market-store.service';
import { compareHoldings, type ShareholdingRow } from './shareholding.service';
import { resultsTable, readView, periodReturn, type ResultRow } from './market-views.service';
import { prevQuarterEnd } from './financials.service';
import { scanDef } from './scans.service';
import { FORENSIC_CHECKS } from './forensic.service';
import { NIFTY, NIFTY_500, istDate, addDays } from './nse.service';
import { formatCoverage } from './coverage.service';

// 2026-12-15: the Saturday digest (StockScans calls theirs the "Weekly Ritual"). One Telegram
// message, 09:00 IST Saturday: the week's results, scan entries and exits, new forensic flags and
// holdings changes. Watched companies are listed; the rest of coverage is counted and the most
// notable few named, so the message stays short at 2,000 companies.

export interface WeeklyData {
  weekTo: string;
  index: { name: string; week: number | null } | null;
  results: ResultRow[];
  scans: Array<{ scan: string; ticker: string; event: 'entered' | 'left'; detail: string }>;
  flags: Array<{ ticker: string; checkId: string; severity: string; detail: string }>;
  holdings: Array<{ ticker: string; periodEnd: string; alerts: string[] }>;
  watched: Set<string>;
  coverage: string;
}

const pct = (v: number | null, d = 0) => (v == null ? 'n/a' : `${v >= 0 ? '+' : ''}${v.toFixed(d)}%`);
const e = escapeHtml;

/** The message (pure, for tests). */
export function formatWeekly(d: WeeklyData): string {
  const mine = <T extends { ticker: string }>(xs: T[]) => xs.filter(x => d.watched.has(x.ticker));
  const others = <T extends { ticker: string }>(xs: T[]) => xs.filter(x => !d.watched.has(x.ticker));
  const date = new Date(`${d.weekTo}T00:00:00Z`).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', timeZone: 'UTC' });
  const lines = [`🗓 <b>Week to ${date}</b>` + (d.index?.week != null ? ` · ${e(d.index.name)} ${pct(d.index.week * 100, 1)}` : '')];

  const res = d.results;
  if (res.length) {
    lines.push('', `<b>Results</b> · ${res.length} reported`);
    for (const r of mine(res)) lines.push(`  ${e(r.ticker)} ${e(r.quarter)}: revenue ${pct(r.revenueYoY)}, PAT ${pct(r.patYoY)}` + (r.react1d != null ? `, next day ${pct(r.react1d * 100, 1)} vs NIFTY` : ''));
    const ranked = others(res).filter(r => r.patYoY != null).sort((a, b) => (b.patYoY as number) - (a.patYoY as number));
    if (ranked.length >= 6) {
      lines.push(`  Best: ${ranked.slice(0, 3).map(r => `${e(r.ticker)} ${pct(r.patYoY)}`).join(', ')}`);
      lines.push(`  Worst: ${ranked.slice(-3).reverse().map(r => `${e(r.ticker)} ${pct(r.patYoY)}`).join(', ')}`);
    }
  }

  const entered = d.scans.filter(s => s.event === 'entered'), left = d.scans.filter(s => s.event === 'left');
  if (d.scans.length) {
    lines.push('', `<b>Scans</b> · ${entered.length} entries, ${left.length} exits`);
    for (const s of mine(d.scans)) lines.push(`  ${s.event === 'entered' ? '✅' : '✖'} ${e(s.ticker)} ${s.event} <i>${e(scanDef(s.scan)?.label ?? s.scan)}</i>`);
    const byScan = new Map<string, number>();
    for (const s of others(entered)) byScan.set(s.scan, (byScan.get(s.scan) ?? 0) + 1);
    const top = [...byScan].sort((a, b) => b[1] - a[1]).slice(0, 3);
    if (top.length) lines.push(`  Most new entries: ${top.map(([s, n]) => `${e(scanDef(s)?.label ?? s)} ${n}`).join(', ')}`);
  }

  if (d.flags.length) {
    const high = d.flags.filter(f => f.severity === 'High');
    lines.push('', `<b>New forensic flags</b> · ${d.flags.length} (${high.length} High)`);
    for (const f of mine(d.flags)) lines.push(`  ${f.severity === 'High' ? '🔴' : '🟠'} ${e(f.ticker)} <i>${e(FORENSIC_CHECKS[f.checkId]?.label ?? f.checkId)}</i>: ${e(f.detail.slice(0, 120))}`);
    const otherHigh = others(high);
    if (otherHigh.length) lines.push(`  High elsewhere: ${otherHigh.slice(0, 6).map(f => `${e(f.ticker)} (${e(FORENSIC_CHECKS[f.checkId]?.label ?? f.checkId)})`).join(', ')}${otherHigh.length > 6 ? ', …' : ''}`);
  }

  const moved = d.holdings.filter(h => h.alerts.length);
  if (moved.length) {
    lines.push('', `<b>Holdings</b> · ${moved.length} companies with notable changes`);
    for (const h of mine(moved)) lines.push(`  ${e(h.ticker)}: ${h.alerts.slice(0, 3).map(e).join('; ')}`);
    const promoter = others(moved).filter(h => h.alerts.some(a => /^Promoter/.test(a)));
    if (promoter.length) lines.push(`  Promoter moves elsewhere: ${promoter.slice(0, 8).map(h => e(h.ticker)).join(', ')}${promoter.length > 8 ? ', …' : ''}`);
  }

  if (lines.length === 1) lines.push('A quiet week: no results, scan changes, new flags or holdings changes.');
  lines.push('', d.coverage);
  return lines.join('\n');
}

export async function gatherWeekly(today = istDate(new Date())): Promise<WeeklyData> {
  const since = addDays(today, -7);
  const companies = await listCompanies();
  const byTicker = new Map<string, Company>(companies.map(c => [c.ticker, c]));
  const watched = new Set(companies.filter(c => c.watch).map(c => c.ticker));

  // results filed this week, grouped by quarter end (YoY needs the year-ago rows)
  const filed = await listFinancialsFiledSince(since);
  const ends = [...new Set(filed.map(r => r.periodEnd))];
  const rows = await listFinancialsForPeriods([...ends, ...ends.map(p => prevQuarterEnd(p, 4))]);
  const tickers = [...new Set(filed.map(r => r.ticker))];
  const bars = await getPriceBarsMany([...tickers, NIFTY], addDays(today, -40));
  const results = ends.flatMap(pe => resultsTable(pe, rows, byTicker, bars, bars.get(NIFTY) ?? []))
    .filter(r => r.filedAt.slice(0, 10) >= since);

  const { rows: sh } = await db().execute({ sql: `SELECT scan, ticker, event, detail FROM scan_history WHERE at >= ? ORDER BY at`, args: [since] })
    .catch(() => ({ rows: [] as Array<Record<string, unknown>> }));
  const { rows: fl } = await db().execute({
    sql: `SELECT ticker, check_id, severity, detail FROM forensic_flags WHERE first_seen >= ? AND severity IN ('Medium','High') ORDER BY severity DESC`,
    args: [since],
  }).catch(() => ({ rows: [] as Array<Record<string, unknown>> }));

  // shareholding filed this week vs each company's previous quarter
  const { rows: hs } = await db().execute({
    sql: `SELECT s.* FROM shareholding s WHERE s.ticker IN (SELECT ticker FROM shareholding WHERE filed_at >= ?) ORDER BY s.ticker, s.period_end`,
    args: [since],
  });
  const holdingsBy = new Map<string, ShareholdingRow[]>();
  for (const r of hs) {
    const row: ShareholdingRow = {
      ticker: String(r.ticker), periodEnd: String(r.period_end), promoter: r.promoter == null ? null : Number(r.promoter),
      fii: r.fii == null ? null : Number(r.fii), dii: r.dii == null ? null : Number(r.dii), mf: r.mf == null ? null : Number(r.mf),
      publicPct: r.public_pct == null ? null : Number(r.public_pct), totalShares: r.total_shares == null ? null : Number(r.total_shares),
      shareholders: r.shareholders == null ? null : Number(r.shareholders), holders: JSON.parse(String(r.holders ?? '[]')),
      filedAt: String(r.filed_at ?? ''), recordId: String(r.record_id ?? ''),
    };
    (holdingsBy.get(row.ticker) ?? holdingsBy.set(row.ticker, []).get(row.ticker)!).push(row);
  }
  const holdings = [...holdingsBy].flatMap(([ticker, list]) => {
    const cur = list[list.length - 1];
    if (!cur || cur.filedAt < since || list.length < 2) return [];
    return [{ ticker, periodEnd: cur.periodEnd, alerts: compareHoldings(list[list.length - 2], cur).alerts }];
  });

  const rel = await readView<{ index: Record<string, number | null>; benchmark: string }>('relative').catch(() => null);
  let index: WeeklyData['index'] = rel ? { name: rel.content.benchmark, week: rel.content.index['1W'] ?? null } : null;
  if (!index) {
    const n = (await getPriceBarsMany([NIFTY_500], addDays(today, -20))).get(NIFTY_500) ?? [];
    index = { name: NIFTY_500, week: periodReturn(n, 5) };
  }
  return {
    weekTo: today, index, results,
    scans: sh.map(r => ({ scan: String(r.scan), ticker: String(r.ticker), event: String(r.event) as 'entered' | 'left', detail: String(r.detail ?? '') })),
    flags: fl.map(r => ({ ticker: String(r.ticker), checkId: String(r.check_id), severity: String(r.severity), detail: String(r.detail ?? '') })),
    holdings, watched, coverage: await formatCoverage(),
  };
}

let weeklyInFlight: Promise<string> | null = null;

/** Saturday 09:00 IST job (scripts/run-job.ts weekly). */
export function runWeeklyDigest(): Promise<string> {
  if (weeklyInFlight) return weeklyInFlight;
  weeklyInFlight = (async () => {
    const text = formatWeekly(await gatherWeekly());
    await notifyAsync(text);
    return text;
  })().finally(() => { weeklyInFlight = null; });
  return weeklyInFlight;
}
