// 2026-12-20: finding an annual report among the stored NSE announcements, and the two notes the
// forensic checks read (related-party disclosures, contingent liabilities) inside its 200–400
// pages, by plain text search. Only those pages go to the model (annual-report.service.ts).
// Everything here is pure, for tests.

// ── Detection ─────────────────────────────────────────────────────────────────

// NSE subjects: "Annual Report", "Reg. 34 (1) Annual Report.", "Annual Report for the financial
// year 2025-26", "Notice of AGM and Annual Report". Not: the newspaper ad about dispatching it, the
// BRSR, the annual secretarial compliance report, e-voting and record-date notices.
const ANNUAL_REPORT = /\bannual report\b|\breg(?:ulation)?\.?\s*34\s*\(\s*1\s*\)/i;
const NOT_ANNUAL_REPORT = /business responsibility|\bbrsr\b|secretarial compliance|newspaper|advertisement|publication|book closure|record date|e-?voting|annual return|postal ballot/i;

export function isAnnualReportFiling(title: string, category = ''): boolean {
  const s = `${category} ${title}`;
  return ANNUAL_REPORT.test(s) && !NOT_ANNUAL_REPORT.test(s);
}

/** Indian fiscal year a report filed on `filingDate` most likely covers: April–March, by its end year. */
export function defaultFiscalYear(filingDate: string): number {
  const [y, m] = filingDate.split('-').map(Number);
  return m >= 4 ? y : y - 1;
}

/**
 * The fiscal year (end year, 2026 for FY 2025-26) a filing's subject names: "2025-26", "2025-2026",
 * "FY26", "FY 2026", "year ended March 31, 2026". Falls back to the filing date; a year the date
 * makes impossible (a report on a year that hasn't ended, or older than the year before) is ignored.
 */
export function fiscalYearOfReport(text: string, filingDate: string): number {
  const fallback = defaultFiscalYear(filingDate);
  const ok = (fy: number) => fy <= fallback && fy >= fallback - 1;
  for (const m of text.matchAll(/\b(20\d{2})\s*[-–/]\s*(20)?(\d{2})\b/g)) {
    const start = Number(m[1]), end = Number(`20${m[3]}`);
    if (end === start + 1 && ok(end)) return end;
  }
  const fy = text.match(/\bFY\s*'?(20)?(\d{2})\b/i);
  if (fy && ok(Number(`20${fy[2]}`))) return Number(`20${fy[2]}`);
  const ended = text.match(/year ended\D{0,20}(20\d{2})/i);
  if (ended && ok(Number(ended[1]))) return Number(ended[1]);
  return fallback;
}

export interface FilingRef { ticker: string; filingDate: string; title: string; category: string; pdfUrl: string }
export interface AnnualReportCandidate {
  ticker:     string;
  fiscalYear: number;
  filings:    Array<{ pdfUrl: string; filedDate: string }>;   // best first: the "Annual Report" subject, then newest
}

/** Annual-report filings grouped by company and fiscal year. */
export function findAnnualReports(filings: FilingRef[]): AnnualReportCandidate[] {
  const groups = new Map<string, AnnualReportCandidate & { rank: Map<string, number> }>();
  for (const f of filings) {
    if (!f.pdfUrl || !isAnnualReportFiling(f.title, f.category)) continue;
    const fiscalYear = fiscalYearOfReport(f.title, f.filingDate);
    const key = `${f.ticker}|${fiscalYear}`;
    const g = groups.get(key) ?? { ticker: f.ticker, fiscalYear, filings: [] as AnnualReportCandidate['filings'], rank: new Map<string, number>() };
    if (g.filings.some(x => x.pdfUrl === f.pdfUrl)) continue;
    g.filings.push({ pdfUrl: f.pdfUrl, filedDate: f.filingDate });
    g.rank.set(f.pdfUrl, ANNUAL_REPORT.test(f.category) ? 0 : 1);
    groups.set(key, g);
  }
  return [...groups.values()].map(({ rank, ...g }) => ({
    ...g, filings: g.filings.sort((a, b) => rank.get(a.pdfUrl)! - rank.get(b.pdfUrl)! || b.filedDate.localeCompare(a.filedDate)),
  }));
}

/**
 * Annual reports reach NSE from May (early filers) to October (AGMs are due by 30 September). In
 * season the job looks back 180 days of announcements; outside it only the last 30, for late filers.
 */
export function inAnnualReportSeason(isoDate: string): boolean {
  const m = Number(isoDate.slice(5, 7));
  return m >= 5 && m <= 10;
}

// ── Units ─────────────────────────────────────────────────────────────────────

export type ReportUnit = 'crore' | 'lakh' | 'million' | 'billion' | 'thousand';
export const UNIT_RUPEES: Record<ReportUnit, number> = { crore: 1e7, lakh: 1e5, million: 1e6, billion: 1e9, thousand: 1e3 };

const UNIT_WORD: Array<[ReportUnit, string]> = [
  ['crore', String.raw`crores?|cr\.?(?![a-z])`],
  ['lakh', String.raw`lakhs?|lacs?(?![a-z])`],
  ['million', String.raw`millions?|mn(?![a-z])`],
  ['billion', String.raw`billions?|bn(?![a-z])`],
  ['thousand', String.raw`thousands?|['’]000`],
];
// pdf-parse often turns the rupee sign into a backtick (the old Rupee font), so "(` in crore)"
const CURRENCY = String.raw`(?:₹|\`|rs\.?|inr|rupees)`;

/**
 * The unit a note's figures are in, from its headers: "(₹ in crore)", "₹ Crore", "Rs. in Lakhs",
 * "INR million", "All amounts in ₹ crores unless otherwise stated", "(Amount in lakhs)". The most
 * frequent one wins; null when none is stated.
 */
export function detectUnit(text: string): ReportUnit | null {
  const counts = new Map<ReportUnit, number>();
  for (const [unit, word] of UNIT_WORD) {
    const patterns = [
      new RegExp(String.raw`${CURRENCY}\s*\(?\s*(?:in\s+)?(?:${word})`, 'gi'),
      new RegExp(String.raw`(?:amounts?|figures?)\s+(?:are\s+)?in\s+(?:indian\s+)?(?:${CURRENCY}\s*)?(?:${word})`, 'gi'),
    ];
    const n = patterns.reduce((a, re) => a + (text.match(re)?.length ?? 0), 0);
    if (n) counts.set(unit, n);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

// ── Locating the notes ───────────────────────────────────────────────────────

export type NoteKind = 'rpt' | 'contingent';
export type Basis = 'Consolidated' | 'Standalone';

const NOTE_RULES: Record<NoteKind, { head: RegExp[]; body: RegExp[]; maxPages: number }> = {
  rpt: {
    head: [/related party disclosures?/i, /\bind\s*as\s*24\b/i, /transactions? with related part(?:y|ies)/i, /related party transactions?/i],
    body: [/key (?:managerial|management) personnel|\bkmp\b/i, /subsidiar/i, /associate/i, /joint venture/i, /sale of (?:goods|products|services)|sales? to/i,
      /purchase of|purchases? from/i, /loans? (?:given|taken|granted|repaid|received)|inter.?corporate deposits?|advances? given/i, /remuneration/i,
      /guarantees?/i, /investments? (?:in|made)/i, /outstanding balances?|balances? outstanding|closing balance/i],
    maxPages: 6,
  },
  contingent: {
    head: [/contingent liabilit(?:y|ies)/i, /claims? against the (?:company|group|holding company) not acknowledged as debts?/i],
    body: [/income.?tax/i, /goods and services tax|\bgst\b/i, /excise|customs|service tax|sales tax|\bvat\b/i, /demands?\b/i, /guarantees?/i,
      /disputed|under appeal|pending (?:before|with)/i, /commitments?/i],
    maxPages: 2,
  },
};
// Mentions outside the financial statements: the board's report (Form AOC-2), the governance
// report, the RPT policy, the contents page
const ELSEWHERE = /form (?:no\.?\s*)?aoc.?2|board'?s report|directors'? report|report on corporate governance|corporate governance report|policy on (?:materiality of )?related party|\bcontents\b/i;
const NUMBERS = /\d[\d,]*\.\d{2}\b/g;

function heads(kind: NoteKind, text: string): number {
  return NOTE_RULES[kind].head.filter(re => re.test(text)).length;
}

/** How much a page looks like the note itself: headings, the words of its table, and figures. */
export function scorePage(kind: NoteKind, text: string): number {
  const h = heads(kind, text);
  if (!h) return 0;
  const body = NOTE_RULES[kind].body.filter(re => re.test(text)).length;
  const figures = (text.match(NUMBERS)?.length ?? 0) >= 12 ? 2 : 0;
  return 3 * h + body + figures - (ELSEWHERE.test(text) ? 4 : 0);
}

const CONSOLIDATED_STATEMENT = /consolidated balance sheet\s*(?:as\s+(?:at|on))/i;
const CONSOLIDATED_NOTES = /notes?\s+(?:forming part of|to)\s+(?:the\s+)?consolidated financial statements/i;
const STANDALONE_NOTES = /notes?\s+(?:forming part of|to)\s+(?:the\s+)?standalone financial statements/i;

/**
 * Which statements each page belongs to. A page header saying so wins; otherwise everything from
 * the consolidated balance sheet on is consolidated (Indian reports put standalone first). The
 * first 5% of pages (contents) never start the consolidated part.
 */
export function pageBases(pages: string[]): Basis[] {
  const skip = Math.ceil(pages.length * 0.05);
  const start = pages.findIndex((p, i) => i >= skip && CONSOLIDATED_STATEMENT.test(p));
  return pages.map((p, i) => {
    if (CONSOLIDATED_NOTES.test(p)) return 'Consolidated';
    if (STANDALONE_NOTES.test(p)) return 'Standalone';
    return start >= 0 && i >= start ? 'Consolidated' : 'Standalone';
  });
}

export interface NoteWindow {
  kind:   NoteKind;
  basis:  Basis;
  pages:  number[];   // 1-based PDF page numbers
  text:   string;     // what the model reads, with page markers
  source: string;     // the same pages without markers, for checking figures
}

const MIN_SCORE = 5;

/**
 * The note's pages, at most `maxChars`: the best-scoring page of the consolidated statements if
 * there is one, else of the standalone ones; the pages before it that carry the note's heading
 * (where it starts); and the pages after it while the note's table continues.
 */
export function findNoteWindow(kind: NoteKind, pages: string[], maxChars: number, bases = pageBases(pages)): NoteWindow | null {
  const scores = pages.map(p => scorePage(kind, p));
  const best = (basis: Basis) => scores.reduce((b, s, i) => (bases[i] === basis && s >= MIN_SCORE && (b < 0 || s > scores[b]) ? i : b), -1);
  let at = best('Consolidated');
  if (at < 0) at = best('Standalone');
  if (at < 0) return null;
  const basis = bases[at];
  let first = at;
  while (first > 0 && at - first < NOTE_RULES[kind].maxPages - 1 && bases[first - 1] === basis
    && heads(kind, pages[first - 1]) && !ELSEWHERE.test(pages[first - 1])) first--;
  const picked: number[] = [];
  let chars = 0;
  for (let i = first; i < pages.length && picked.length < NOTE_RULES[kind].maxPages && chars < maxChars; i++) {
    const continues = i <= at || (bases[i] === basis && NOTE_RULES[kind].body.filter(re => re.test(pages[i])).length >= 2);
    if (!continues) break;
    picked.push(i);
    chars += pages[i].length;
  }
  let left = maxChars;
  const parts = picked.map(i => {
    const t = pages[i].slice(0, Math.max(0, left));
    left -= t.length;
    return { i, t };
  }).filter(p => p.t);
  return {
    kind, basis, pages: parts.map(p => p.i + 1),
    text: parts.map(p => `--- PDF page ${p.i + 1} ---\n${p.t}`).join('\n'),
    source: parts.map(p => p.t).join('\n'),
  };
}

// ── Normalising what the model returns ───────────────────────────────────────

export type RptType = 'sales' | 'purchases' | 'loans_given' | 'loans_taken' | 'guarantees_given' | 'investments' | 'remuneration' | 'other';
export type Relationship = 'subsidiary' | 'wholly_owned_subsidiary' | 'associate' | 'joint_venture' | 'kmp' | 'promoter_entity' | 'other';
export type ContingentKind = 'tax' | 'guarantee' | 'other';

const RPT_TYPES: RptType[] = ['sales', 'purchases', 'loans_given', 'loans_taken', 'guarantees_given', 'investments', 'remuneration', 'other'];
const RELATIONSHIPS: Relationship[] = ['subsidiary', 'wholly_owned_subsidiary', 'associate', 'joint_venture', 'kmp', 'promoter_entity', 'other'];

const slug = (s: string) => s.trim().toLowerCase().replace(/[\s-]+/g, '_');

export function normaliseRptType(s: string): RptType {
  const t = slug(s);
  if ((RPT_TYPES as string[]).includes(t)) return t as RptType;
  if (/sale|revenue|income/.test(t)) return 'sales';
  if (/purchase|expense|services_received/.test(t)) return 'purchases';
  if (/guarantee/.test(t)) return 'guarantees_given';
  if (/loan|advance|deposit/.test(t)) return /taken|received|borrow/.test(t) ? 'loans_taken' : 'loans_given';
  if (/invest/.test(t)) return 'investments';
  if (/remuneration|salary|sitting_fee|compensation/.test(t)) return 'remuneration';
  return 'other';
}

export function normaliseRelationship(s: string): Relationship {
  const t = slug(s);
  if ((RELATIONSHIPS as string[]).includes(t)) return t as Relationship;
  if (/fellow/.test(t)) return 'promoter_entity';   // a fellow subsidiary isn't eliminated on consolidation
  if (/wholly|wos/.test(t)) return 'wholly_owned_subsidiary';
  if (/subsidiar/.test(t)) return 'subsidiary';
  if (/associate/.test(t)) return 'associate';
  if (/joint|jv/.test(t)) return 'joint_venture';
  if (/kmp|key_man|director|relative/.test(t)) return 'kmp';
  if (/promoter|holding|controlled|significant_influence|group/.test(t)) return 'promoter_entity';
  return 'other';
}

export function normaliseContingentKind(s: string): ContingentKind {
  const t = slug(s);
  if (/tax|gst|excise|customs|duty|vat/.test(t)) return 'tax';
  if (/guarantee/.test(t)) return 'guarantee';
  return 'other';
}

/** Is the quote in the text, ignoring case and whitespace? */
export function quoteInText(quote: string, text: string): boolean {
  const n = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
  return !!quote.trim() && n(text).includes(n(quote));
}
