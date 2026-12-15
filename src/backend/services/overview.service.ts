import { db, getCompany, listCompanies, getIngestedQuarters, getDailyFilings, watchedTickers } from './turso.service';
import { scrollChunks } from './qdrant.service';
import { chunkBlocks, packWindows, quarterToInt } from '../utils/transcript';
import { extractOverviewNotes, synthesizeOverview, type CompanyOverview, type OverviewNotes } from './groq.service';
import { financialsEvidence, crore } from './financials.service';
import { listFinancials } from './market-store.service';
import { computeMetrics, type FundamentalMetrics } from './fundamentals.service';
import { escapeHtml } from './telegram.service';
import { DailyLimitError } from './llm';
import { istDate, addDays } from './nse.service';
import { checkNumbers, allText } from '../utils/number-check';

// 2026-12-14: business overview and growth catalysts per company, rebuilt after each new
// earnings call (StockScans calls these "Business Overview" and "Growth Catalysts"). Built from
// the latest transcript (map step per window), the filed numbers and recent important filings;
// the previous page is passed in so catalysts carry a status (new / continuing / changed /
// dropped). Groq's daily cap is the constraint: the daily job rebuilds OVERVIEW_PER_DAY (2).

/** The overview plus the figures in it that appear nowhere in its sources (2026-12-15). */
export type CheckedOverview = CompanyOverview & { numbersChecked?: number; unverified?: string[] };

export interface StoredOverview {
  ticker:      string;
  quarter:     string;
  overview:    CheckedOverview;
  sources:     string[];
  generatedAt: string;
}

// Prepared remarks first: that's where management describes the business and its plans
const MAX_WINDOWS = () => Math.max(1, Number(process.env.OVERVIEW_MAX_WINDOWS) || 4);

export async function getOverview(ticker: string): Promise<StoredOverview | null> {
  const { rows } = await db().execute({
    sql: 'SELECT ticker, quarter, content, sources, generated_at FROM company_overviews WHERE ticker = ?',
    args: [ticker],
  });
  const r = rows[0];
  if (!r) return null;
  try {
    return { ticker: String(r.ticker), quarter: String(r.quarter), overview: JSON.parse(String(r.content)),
      sources: JSON.parse(String(r.sources ?? '[]')), generatedAt: String(r.generated_at ?? '') };
  } catch {
    return null;
  }
}

async function saveOverview(o: Omit<StoredOverview, 'generatedAt'>): Promise<void> {
  await db().execute({
    sql: `INSERT INTO company_overviews (ticker, quarter, content, sources) VALUES (?, ?, ?, ?)
          ON CONFLICT (ticker) DO UPDATE SET quarter = excluded.quarter, content = excluded.content,
            sources = excluded.sources, generated_at = datetime('now')`,
    args: [o.ticker, o.quarter, JSON.stringify(o.overview), JSON.stringify(o.sources)],
  });
}

const pct = (v: number | null, unit = '%') => (v == null ? 'n/a' : `${v >= 0 ? '+' : ''}${v.toFixed(1)}${unit}`);

/** The numbers block the synthesis reads: plain text, every figure from the filings. */
export function metricsText(m: FundamentalMetrics): string {
  const lines = [`[Computed from exchange filings, ${m.basis ?? 'n/a'} basis]`];
  if (m.ttmRevenue != null) lines.push(`TTM revenue ${crore(m.ttmRevenue)} (${pct(m.ttmRevenueYoY)} YoY), TTM PAT ${crore(m.ttmPat)} (${pct(m.ttmPatYoY)} YoY)`);
  if (m.ttmEbitdaMargin != null) lines.push(`TTM EBITDA margin ${m.ttmEbitdaMargin.toFixed(1)}% (${pct(m.marginChangeBps, ' bp')} YoY)`);
  if (m.roce != null) lines.push(`ROCE ${m.roce.toFixed(1)}%, debt/equity ${m.debtToEquity?.toFixed(2) ?? 'n/a'} at ${m.balanceSheetDate}`);
  if (m.cwipPct != null) lines.push(`Capital work in progress ${m.cwipPct.toFixed(0)}% of fixed assets`);
  return lines.join('\n');
}

/** Everything the reduce step reads, in one string (pure, for tests). */
export function overviewContext(p: {
  quarter: string; notes: OverviewNotes; results: string; metrics: string;
  filings: Array<{ date: string; title: string; summary: string }>; previous: CompanyOverview | null;
}): string {
  const parts = [
    `=== Notes from the ${p.quarter} earnings call ===`,
    'Business:', ...p.notes.business.map(s => `- ${s}`),
    'Catalysts:', ...p.notes.catalysts.map(c => `- ${c.title}: ${c.detail} (quote: "${c.evidence}")`),
    'Risks:', ...p.notes.risks.map(s => `- ${s}`),
  ];
  if (p.results) parts.push('', '=== Reported results ===', p.results);
  if (p.metrics) parts.push('', p.metrics);
  if (p.filings.length) parts.push('', '=== Important exchange filings, last 120 days ===', ...p.filings.map(f => `- ${f.date} ${f.title}${f.summary ? `: ${f.summary}` : ''}`));
  if (p.previous) {
    parts.push('', '=== Previous version of this page ===', p.previous.business,
      'Catalysts:', ...p.previous.catalysts.filter(c => c.status !== 'dropped').map(c => `- ${c.title}: ${c.detail}`));
  }
  return parts.join('\n');
}

export async function buildOverview(ticker: string): Promise<StoredOverview> {
  const company = await getCompany(ticker);
  if (!company) throw new Error(`${ticker} is not tracked`);
  const quarters = (await getIngestedQuarters(ticker)).sort((a, b) => quarterToInt(a) - quarterToInt(b));
  const quarter = quarters[quarters.length - 1];
  if (!quarter) throw new Error(`no ingested transcript for ${ticker}`);
  const chunks = await scrollChunks({ ticker, quarters: [quarter] }, 2000);
  if (!chunks.length) throw new Error(`no transcript text stored for ${ticker} ${quarter}`);
  const prepared = chunks.filter(c => c.section !== 'qa');
  const qa = chunks.filter(c => c.section === 'qa');
  const windows = [...packWindows(chunkBlocks(prepared)), ...packWindows(chunkBlocks(qa))].slice(0, MAX_WINDOWS());
  const notes = await extractOverviewNotes(ticker, quarter, windows);
  const today = istDate(new Date());
  const [results, rows, filings, previous] = await Promise.all([
    financialsEvidence(ticker, quarter).catch(() => ''),
    listFinancials(ticker),
    getDailyFilings({ ticker, importantOnly: true, limit: 40 }),
    getOverview(ticker),
  ]);
  const recent = filings.filter(f => f.filingDate >= addDays(today, -120)).slice(0, 10)
    .map(f => ({ date: f.filingDate, title: f.title.slice(0, 160), summary: (f.insights?.summary ?? '').slice(0, 240) }));
  const context = overviewContext({
    quarter, notes, results, metrics: metricsText(computeMetrics(rows)), filings: recent, previous: previous?.overview ?? null,
  });
  const overview = withNumberCheck(await synthesizeOverview(ticker, company.name, quarter, context), [context, ...windows].join('\n'));
  const sources = [`${quarter} earnings call (${windows.length} of ${packWindows(chunkBlocks(chunks)).length} parts)`];
  if (results) sources.push(`${quarter} results filing`);
  if (recent.length) sources.push(`${recent.length} filings since ${addDays(today, -120)}`);
  const stored = { ticker, quarter, overview, sources };
  await saveOverview(stored);
  return { ...stored, generatedAt: new Date().toISOString() };
}

/** Marks every figure in the overview that its sources don't contain (catalyst status words excluded). */
export function withNumberCheck(o: CheckedOverview, sources: string): CheckedOverview {
  const { numbersChecked: _n, unverified: _u, ...page } = o;   // a previous check's output isn't a claim
  const claim = allText({ ...page, catalysts: page.catalysts.map(c => ({ title: c.title, detail: c.detail, evidence: c.evidence })) });
  const r = checkNumbers(claim, sources);
  return { ...page, numbersChecked: r.checked, unverified: r.unverified };
}

const unverifiedLine = (u?: string[]) =>
  (u?.length ? `  ⚠ Not found in the sources: ${u.slice(0, 6).map(escapeHtml).join(', ')}${u.length > 6 ? ` and ${u.length - 6} more` : ''}` : null);

/** Telegram note when a company's page is rebuilt after a new call. */
export function formatOverviewUpdate(o: Pick<StoredOverview, 'ticker' | 'quarter' | 'overview'>): string {
  const live = o.overview.catalysts.filter(c => c.status !== 'dropped');
  const dropped = o.overview.catalysts.filter(c => c.status === 'dropped');
  const tag = (s: string) => (s === 'new' ? ' 🆕' : s === 'changed' ? ' ✏️' : '');
  const lines = [`🏢 <b>${escapeHtml(o.ticker)}</b> growth catalysts after ${escapeHtml(o.quarter)}`];
  for (const c of live.slice(0, 5)) lines.push(`  · <b>${escapeHtml(c.title)}</b>${tag(c.status)}: ${escapeHtml(c.detail)}`);
  if (dropped.length) lines.push(`  Not mentioned any more: ${dropped.map(c => escapeHtml(c.title)).join(', ')}`);
  if (o.overview.changedSinceLast && !/^first version/i.test(o.overview.changedSinceLast)) lines.push(`  <i>${escapeHtml(o.overview.changedSinceLast)}</i>`);
  const warn = unverifiedLine(o.overview.unverified);
  if (warn) lines.push(warn);
  return lines.join('\n');
}

/** /overview TICKER in Telegram. */
export function formatOverviewMessage(o: StoredOverview): string {
  const lines = [`🏢 <b>${escapeHtml(o.ticker)}</b> (from the ${escapeHtml(o.quarter)} call)`, escapeHtml(o.overview.business.slice(0, 900))];
  const live = o.overview.catalysts.filter(c => c.status !== 'dropped');
  if (live.length) lines.push('', '<b>Growth catalysts</b>', ...live.slice(0, 6).map(c => `  · <b>${escapeHtml(c.title)}</b>: ${escapeHtml(c.detail)}`));
  if (o.overview.risks.length) lines.push('', '<b>Risks</b>', ...o.overview.risks.slice(0, 4).map(r => `  · ${escapeHtml(r)}`));
  const warn = unverifiedLine(o.overview.unverified);
  if (warn) lines.push('', warn.trim());
  return lines.join('\n');
}

/**
 * Companies whose latest ingested call is newer than their page (or that have none), oldest
 * page first. Rebuilds up to `limit`; stops at Groq's daily cap.
 */
export async function refreshOverviews(limit = 2): Promise<{ messages: string[]; done: string[]; remaining: number; stoppedByQuota: boolean }> {
  const todo: string[] = [];
  for (const c of await listCompanies(['deep'])) {
    const latest = (await getIngestedQuarters(c.ticker)).sort((a, b) => quarterToInt(a) - quarterToInt(b)).pop();
    if (!latest) continue;
    const cur = await getOverview(c.ticker);
    if (!cur || quarterToInt(latest) > quarterToInt(cur.quarter)) todo.push(c.ticker);
  }
  const messages: string[] = [];
  const done: string[] = [];
  const watched = await watchedTickers();
  for (const t of todo.slice(0, limit)) {
    try {
      const o = await buildOverview(t);
      done.push(`${t} ${o.quarter}`);
      if (watched.has(t)) messages.push(formatOverviewUpdate(o));
    } catch (err) {
      if (err instanceof DailyLimitError) return { messages, done, remaining: todo.length - done.length, stoppedByQuota: true };
      console.error(`[overview] ${t}:`, String(err).slice(0, 200));
    }
  }
  return { messages, done, remaining: todo.length - done.length, stoppedByQuota: false };
}
