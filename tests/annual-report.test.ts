// 2026-12-20: annual-report detection, note search, units, extraction checks and the four forensic checks.
// No network, no model: the PDF pages and the model's answers are injected.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isAnnualReportFiling, fiscalYearOfReport, findAnnualReports, inAnnualReportSeason, detectUnit,
  pageBases, findNoteWindow, scorePage, normaliseRptType, normaliseRelationship, normaliseContingentKind,
} from '../src/backend/utils/annual-report';
import { numberAppearsIn } from '../src/backend/utils/number-check';
import { processAnnualReport, toContingentNote, type AnnualReportFacts, type NotesExtractor, type RptItem } from '../src/backend/services/annual-report.service';
import { forensicChecks, FORENSIC_CHECKS, type ForensicInput } from '../src/backend/services/forensic.service';
import { quarterFromPeriodEnd } from '../src/backend/services/financials.service';
import type { FinancialRow, Statements } from '../src/backend/services/market-store.service';

const CR = 1e7;

// ── Detection ─────────────────────────────────────────────────────────────────

test('annual report filings are told apart from the notices around them', () => {
  assert.ok(isAnnualReportFiling('Annual Report: Annual Report for the financial year 2025-26', 'Annual Report'));
  assert.ok(isAnnualReportFiling('Reg. 34 (1) Annual Report.', 'Reg. 34 (1) Annual Report.'));
  assert.ok(isAnnualReportFiling('Updates: Submission of Annual Report under Regulation 34(1) for FY 2025-26', 'Updates'));
  assert.ok(isAnnualReportFiling('Notice of 40th AGM and Annual Report', 'Updates'));
  assert.ok(!isAnnualReportFiling('Copy of Newspaper Publication: dispatch of Annual Report', 'Copy of Newspaper Publication'));
  assert.ok(!isAnnualReportFiling('Business Responsibility and Sustainability Report forming part of the Annual Report', 'Updates'));
  assert.ok(!isAnnualReportFiling('Annual Secretarial Compliance Report', 'Annual Secretarial Compliance'));
  assert.ok(!isAnnualReportFiling('Outcome of Board Meeting', 'Outcome of Board Meeting'));
});

test('fiscal year from the subject, else from the filing date', () => {
  assert.equal(fiscalYearOfReport('Annual Report for the financial year 2025-26', '2026-08-01'), 2026);
  assert.equal(fiscalYearOfReport('Annual Report 2025-2026', '2026-08-01'), 2026);
  assert.equal(fiscalYearOfReport('Annual Report FY26', '2026-07-10'), 2026);
  assert.equal(fiscalYearOfReport('for the year ended March 31, 2026', '2026-07-10'), 2026);
  assert.equal(fiscalYearOfReport('Annual Report', '2026-08-01'), 2026);
  assert.equal(fiscalYearOfReport('Annual Report', '2027-01-15'), 2026);        // a late filer
  assert.equal(fiscalYearOfReport('Annual Report 2026-27', '2026-08-01'), 2026); // a year that hasn't ended
  assert.equal(fiscalYearOfReport('Filed on 2026-05-30, Annual Report', '2026-08-01'), 2026);
});

test('reports grouped per company and year, the "Annual Report" subject first', () => {
  const c = findAnnualReports([
    { ticker: 'A', filingDate: '2026-08-20', title: 'Updates: Annual Report 2025-26 dispatch', category: 'Updates', pdfUrl: 'a2.pdf' },
    { ticker: 'A', filingDate: '2026-08-10', title: 'Annual Report', category: 'Annual Report', pdfUrl: 'a1.pdf' },
    { ticker: 'A', filingDate: '2026-08-10', title: 'Annual Report', category: 'Annual Report', pdfUrl: 'a1.pdf' },
    { ticker: 'B', filingDate: '2026-07-01', title: 'Reg. 34 (1) Annual Report.', category: 'Reg. 34 (1) Annual Report.', pdfUrl: 'b.pdf' },
    { ticker: 'B', filingDate: '2026-07-02', title: 'Newspaper publication of annual report', category: 'Updates', pdfUrl: 'b2.pdf' },
    { ticker: 'C', filingDate: '2026-07-02', title: 'Annual Report', category: 'Annual Report', pdfUrl: '' },
  ]);
  assert.deepEqual(c.map(x => [x.ticker, x.fiscalYear, x.filings.map(f => f.pdfUrl)]), [['A', 2026, ['a1.pdf', 'a2.pdf']], ['B', 2026, ['b.pdf']]]);
  assert.ok(inAnnualReportSeason('2026-05-01') && inAnnualReportSeason('2026-10-31'));
  assert.ok(!inAnnualReportSeason('2026-11-01') && !inAnnualReportSeason('2026-04-30'));
});

// ── Units ─────────────────────────────────────────────────────────────────────

test('unit from the note headers', () => {
  assert.equal(detectUnit('Note 42 (₹ in crore)'), 'crore');
  assert.equal(detectUnit('All amounts in ₹ Crores, unless otherwise stated'), 'crore');
  assert.equal(detectUnit('(` in Crore)'), 'crore');                 // the rupee font, as pdf-parse reads it
  assert.equal(detectUnit('(Rs. in Lakhs)'), 'lakh');
  assert.equal(detectUnit('(Amount in lakhs)'), 'lakh');
  assert.equal(detectUnit('INR Million'), 'million');
  assert.equal(detectUnit("(₹ '000)"), 'thousand');
  assert.equal(detectUnit('(₹ in lakh) … (₹ in lakh) … a ₹ 500 crore order'), 'lakh');
  assert.equal(detectUnit('Sales to subsidiaries 1,234.56'), null);
});

test('a figure must be printed in the text, small ones too', () => {
  assert.ok(numberAppearsIn(1234.56, 'Sale of goods 1,234.56 980.10'));
  assert.ok(numberAppearsIn(5.32, 'Remuneration 5.32'));
  assert.ok(numberAppearsIn(1234.56, 'Loans (1,234.56)'));
  assert.ok(numberAppearsIn(12345678, 'Total 1,23,45,678'));
  assert.ok(!numberAppearsIn(5.42, 'Remuneration 5.32'));
  assert.ok(!numberAppearsIn(1240, 'Sale of goods 1,234.56'));
  assert.ok(!numberAppearsIn(0, '0.00'));
});

// ── Finding the notes ─────────────────────────────────────────────────────────

const filler = (n: number) => `Page ${n}. Management discussion and other text without the notes.`;
const RPT_STANDALONE = `Note 38 Related Party Disclosures (Ind AS 24)\n(₹ in crore)\nSale of goods to subsidiaries 410.50 380.20\nPurchase of services from associate 22.10\nRemuneration to key managerial personnel 6.75 5.90\nLoans given to joint venture 30.00\nOutstanding balances 12.00 11.00 10.00 9.00 8.00 7.00 6.00 5.00 4.00 3.00 2.00 1.00`;
const RPT_CONSOLIDATED = `Notes to the Consolidated Financial Statements\nNote 40 Related Party Disclosures\nTransactions with related parties (₹ in crore)\nSale of goods to associate 120.40 98.30\nPurchase of goods from joint venture 80.25\nSale to wholly owned subsidiary 55.00\nRemuneration to key managerial personnel 6.75\nLoans given to associate 40.00 Guarantees given on behalf of joint venture 25.00\nOutstanding balances: loans to associate 60.00`;
const RPT_CONSOLIDATED_2 = `Notes to the Consolidated Financial Statements\nNote 40 Related Party Disclosures (contd.)\nPurchase of services from promoter group company 15.50\nInvestments in associate 10.00 subsidiary associate`;
const CL_CONSOLIDATED = `Notes to the Consolidated Financial Statements\nNote 35 Contingent liabilities and commitments\n(₹ in crore)\nClaims against the Group not acknowledged as debts\nIncome tax demands under appeal 210.00 150.00\nGST and excise disputes 45.50 40.00\nGuarantees given on behalf of others 30.00\nTotal 285.50 190.00\nCapital commitments 75.00`;

function report(): string[] {
  const pages = Array.from({ length: 60 }, (_, i) => filler(i + 1));
  pages[1] = 'Contents: Board\'s Report, Related Party Disclosures, Contingent liabilities, Consolidated Balance Sheet as at 31 March 2026';
  pages[7] = 'Board\'s Report. Particulars of contracts with related parties in Form AOC-2. Related party transactions were at arm\'s length with subsidiaries and associates.';
  pages[20] = 'Standalone Balance Sheet as at 31 March 2026 (₹ in crore)';
  pages[27] = 'Note 30 Contingent liabilities (₹ in crore) Claims against the company not acknowledged as debts Income tax 90.00 GST 10.00';
  pages[29] = RPT_STANDALONE;
  pages[39] = 'Consolidated Balance Sheet as at 31 March 2026 (₹ in crore)';
  pages[46] = CL_CONSOLIDATED;
  pages[49] = RPT_CONSOLIDATED;
  pages[50] = RPT_CONSOLIDATED_2;
  pages[51] = 'Notes to the Consolidated Financial Statements\nNote 41 Segment information';
  return pages;
}

test('pages belong to the standalone or the consolidated statements', () => {
  const b = pageBases(report());
  assert.equal(b[1], 'Standalone');      // contents page: never starts the consolidated part
  assert.equal(b[29], 'Standalone');
  assert.equal(b[39], 'Consolidated');
  assert.equal(b[55], 'Consolidated');
  assert.ok(pageBases(['x', 'Notes to the consolidated financial statements'])[1] === 'Consolidated');
});

test('the consolidated notes are preferred; board report mentions are not the note', () => {
  const pages = report();
  assert.ok(scorePage('rpt', pages[7]) < scorePage('rpt', pages[49]));
  const rpt = findNoteWindow('rpt', pages, 10_000)!;
  assert.equal(rpt.basis, 'Consolidated');
  assert.deepEqual(rpt.pages, [50, 51]);                 // 1-based; the segment note on 52 is not taken
  assert.match(rpt.text, /--- PDF page 50 ---/);
  assert.ok(!/PDF page/.test(rpt.source));
  const cl = findNoteWindow('contingent', pages, 10_000)!;
  assert.equal(cl.basis, 'Consolidated');
  assert.deepEqual(cl.pages, [47]);
  // no consolidated statements: the standalone note
  const standalone = pages.map((p, i) => (i >= 39 ? filler(i + 1) : p));
  assert.deepEqual(findNoteWindow('rpt', standalone, 10_000)!.pages, [30]);
  assert.equal(findNoteWindow('rpt', standalone, 10_000)!.basis, 'Standalone');
  // the character budget holds
  assert.ok(findNoteWindow('rpt', pages, 200)!.source.length <= 200);
  assert.equal(findNoteWindow('rpt', Array.from({ length: 60 }, (_, i) => filler(i)), 10_000), null);
});

test('types and relationships from the model are normalised', () => {
  assert.equal(normaliseRptType('Sale of goods'), 'sales');
  assert.equal(normaliseRptType('purchases'), 'purchases');
  assert.equal(normaliseRptType('Inter-corporate deposits given'), 'loans_given');
  assert.equal(normaliseRptType('loans taken'), 'loans_taken');
  assert.equal(normaliseRptType('Corporate guarantee'), 'guarantees_given');
  assert.equal(normaliseRptType('Sitting fees'), 'remuneration');
  assert.equal(normaliseRelationship('Wholly-owned subsidiary'), 'wholly_owned_subsidiary');
  assert.equal(normaliseRelationship('Fellow subsidiary'), 'promoter_entity');
  assert.equal(normaliseRelationship('Joint Venture'), 'joint_venture');
  assert.equal(normaliseRelationship('Key managerial personnel'), 'kmp');
  assert.equal(normaliseRelationship('Promoter group'), 'promoter_entity');
  assert.equal(normaliseContingentKind('GST demand'), 'tax');
  assert.equal(normaliseContingentKind('Bank guarantees'), 'guarantee');
  assert.equal(normaliseContingentKind('Legal claims'), 'other');
});

// ── Extraction, with an injected model ───────────────────────────────────────

const rptAnswer = {
  found: true,
  items: [
    { type: 'sales', relationship: 'associate', counterparty: 'Assoc Ltd', amount: 120.4, closingBalance: false, quote: 'Sale of goods to associate 120.40' },
    { type: 'purchases', relationship: 'joint_venture', counterparty: 'JV Ltd', amount: 80.25, closingBalance: false, quote: 'Purchase of goods from joint venture 80.25' },
    { type: 'sales', relationship: 'wholly_owned_subsidiary', counterparty: 'Sub Ltd', amount: 55, closingBalance: false, quote: 'Sale to wholly owned subsidiary 55.00' },
    { type: 'purchases', relationship: 'promoter_entity', counterparty: 'Promoter Co', amount: 15.5, closingBalance: false, quote: 'Purchase of services from promoter group company 15.50' },
    { type: 'loans_given', relationship: 'associate', counterparty: 'Assoc Ltd', amount: 40, closingBalance: false, quote: 'Loans given to associate 40.00' },
    { type: 'loans_given', relationship: 'associate', counterparty: 'Assoc Ltd', amount: 60, closingBalance: true, quote: 'loans to associate 60.00' },
    { type: 'guarantees_given', relationship: 'joint_venture', counterparty: 'JV Ltd', amount: 25, closingBalance: false, quote: 'Guarantees given on behalf of joint venture 25.00' },
    { type: 'sales', relationship: 'associate', counterparty: 'Ghost Ltd', amount: 999.99, closingBalance: false, quote: 'made up' },   // not in the text
  ],
};
const clAnswer = {
  found: true, total: 285.5, totalQuote: 'Total 285.50',
  items: [
    { kind: 'income tax', description: 'Income tax demands', amount: 210, quote: 'Income tax demands under appeal 210.00' },
    { kind: 'GST', description: 'GST and excise', amount: 45.5, quote: 'GST and excise disputes 45.50' },
    { kind: 'guarantee', description: 'Guarantees for others', amount: 30, quote: 'Guarantees given on behalf of others 30.00' },
  ],
};
const fakeModel = (answers: Record<string, unknown>, calls: string[] = []): NotesExtractor => async (kind, text, unit) => {
  calls.push(`${kind}:${unit}:${text.length}`);
  return answers[kind];
};
const candidate = { ticker: 'TEST', fiscalYear: 2026, filings: [{ pdfUrl: 'https://nsearchives.nseindia.com/letter.pdf', filedDate: '2026-08-12' }, { pdfUrl: 'https://nsearchives.nseindia.com/ar.pdf', filedDate: '2026-08-10' }] };

test('an annual report: the cover letter skipped, two model calls, figures checked and in rupees', async () => {
  const calls: string[] = [];
  const fetched: string[] = [];
  const f = await processAnnualReport(candidate, {
    fetchPages: async url => { fetched.push(url); return url.endsWith('letter.pdf') ? ['Dear Sir, please find the Annual Report'] : report(); },
    extract: fakeModel({ rpt: rptAnswer, contingent: clAnswer }, calls), maxChars: 16_000,
  });
  assert.deepEqual(fetched, candidate.filings.map(x => x.pdfUrl));
  assert.equal(f.status, 'done');
  assert.equal(f.pdfUrl, 'https://nsearchives.nseindia.com/ar.pdf');
  assert.equal(calls.length, 2);
  assert.ok(calls.every(c => c.includes(':crore:')));
  assert.ok(f.charsSent > 0 && f.charsSent <= 16_000);
  assert.equal(f.rpt!.basis, 'Consolidated');
  assert.deepEqual(f.rpt!.pages, [50, 51]);
  assert.equal(f.rpt!.items[0].amount, 120.4 * CR);
  assert.equal(f.rpt!.items.filter(i => !i.verified).map(i => i.counterparty).join(), 'Ghost Ltd');
  assert.equal(f.contingent!.total, 285.5 * CR);
  assert.deepEqual(f.contingent!.items.map(i => i.kind), ['tax', 'tax', 'guarantee']);
  assert.ok(f.contingent!.items.every(i => i.verified && i.quoteFound));
});

test('a model answer that fails validation is an error, not an empty note; no notes means no model call', async () => {
  await assert.rejects(processAnnualReport(candidate, {
    fetchPages: async () => report(), extract: fakeModel({ rpt: { found: true, items: [{ type: 'sales' }] }, contingent: clAnswer }), maxChars: 16_000,
  }));
  const calls: string[] = [];
  const f = await processAnnualReport(candidate, {
    fetchPages: async () => Array.from({ length: 60 }, (_, i) => filler(i)), extract: fakeModel({}, calls), maxChars: 16_000,
  });
  assert.equal(f.status, 'no_notes');
  assert.equal(calls.length, 0);
  assert.match(f.note, /related-party note not found; contingent liabilities note not found/);
  const short = await processAnnualReport(candidate, { fetchPages: async () => ['a letter'], extract: fakeModel({}), maxChars: 16_000 });
  assert.equal(short.status, 'no_notes');
  await assert.rejects(processAnnualReport(candidate, { fetchPages: async () => { throw new Error('timeout'); }, extract: fakeModel({}), maxChars: 16_000 }), /timeout/);
});

test('contingent total: the printed one if found, else the sum of verified components', () => {
  const w = { kind: 'contingent' as const, basis: 'Standalone' as const, pages: [3], text: '', source: 'Income tax 90.00 GST 10.00' };
  const n = toContingentNote({ found: true, total: 123.45, totalQuote: 'Total 123.45',
    items: [{ kind: 'tax', description: 'Income tax', amount: 90, quote: 'Income tax 90.00' }, { kind: 'tax', description: 'GST', amount: 10, quote: 'GST 10.00' }] }, w, 'lakh')!;
  assert.equal(n.total, 100 * 1e5);
  assert.ok(n.totalFromItems);
  assert.equal(n.totalQuote, '');
  assert.equal(toContingentNote({ found: false, total: null, totalQuote: '', items: [] }, w, 'lakh'), null);
});

// ── The forensic checks ───────────────────────────────────────────────────────

function statements(p: Partial<Statements>): Statements {
  return { ytdStart: null, ytdEnd: null, ytdRevenue: null, ytdPat: null, cfo: null, capex: null, receivables: null,
    inventory: null, cwip: null, fixedAssets: null, goodwill: null, equity: null, totalAssets: null, ...p };
}
/** FY2026 on both bases: revenue 250 Cr a quarter (1,000 Cr), net worth 500 Cr at 31 March 2026. */
function rows(): FinancialRow[] {
  return ['Consolidated', 'Standalone'].flatMap(basis => ['2025-06-30', '2025-09-30', '2025-12-31', '2026-03-31'].map(periodEnd => ({
    ticker: 'TEST', quarter: quarterFromPeriodEnd(periodEnd)!, periodEnd, basis: basis as FinancialRow['basis'],
    revenue: 250 * CR, otherIncome: 0, financeCosts: 1 * CR, depreciation: 1 * CR, exceptional: null, pbt: 30 * CR, pat: 22 * CR, eps: 1,
    ebitda: 32 * CR, shares: 1e8, debt: 0, cash: 10 * CR, statements: periodEnd === '2026-03-31' ? statements({ equity: 500 * CR }) : null,
    filedAt: '', seqId: 1, sourceUrl: '',
  })));
}
const rpt = (items: Array<Partial<RptItem>>, basis: 'Consolidated' | 'Standalone' = 'Consolidated') => ({
  basis, unit: 'crore' as const, pages: [50],
  items: items.map(i => ({ type: 'sales' as const, relationship: 'associate' as const, counterparty: 'X', amount: 0, closingBalance: false, quote: '', verified: true, quoteFound: true, ...i })),
});
const cl = (total: number | null, basis: 'Consolidated' | 'Standalone' = 'Consolidated') => ({ basis, unit: 'crore' as const, pages: [47], total, totalQuote: '', totalFromItems: false, items: [] });
const ar = (p: Partial<AnnualReportFacts>): AnnualReportFacts => ({
  ticker: 'TEST', fiscalYear: 2026, pdfUrl: 'x.pdf', filedDate: '2026-08-10', status: 'done', note: '', rpt: null, contingent: null, charsSent: 0, ...p,
});
const input = (annualReports: AnnualReportFacts[], p: Partial<ForensicInput> = {}): ForensicInput => ({
  rows: rows(), holdings: [], pledge: null, filings: [], financial: false, today: '2026-12-20', annualReports, ...p,
});
const run = (i: ForensicInput) => {
  const r = forensicChecks(i);
  return { sev: Object.fromEntries(r.flags.map(f => [f.checkId, f.severity])), flags: r.flags, notChecked: r.notChecked };
};
const AR_CHECKS = ['rpt_trade', 'rpt_loans', 'contingent_liabilities', 'contingent_jump'];

test('the annual-report checks are registered and written down', () => {
  for (const id of AR_CHECKS) assert.ok(FORENSIC_CHECKS[id]?.rule.length > 40, id);
  assert.match(FORENSIC_CHECKS.rpt_trade.rule, /10%.*25%.*subsidiaries.*eliminated/);
  assert.match(FORENSIC_CHECKS.rpt_loans.rule, /other than subsidiaries 5%.*10%/);
  assert.match(FORENSIC_CHECKS.contingent_liabilities.rule, /25%.*50%/);
  assert.match(FORENSIC_CHECKS.contingent_jump.rule, /50%/);
});

test('related-party trade vs revenue; subsidiaries left out of a consolidated note', () => {
  // 1,000 Cr revenue: 120 + 80 = 20% → Medium; the 300 Cr with a subsidiary doesn't count (eliminated)
  const items = [{ amount: 120 * CR }, { type: 'purchases' as const, relationship: 'joint_venture' as const, amount: 80 * CR },
    { relationship: 'wholly_owned_subsidiary' as const, amount: 300 * CR }, { relationship: 'subsidiary' as const, amount: 100 * CR },
    { amount: 500 * CR, verified: false }, { amount: 200 * CR, closingBalance: true }];
  const r = run(input([ar({ rpt: rpt(items) })]));
  assert.equal(r.sev.rpt_trade, 'Medium');
  assert.match(r.flags.find(f => f.checkId === 'rpt_trade')!.detail, /₹200 Cr are 20% of FY2026 revenue ₹1,000 Cr \(consolidated annual report, PDF p\. 50\)/);
  // a standalone note keeps them: 120 + 80 + 300 + 100 = 60% → High
  assert.equal(run(input([ar({ rpt: rpt(items, 'Standalone') })])).sev.rpt_trade, 'High');
  assert.equal(run(input([ar({ rpt: rpt([{ amount: 90 * CR }]) })])).sev.rpt_trade, undefined);   // 9%
  assert.ok(!run(input([ar({ rpt: rpt([{ amount: 90 * CR }]) })])).notChecked.includes('rpt_trade'));
});

test('loans and guarantees to related parties other than subsidiaries vs net worth', () => {
  // net worth 500 Cr; year-end loan balance 20 Cr preferred over the 40 Cr lent in the year; + 10 Cr guarantee = 6% → Medium
  const r = run(input([ar({ rpt: rpt([
    { type: 'loans_given', amount: 40 * CR }, { type: 'loans_given', amount: 20 * CR, closingBalance: true },
    { type: 'guarantees_given', relationship: 'joint_venture', amount: 10 * CR },
    { type: 'loans_given', relationship: 'wholly_owned_subsidiary', amount: 400 * CR, closingBalance: true },
  ]) })]));
  assert.equal(r.sev.rpt_loans, 'Medium');
  assert.match(r.flags.find(f => f.checkId === 'rpt_loans')!.detail, /₹30 Cr are 6% of net worth ₹500 Cr/);
  assert.equal(run(input([ar({ rpt: rpt([{ type: 'guarantees_given', relationship: 'promoter_entity', amount: 60 * CR }]) })])).sev.rpt_loans, 'High');
});

test('contingent liabilities vs net worth, and against the previous year', () => {
  assert.equal(run(input([ar({ contingent: cl(100 * CR) })])).sev.contingent_liabilities, undefined);   // 20%
  assert.equal(run(input([ar({ contingent: cl(150 * CR) })])).sev.contingent_liabilities, 'Medium');   // 30%
  assert.equal(run(input([ar({ contingent: cl(260 * CR) })])).sev.contingent_liabilities, 'High');     // 52%
  const prev = ar({ fiscalYear: 2025, contingent: cl(60 * CR) });
  const r = run(input([prev, ar({ contingent: cl(100 * CR) })]));
  assert.equal(r.sev.contingent_jump, 'Medium');
  assert.match(r.flags.find(f => f.checkId === 'contingent_jump')!.detail, /₹60 Cr → ₹100 Cr \(FY2025 → FY2026\), \+67%/);
  assert.equal(run(input([ar({ fiscalYear: 2025, contingent: cl(80 * CR) }), ar({ contingent: cl(100 * CR) })])).sev.contingent_jump, undefined);
  // a different basis last year is not compared
  assert.ok(run(input([ar({ fiscalYear: 2025, contingent: cl(60 * CR, 'Standalone') }), ar({ contingent: cl(100 * CR) })])).notChecked.includes('contingent_jump'));
});

test('missing data is "not checked", never a pass; lenders and insurers are skipped', () => {
  const none = run(input([]));
  for (const id of AR_CHECKS) assert.ok(none.notChecked.includes(id), id);
  // a failed read, or no note, or no balance sheet for that year-end
  assert.ok(AR_CHECKS.every(id => run(input([ar({ status: 'failed' })])).notChecked.includes(id)));
  const noNote = run(input([ar({ contingent: cl(150 * CR) })]));
  assert.ok(noNote.notChecked.includes('rpt_trade') && noNote.notChecked.includes('rpt_loans') && !noNote.notChecked.includes('contingent_liabilities'));
  const noBs = run(input([ar({ fiscalYear: 2027, contingent: cl(150 * CR), rpt: rpt([{ amount: 500 * CR }]) })]));
  assert.ok(AR_CHECKS.every(id => noBs.notChecked.includes(id)));
  assert.ok(run(input([ar({ contingent: cl(null) })])).notChecked.includes('contingent_liabilities'));
  const bank = run(input([ar({ contingent: cl(400 * CR), rpt: rpt([{ amount: 500 * CR }]) })], { financial: true }));
  assert.deepEqual(bank.flags, []);
  assert.ok(AR_CHECKS.every(id => bank.notChecked.includes(id)));
});
