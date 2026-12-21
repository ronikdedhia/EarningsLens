import { SystemMessage, HumanMessage } from '@langchain/core/messages';
import { db, listCompanies, watchedTickers } from './turso.service';
import { chatModel, withLlmSlot, DailyLimitError } from './llm';
import { istDate, addDays } from './nse.service';
import { FINANCIAL_SECTOR } from './fundamentals.service';
import { fetchPdfPages } from '../utils/pdf';
import { numberAppearsIn } from '../utils/number-check';
import { RelatedPartyNoteSchema, ContingentNoteSchema } from '../schemas';
import {
  findAnnualReports, inAnnualReportSeason, pageBases, findNoteWindow, detectUnit, UNIT_RUPEES,
  normaliseRptType, normaliseRelationship, normaliseContingentKind, quoteInText,
  type AnnualReportCandidate, type NoteKind, type NoteWindow, type ReportUnit, type Basis,
  type RptType, type Relationship, type ContingentKind,
} from '../utils/annual-report';

// 2026-12-20: related-party transactions and contingent liabilities from the annual report, for
// the forensic checks (forensic.service.ts). No machine-readable filing carries them, so the job
// finds the annual report among the stored NSE announcements (deep and covered companies, not
// lenders or insurers), downloads the PDF, finds the two notes by text search (consolidated
// statements first), and sends only those pages to the main model, at most ANNUAL_REPORT_MAX_CHARS
// per report and ANNUAL_REPORTS_PER_RUN (1) reports a run. Every figure must be printed in the pages
// it came from (utils/number-check.ts); the rest are kept with verified = false and never used.
// NSE also has an annual-reports listing endpoint, but nse.service.ts has no tested helper for it
// and it couldn't be checked from here, so only announcements are used.

export interface RptItem {
  type:           RptType;
  relationship:   Relationship;
  counterparty:   string;
  amount:         number;    // full rupees
  closingBalance: boolean;   // year-end balance (true) or a transaction during the year (false)
  quote:          string;
  verified:       boolean;   // the figure is printed in the note's pages
  quoteFound:     boolean;   // the quote is in the note's pages word for word
}
export interface ContingentItem {
  kind:        ContingentKind;
  description: string;
  amount:      number;       // full rupees
  quote:       string;
  verified:    boolean;
  quoteFound:  boolean;
}
interface NoteBase { basis: Basis; unit: ReportUnit; pages: number[] }
export interface RptNote extends NoteBase { items: RptItem[] }
export interface ContingentNote extends NoteBase {
  total:          number | null;   // full rupees, verified total or the sum of verified items
  totalQuote:     string;
  totalFromItems: boolean;         // no verified total printed: the sum of the verified components
  items:          ContingentItem[];
}
export type ReportStatus = 'done' | 'no_notes' | 'failed';
export interface AnnualReportFacts {
  ticker:      string;
  fiscalYear:  number;      // end year: 2026 for FY 2025-26
  pdfUrl:      string;
  filedDate:   string;
  status:      ReportStatus;
  note:        string;      // why a note is missing, or the error
  rpt:         RptNote | null;
  contingent:  ContingentNote | null;
  charsSent:   number;
  extractedAt?: string;
}

/** Reads one note's pages; returns the model's raw answer (validated with zod by the caller). */
export type NotesExtractor = (kind: NoteKind, text: string, unit: ReportUnit) => Promise<unknown>;
export type PageFetcher = (pdfUrl: string) => Promise<string[]>;

const MIN_PAGES = 40;   // shorter: a cover letter or weblink intimation, not the report
const MAX_ITEMS = 80;

export const annualReportsPerRun = () => {
  const n = parseInt(process.env.ANNUAL_REPORTS_PER_RUN ?? '', 10);
  return Number.isFinite(n) && n >= 0 ? n : 1;
};
export const annualReportMaxChars = () => Math.max(4000, Number(process.env.ANNUAL_REPORT_MAX_CHARS) || 16000);

const PROMPTS: Record<NoteKind, string> = {
  rpt: `You read pages of the related party disclosures note (Ind AS 24) of an Indian company's annual report.
Copy figures exactly as printed, for the CURRENT financial year column only (not the previous year). Do not convert units, add up, or compute anything.
items: one per row of the transactions and balances tables, at most ${MAX_ITEMS}. If the table has more rows, use the note's own printed totals per transaction type and relationship instead of individual parties. Never add a grand-total row next to the rows it totals.
- type: sales (sale of goods or services, income from related parties), purchases (purchase of goods or services, expenses), loans_given (loans, advances, inter-corporate deposits given), loans_taken, guarantees_given, investments, remuneration (key managerial personnel pay, commission, sitting fees), or other
- relationship: wholly_owned_subsidiary, subsidiary, associate, joint_venture, kmp (key managerial personnel, directors and their relatives), promoter_entity (promoters, holding company, fellow subsidiaries, entities controlled by promoters or KMP), or other
- counterparty: the party or group as written
- amount: the positive number as printed
- closingBalance: true for a year-end outstanding balance, false for a transaction during the year
- quote: the row as printed, under 160 characters, including the figure
found: false with no items if the text has no related-party figures.`,
  contingent: `You read pages of the contingent liabilities and commitments note of an Indian company's annual report.
Copy figures exactly as printed, for the CURRENT financial year column only (not the previous year). Do not convert units or compute anything.
- total: total contingent liabilities as printed, excluding capital and other commitments; null if no total is printed
- totalQuote: the line with the total as printed, or "" if none
- items: the main components, at most 15: kind tax (income tax, GST, excise, customs, service tax, sales tax or VAT demands and disputes), guarantee (guarantees given, corporate or bank guarantees, letters of credit), or other (claims not acknowledged as debts, legal cases, other). description in a few words, amount as printed, quote: the line as printed, under 160 characters, including the figure. Leave out commitments.
found: false with no items if the text has no contingent liability figures.`,
};

/** The main Groq model, one structured call per note (respects GROQ_CONCURRENCY and the daily cap). */
export function groqExtractor(): NotesExtractor {
  return async (kind, text, unit) => {
    const human = new HumanMessage(`Amounts in this note are stated in ₹ ${unit}.\n\n${text}`);
    const model = chatModel('main', { temperature: 0, maxTokens: kind === 'rpt' ? 4000 : 1500 });
    return kind === 'rpt'
      ? withLlmSlot(() => model.withStructuredOutput(RelatedPartyNoteSchema).invoke([new SystemMessage(PROMPTS.rpt), human]))
      : withLlmSlot(() => model.withStructuredOutput(ContingentNoteSchema).invoke([new SystemMessage(PROMPTS.contingent), human]));
  };
}

const clip = (s: string, n: number) => s.replace(/\s+/g, ' ').trim().slice(0, n);

/** The model's answer for the RPT note, validated and checked against the note's pages (pure). */
export function toRptNote(raw: unknown, w: NoteWindow, unit: ReportUnit): RptNote | null {
  const r = RelatedPartyNoteSchema.parse(raw);
  if (!r.found) return null;
  const seen = new Set<string>();
  const items: RptItem[] = [];
  for (const i of r.items) {
    const amount = Math.abs(i.amount);
    const item: RptItem = {
      type: normaliseRptType(i.type), relationship: normaliseRelationship(i.relationship), counterparty: clip(i.counterparty, 120),
      amount: amount * UNIT_RUPEES[unit], closingBalance: i.closingBalance, quote: clip(i.quote, 200),
      verified: numberAppearsIn(amount, w.source), quoteFound: quoteInText(i.quote, w.source),
    };
    const key = [item.type, item.relationship, item.counterparty.toLowerCase(), item.amount, item.closingBalance].join('|');
    if (!amount || seen.has(key)) continue;
    seen.add(key);
    items.push(item);
  }
  return { basis: w.basis, unit, pages: w.pages, items: items.slice(0, MAX_ITEMS) };
}

/** The model's answer for the contingent liabilities note, validated and checked (pure). */
export function toContingentNote(raw: unknown, w: NoteWindow, unit: ReportUnit): ContingentNote | null {
  const r = ContingentNoteSchema.parse(raw);
  if (!r.found) return null;
  const items: ContingentItem[] = r.items.filter(i => i.amount).slice(0, 15).map(i => ({
    kind: normaliseContingentKind(i.kind), description: clip(i.description, 120), amount: Math.abs(i.amount) * UNIT_RUPEES[unit],
    quote: clip(i.quote, 200), verified: numberAppearsIn(Math.abs(i.amount), w.source), quoteFound: quoteInText(i.quote, w.source),
  }));
  const totalOk = r.total != null && numberAppearsIn(Math.abs(r.total), w.source);
  const verified = items.filter(i => i.verified);
  const total = totalOk ? Math.abs(r.total!) * UNIT_RUPEES[unit] : verified.length ? verified.reduce((a, i) => a + i.amount, 0) : null;
  return { basis: w.basis, unit, pages: w.pages, total, totalQuote: totalOk ? clip(r.totalQuote, 200) : '', totalFromItems: !totalOk && total != null, items };
}

/**
 * One annual report: the first of the candidate PDFs that is a full report, the two notes, one
 * model call each. Throws DailyLimitError (try again tomorrow) and download errors (retried).
 */
export async function processAnnualReport(
  c: AnnualReportCandidate,
  deps: { fetchPages: PageFetcher; extract: NotesExtractor; maxChars: number },
): Promise<AnnualReportFacts> {
  const base = { ticker: c.ticker, fiscalYear: c.fiscalYear, rpt: null, contingent: null, charsSent: 0 };
  let pages: string[] | null = null;
  let used = c.filings[0];
  let lastError: unknown = null;
  const short: string[] = [];
  for (const f of c.filings.slice(0, 3)) {
    try {
      const p = await deps.fetchPages(f.pdfUrl);
      if (p.length >= MIN_PAGES) { pages = p; used = f; break; }
      short.push(`${p.length} pages`);
    } catch (err) {
      lastError = err;
    }
  }
  if (!pages) {
    if (lastError && !short.length) throw lastError;
    return { ...base, pdfUrl: used.pdfUrl, filedDate: used.filedDate, status: 'no_notes', note: `no full annual report among the filings (${short.join(', ')})` };
  }
  const facts: AnnualReportFacts = { ...base, pdfUrl: used.pdfUrl, filedDate: used.filedDate, status: 'no_notes', note: '' };
  const bases = pageBases(pages);
  const contingentW = findNoteWindow('contingent', pages, Math.floor(deps.maxChars * 0.4), bases);
  const rptW = findNoteWindow('rpt', pages, deps.maxChars - (contingentW?.text.length ?? 0), bases);
  const notes: string[] = [];
  for (const [kind, w] of [['rpt', rptW], ['contingent', contingentW]] as const) {
    const label = kind === 'rpt' ? 'related-party note' : 'contingent liabilities note';
    if (!w) { notes.push(`${label} not found`); continue; }
    // The unit is in the note's own header, or else in its statements' headers
    const unit = detectUnit(w.text) ?? detectUnit(pages.filter((_, i) => bases[i] === w.basis).join('\n'));
    if (!unit) { notes.push(`${label}: unit (₹ crore / lakh / million) not stated`); continue; }
    const raw = await deps.extract(kind, w.text, unit);
    facts.charsSent += w.text.length;
    if (kind === 'rpt') facts.rpt = toRptNote(raw, w, unit);
    else facts.contingent = toContingentNote(raw, w, unit);
    if (!(kind === 'rpt' ? facts.rpt : facts.contingent)) notes.push(`${label}: no figures read from PDF pages ${w.pages.join(', ')}`);
  }
  facts.status = facts.rpt || facts.contingent ? 'done' : 'no_notes';
  facts.note = notes.join('; ');
  return facts;
}

// ── Store ─────────────────────────────────────────────────────────────────────

const json = <T>(v: unknown): T | null => { try { return v == null ? null : JSON.parse(String(v)) as T; } catch { return null; } };

async function saveFacts(f: AnnualReportFacts): Promise<void> {
  await db().execute({
    sql: `INSERT INTO annual_report_facts (ticker, fiscal_year, pdf_url, filed_date, status, note, rpt, contingent, chars_sent, tries)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
          ON CONFLICT (ticker, fiscal_year) DO UPDATE SET pdf_url = excluded.pdf_url, filed_date = excluded.filed_date,
            status = excluded.status, note = excluded.note, rpt = excluded.rpt, contingent = excluded.contingent,
            chars_sent = excluded.chars_sent, tries = annual_report_facts.tries + 1, extracted_at = datetime('now')`,
    args: [f.ticker, f.fiscalYear, f.pdfUrl, f.filedDate, f.status, f.note.slice(0, 500),
      f.rpt ? JSON.stringify(f.rpt) : null, f.contingent ? JSON.stringify(f.contingent) : null, f.charsSent],
  });
}

/** Stored reports, newest fiscal year first (all companies when no ticker). */
export async function listAnnualReports(ticker?: string): Promise<AnnualReportFacts[]> {
  const { rows } = await db().execute({
    sql: `SELECT ticker, fiscal_year, pdf_url, filed_date, status, note, rpt, contingent, chars_sent, extracted_at
          FROM annual_report_facts ${ticker ? 'WHERE ticker = ?' : ''} ORDER BY ticker, fiscal_year DESC`,
    args: ticker ? [ticker] : [],
  });
  return rows.map(r => ({
    ticker: String(r.ticker), fiscalYear: Number(r.fiscal_year), pdfUrl: String(r.pdf_url), filedDate: String(r.filed_date ?? ''),
    status: String(r.status) as ReportStatus, note: String(r.note ?? ''), rpt: json<RptNote>(r.rpt), contingent: json<ContingentNote>(r.contingent),
    charsSent: Number(r.chars_sent ?? 0), extractedAt: String(r.extracted_at ?? ''),
  }));
}

const MAX_TRIES = 3;

/**
 * Daily job step. Detection is one query on the stored announcements; a PDF is downloaded only
 * for a report not yet read (or failed fewer than 3 times), watched companies first, newest first.
 */
export async function runAnnualReports(opts: {
  limit?: number; today?: string; fetchPages?: PageFetcher; extract?: NotesExtractor;
} = {}): Promise<{ done: string[]; tickers: string[]; pending: number; failures: string[]; stoppedByQuota: boolean }> {
  const limit = opts.limit ?? annualReportsPerRun();
  const today = opts.today ?? istDate(new Date());
  const companies = (await listCompanies(['deep', 'covered'])).filter(c => !FINANCIAL_SECTOR.test(c.sector));
  const tracked = new Set(companies.map(c => c.ticker));
  const since = addDays(today, inAnnualReportSeason(today) ? -180 : -30);
  const { rows } = await db().execute({
    sql: `SELECT ticker, filing_date, category, title, pdf_url FROM daily_filings
          WHERE filing_date >= ? AND (title LIKE '%annual report%' OR category LIKE '%annual report%' OR title LIKE '%34%(1)%' OR category LIKE '%34%(1)%')`,
    args: [since],
  });
  const candidates = findAnnualReports(rows.map(r => ({
    ticker: String(r.ticker), filingDate: String(r.filing_date), category: String(r.category ?? ''), title: String(r.title ?? ''), pdfUrl: String(r.pdf_url ?? ''),
  }))).filter(c => tracked.has(c.ticker));
  const { rows: stored } = await db().execute('SELECT ticker, fiscal_year, status, tries FROM annual_report_facts');
  const state = new Map(stored.map(r => [`${r.ticker}|${r.fiscal_year}`, { status: String(r.status), tries: Number(r.tries ?? 0) }]));
  const watched = await watchedTickers();
  const pending = candidates
    .filter(c => { const s = state.get(`${c.ticker}|${c.fiscalYear}`); return !s || (s.status === 'failed' && s.tries < MAX_TRIES); })
    .sort((a, b) => Number(watched.has(b.ticker)) - Number(watched.has(a.ticker)) || b.filings[0].filedDate.localeCompare(a.filings[0].filedDate));

  const deps = { fetchPages: opts.fetchPages ?? fetchPdfPages, extract: opts.extract ?? groqExtractor(), maxChars: annualReportMaxChars() };
  const done: string[] = [], tickers: string[] = [], failures: string[] = [];
  for (const c of pending.slice(0, limit)) {
    try {
      const f = await processAnnualReport(c, deps);
      await saveFacts(f);
      done.push(`${c.ticker} FY${c.fiscalYear} ${f.status}${f.charsSent ? ` (${f.charsSent} chars)` : ''}`);
      if (f.status === 'done') tickers.push(c.ticker);
    } catch (err) {
      if (err instanceof DailyLimitError) return { done, tickers, pending: pending.length - done.length, failures, stoppedByQuota: true };
      const msg = String((err as Error).message ?? err).slice(0, 200);
      failures.push(`${c.ticker} FY${c.fiscalYear}: ${msg.slice(0, 80)}`);
      await saveFacts({ ticker: c.ticker, fiscalYear: c.fiscalYear, pdfUrl: c.filings[0].pdfUrl, filedDate: c.filings[0].filedDate,
        status: 'failed', note: msg, rpt: null, contingent: null, charsSent: 0 }).catch(() => {});
    }
  }
  return { done, tickers, pending: pending.length - done.length - failures.length, failures, stoppedByQuota: false };
}
