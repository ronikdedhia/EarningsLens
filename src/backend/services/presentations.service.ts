import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import { db } from './turso.service';
import { escapeHtml } from './telegram.service';
import { fetchPdfPages } from '../utils/pdf';
import { chatModel, withLlmSlot, DailyLimitError } from './llm';
import { istDate, addDays } from './nse.service';
import { PresentationFactsSchema } from '../schemas';
import {
  isPresentationFiling, inferQuarter, presentationContext, verifyPresentationFacts,
  type PresentationFact, type RawPresentationFacts,
} from '../utils/presentations';

// 2026-12-20: facts from the investor / earnings presentations of deep-coverage companies:
// guidance (metric, target, timeframe), segment figures and operating KPIs, each with its quote
// and page. One main-model call per deck, PRESENTATIONS_PER_RUN (2) decks a run; every figure is
// checked against the deck (utils/number-check.ts) and unverified ones are flagged.
//
// Kept apart from the promises tracker (guidance_promises) on purpose: promises are per call
// quarter and speaker, resolved by searching the next call's transcript, and the analysis catch-up
// treats any promise row for a quarter as "promises extracted". Deck guidance mostly repeats what
// was said on the same day's call, so feeding it in would duplicate promises in other words and
// could stop the catch-up from reading a quarter's transcript. The Company page and the
// results-day brief show it next to the promises instead.

export interface PresentationFilingInput { id: number; ticker: string; title: string; filedAt: string }

export interface PresentationDeps {
  fetchPages?: (url: string) => Promise<string[]>;
  extract?:    (context: string, f: PresentationFilingInput) => Promise<RawPresentationFacts>;
}

async function extractWithModel(context: string, f: PresentationFilingInput): Promise<RawPresentationFacts> {
  const model = chatModel('main', { temperature: 0, maxTokens: 2500 }).withStructuredOutput(PresentationFactsSchema);
  return withLlmSlot(() => model.invoke([
    new SystemMessage(`You read the investor presentation of ${f.ticker}, an Indian listed company, filed with the stock exchange ("${f.title}").
Extract ONLY what the slides state. Do not compute, convert or add numbers. Pages are marked [Page n].
- guidance: explicit forward-looking targets management gives (revenue growth, margin, capex, volumes, capacity, debt, launches). metric, target as written, timeframe (e.g. FY27, "next 2-3 years"), the sentence copied exactly as quote, and its page
- segments: figures per business segment or geography for the latest period shown (revenue, EBIT, share, growth). name like "Pharma – Revenue", value as written, unit, period, the line copied exactly as quote, page
- kpis: operating numbers other than the P&L (volumes, capacity, utilisation, order book, customers, stores, AUM, realisations, market share). Same fields as segments
Copy quotes exactly from the text. Return empty lists when the deck has none.`),
    new HumanMessage(context),
  ]));
}

/**
 * Reads one deck: pages, model, checks. A failed PDF download throws (the filing stays unread and
 * is retried next run); so does Groq's daily cap (DailyLimitError). Any other model failure
 * returns `error` and the deck counts as read: retrying a response that failed validation would
 * spend tokens every day.
 */
export async function readPresentation(f: PresentationFilingInput & { pdfUrl: string }, deps: PresentationDeps = {}):
    Promise<{ quarter: string | null; facts: PresentationFact[]; modelCalled: boolean; error?: string }> {
  const pages = await (deps.fetchPages ?? fetchPdfPages)(f.pdfUrl);
  const quarter = inferQuarter(f.title, pages.slice(0, 3).join('\n'));
  const context = presentationContext(pages);
  if (context.length < 200) return { quarter, facts: [], modelCalled: false };   // a scanned deck: no text to read
  try {
    const raw = await (deps.extract ?? extractWithModel)(context, f);
    return { quarter, facts: verifyPresentationFacts(raw, pages), modelCalled: true };
  } catch (err) {
    if (err instanceof DailyLimitError) throw err;
    return { quarter, facts: [], modelCalled: true, error: String((err as Error).message ?? err).slice(0, 100) };
  }
}

async function saveFacts(f: PresentationFilingInput, quarter: string | null, facts: PresentationFact[]): Promise<void> {
  await db().batch([
    { sql: 'DELETE FROM presentation_facts WHERE filing_id = ?', args: [f.id] },
    ...facts.map(x => ({
      sql: `INSERT INTO presentation_facts (ticker, filing_id, quarter, kind, name, value, unit, period, quote, page, verified, unverified, filed_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [f.ticker, f.id, quarter ?? '', x.kind, x.name, x.value, x.unit, x.period, x.quote, x.page, x.verified ? 1 : 0,
        JSON.stringify(x.unverified), f.filedAt],
    })),
    { sql: `UPDATE daily_filings SET extracted_at = datetime('now') WHERE id = ?`, args: [f.id] },
  ], 'write');
}

/**
 * Decks of deep-coverage companies filed in the last `sinceDays` and not read yet, newest first;
 * reads up to `limit` (PRESENTATIONS_PER_RUN). Stops at Groq's daily cap. `remaining` = decks still unread.
 */
export async function syncPresentations(limit = 2, opts: { sinceDays?: number } = {},
                                        deps: PresentationDeps = {}):
    Promise<{ done: string[]; remaining: number; failures: string[]; stoppedByQuota: boolean }> {
  const { rows } = await db().execute({
    sql: `SELECT f.id, f.ticker, f.title, f.category, f.filing_cat, f.pdf_url, f.filing_date, f.filed_at
          FROM daily_filings f JOIN companies c ON c.ticker = f.ticker
          WHERE c.tier = 'deep' AND f.extracted_at IS NULL AND f.filing_date >= ?
            AND (f.title LIKE '%presentation%' OR f.category LIKE '%presentation%')
          ORDER BY f.filing_date DESC, f.id DESC LIMIT 100`,
    args: [addDays(istDate(new Date()), -(opts.sinceDays ?? 30))],
  });
  const todo = rows.filter(r => isPresentationFiling(String(r.title ?? ''), String(r.category ?? ''), String(r.filing_cat ?? '')));
  const done: string[] = [];
  const failures: string[] = [];
  let modelCalls = 0, marked = 0;   // decks marked read
  for (const r of todo) {
    if (modelCalls >= limit) break;   // the cap counts model calls; a deck whose PDF fails doesn't use one
    const f = { id: Number(r.id), ticker: String(r.ticker), title: String(r.title ?? ''), pdfUrl: String(r.pdf_url ?? ''),
      filedAt: String(r.filed_at || r.filing_date) };
    try {
      const res = await readPresentation(f, deps);
      if (res.modelCalled) modelCalls++;
      await saveFacts(f, res.quarter, res.facts);
      marked++;
      if (res.error) failures.push(`${f.ticker}: ${res.error}`);
      else done.push(`${f.ticker} ${res.quarter ?? f.filedAt.slice(0, 10)} (${res.facts.length} facts, ${res.facts.filter(x => !x.verified).length} unverified)`);
    } catch (err) {
      if (err instanceof DailyLimitError) return { done, remaining: todo.length - marked, failures, stoppedByQuota: true };
      failures.push(`${f.ticker}: ${String((err as Error).message ?? err).slice(0, 100)}`);
    }
  }
  return { done, remaining: todo.length - marked, failures, stoppedByQuota: false };
}

// ── Read ──────────────────────────────────────────────────────────────────────
export interface LatestPresentation {
  filingId: number;
  title:    string;
  pdfUrl:   string;
  filedAt:  string;
  quarter:  string | null;
  facts:    PresentationFact[];
}

/** The newest deck with stored facts, or null. */
export async function getLatestPresentation(ticker: string): Promise<LatestPresentation | null> {
  const { rows } = await db().execute({
    sql: `SELECT pf.*, f.title, f.pdf_url FROM presentation_facts pf JOIN daily_filings f ON f.id = pf.filing_id
          WHERE pf.filing_id = (SELECT filing_id FROM presentation_facts WHERE ticker = ? ORDER BY filed_at DESC, filing_id DESC LIMIT 1)
          ORDER BY pf.id`,
    args: [ticker],
  });
  const r0 = rows[0];
  if (!r0) return null;
  return {
    filingId: Number(r0.filing_id), title: String(r0.title ?? ''), pdfUrl: String(r0.pdf_url ?? ''), filedAt: String(r0.filed_at ?? ''),
    quarter: r0.quarter ? String(r0.quarter) : null,
    facts: rows.map(r => ({
      kind: String(r.kind) as PresentationFact['kind'], name: String(r.name), value: String(r.value ?? ''), unit: String(r.unit ?? ''),
      period: String(r.period ?? ''), quote: String(r.quote ?? ''), page: r.page == null ? null : Number(r.page),
      verified: Number(r.verified) === 1, unverified: JSON.parse(String(r.unverified ?? '[]')),
    })),
  };
}

/** Results-day brief section: the deck's guidance (HTML-escaped lines), if it's recent enough. */
export function presentationBriefLines(p: LatestPresentation | null, today: string, maxAgeDays = 120): string[] {
  if (!p || p.filedAt.slice(0, 10) < addDays(today, -maxAgeDays)) return [];
  return p.facts.filter(f => f.kind === 'guidance').slice(0, 5).map(f =>
    `· <b>${escapeHtml(f.name)}</b>: ${escapeHtml(f.value)}${f.period ? ` (${escapeHtml(f.period)})` : ''}` +
    `${f.page ? ` p.${f.page}` : ''}${f.verified ? '' : ' ⚠ not verified'}`);
}
