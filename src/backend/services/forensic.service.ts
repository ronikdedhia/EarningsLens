import { db, listCompanies, getDailyFilings, watchedTickers, firstTimeTickers, markChecked } from './turso.service';
import { mapLimit } from '../utils/concurrency';
import { escapeHtml } from './telegram.service';
import { crore, prevQuarterEnd } from './financials.service';
import { listFinancials, latestPledge, type FinancialRow } from './market-store.service';
import { listShareholding, type ShareholdingRow } from './shareholding.service';
import { chooseBasis, ttmAt, debtOf, latestBalanceSheet, FINANCIAL_SECTOR } from './fundamentals.service';
import { pledgeState, type PledgeState } from './scans.service';
import { istDate, addDays } from './nse.service';
import { listCreditRatings, type StoredRating } from './ratings.service';
import { isSubInvestmentGrade, ratingChange, ACTION_WORDS } from '../utils/credit-rating';
import { listAnnualReports, type AnnualReportFacts } from './annual-report.service';

// 2026-12-14: forensic accounting checks on what companies actually file, next to the
// transcript red flags (redflags.graph.ts reads what management SAYS; this reads the numbers).
// Every check is a fixed rule on the results XBRL (balance sheet and cash flow come with the
// Q2 and Q4 filings), the shareholding pattern, the pledge snapshot and the filings feed.
// 2026-12-20: related-party transactions and contingent liabilities sit in the annual report's
// notes, which no machine-readable filing carries; annual-report.service.ts reads them from the PDF
// and the four annual-report checks below use only the figures found printed in it.

export type Severity = 'Low' | 'Medium' | 'High';

export interface ForensicFlag {
  checkId:   string;
  severity:  Severity;
  detail:    string;
  periodEnd: string;   // the filing period the evidence comes from ('' for filings/pledge)
}

export interface ForensicInput {
  rows:      FinancialRow[];
  holdings:  ShareholdingRow[];   // oldest first
  pledge:    PledgeState | null;
  filings:   Array<{ date: string; title: string }>;
  financial: boolean;             // bank / NBFC / insurer: working-capital and cash/debt checks don't apply
  today:     string;
  // 2026-12-20: credit-rating actions (ratings.service.ts); absent = not loaded, so not checked
  ratings?:  Array<Pick<StoredRating, 'agency' | 'instrument' | 'action' | 'ratingFrom' | 'ratingTo' | 'ratedAt'>>;
  annualReports?: AnnualReportFacts[];   // 2026-12-20: read from the annual report PDFs (any order)
}

export const FORENSIC_CHECKS: Record<string, { label: string; rule: string }> = {
  cfo_vs_profit:          { label: 'Cash flow vs profit',          rule: 'Operating cash flow under half of net profit for the same period (High if negative while profitable)' },
  receivable_days:        { label: 'Receivables growing faster than sales', rule: 'Receivable days up 20% and 15+ days from a year earlier (High at +50%)' },
  inventory_days:         { label: 'Inventory piling up',          rule: 'Inventory days up 20% and 15+ days from a year earlier (High at +50%)' },
  other_income_share:     { label: 'Profit leans on other income', rule: 'Other income 30%+ of profit before tax over the last four quarters (High at 50%)' },
  recurring_exceptionals: { label: 'Recurring "one-off" items',    rule: 'Exceptional items of 1%+ of revenue in 2 or more of the last 4 quarters' },
  cash_and_debt:          { label: 'Holds cash and borrows',       rule: 'Cash and borrowings each 25%+ of equity on the same balance sheet' },
  debt_jump:              { label: 'Borrowings jumped',            rule: 'Borrowings up 50%+ in a year with debt/equity 0.5 or more' },
  equity_dilution:        { label: 'Share count rising',           rule: 'Shares outstanding up 5%+ in a year (Medium at 10%)' },
  goodwill_heavy:         { label: 'Goodwill-heavy balance sheet', rule: 'Goodwill 30%+ of equity' },
  promoter_pledge:        { label: 'Promoter pledge',              rule: '10%+ of promoter shares pledged (High at 25%, or when rising)' },
  promoter_stake_fall:    { label: 'Promoter stake falling',       rule: 'Promoter holding down 2+ pp over four quarters (High at 5 pp)' },
  auditor_exit:           { label: 'Auditor resigned',             rule: 'An auditor resignation filed in the last 12 months' },
  rating_downgrade:       { label: 'Credit rating downgraded / negative watch', rule: 'A credit rating downgrade or rating watch with negative implications in the last 12 months (High when the new rating is below investment grade)' },
  // 2026-12-20: from the latest annual report's notes (annual-report.service.ts). Only figures found
  // printed in the note count; revenue and net worth are the same year's, on the same basis
  // (consolidated or standalone), from the results XBRL. Not run for lenders and insurers.
  rpt_trade:              { label: 'Related-party trade',          rule: 'Sales plus purchases of goods and services with related parties 10%+ of revenue for the year of the latest annual report (High at 25%). With a consolidated note, transactions with subsidiaries (wholly owned or not) are left out: they are eliminated on consolidation' },
  rpt_loans:              { label: 'Loans and guarantees to related parties', rule: 'Loans, advances and guarantees given to related parties other than subsidiaries 5%+ of net worth at that year-end (High at 10%); year-end balances where the note gives them, else the amounts given in the year' },
  contingent_liabilities: { label: 'Large contingent liabilities', rule: 'Contingent liabilities (claims not acknowledged as debts, tax disputes, guarantees; not commitments) 25%+ of net worth at the year-end of the latest annual report (High at 50%)' },
  contingent_jump:        { label: 'Contingent liabilities jumped', rule: 'Contingent liabilities up 50%+ from the previous year\'s annual report, same basis' },
};

const RANK: Record<Severity, number> = { Low: 1, Medium: 2, High: 3 };
const pct = (x: number) => `${x.toFixed(0)}%`;
const periodLabel = (start: string | null, end: string | null) => (start && end ? `${start} to ${end}` : end ?? '');

function workingCapitalDays(byEnd: Map<string, FinancialRow>, bs: FinancialRow, field: 'receivables' | 'inventory'): number | null {
  const v = bs.statements?.[field];
  const rev = ttmAt(byEnd, bs.periodEnd, r => r.revenue);
  return v != null && rev && rev > 0 ? (v / rev) * 365 : null;
}

export function forensicChecks(i: ForensicInput): { flags: ForensicFlag[]; notChecked: string[] } {
  const flags: ForensicFlag[] = [];
  const checked = new Set<string>();
  const add = (checkId: string, severity: Severity, detail: string, periodEnd = '') => flags.push({ checkId, severity, detail, periodEnd });
  const rows = chooseBasis(i.rows);
  const byEnd = new Map(rows.map(r => [r.periodEnd, r]));

  // Cash flow vs profit, over the latest cash-flow period of 5+ months (H1 or the full year) AND
  // the latest full year: a weak year shouldn't disappear behind the next half-year (Ion Exchange
  // FY26: −₹28 Cr operating cash flow on ₹143 Cr profit, then an H1 loss). The worse one is kept.
  const span = (r: FinancialRow) => {
    const s = r.statements;
    if (s?.cfo == null || s.ytdPat == null || !s.ytdStart || !s.ytdEnd) return 0;
    return (Date.parse(s.ytdEnd) - Date.parse(s.ytdStart)) / 86_400_000;
  };
  const latestCf = [...rows].reverse().find(r => span(r) >= 150);
  const latestYear = [...rows].reverse().find(r => span(r) >= 350);
  const cfFlags: ForensicFlag[] = [];
  for (const cf of new Set([latestCf, latestYear].filter((r): r is FinancialRow => !!r))) {
    checked.add('cfo_vs_profit');
    const { cfo, ytdPat, ytdStart, ytdEnd } = cf.statements!;
    if (!(ytdPat! > 0)) continue;
    const when = periodLabel(ytdStart, ytdEnd);
    if (cfo! < 0) cfFlags.push({ checkId: 'cfo_vs_profit', severity: 'High', detail: `Operating cash flow ${crore(cfo)} against profit ${crore(ytdPat)} (${when})`, periodEnd: cf.periodEnd });
    else if (cfo! < 0.5 * ytdPat!) cfFlags.push({ checkId: 'cfo_vs_profit', severity: 'Medium', detail: `Operating cash flow ${crore(cfo)} is ${pct((cfo! / ytdPat!) * 100)} of profit ${crore(ytdPat)} (${when})`, periodEnd: cf.periodEnd });
  }
  const worstCf = cfFlags.sort((a, b) => RANK[b.severity] - RANK[a.severity])[0];
  if (worstCf) flags.push(worstCf);

  const bs = latestBalanceSheet(rows);
  const bsYearAgo = bs ? byEnd.get(prevQuarterEnd(bs.periodEnd, 4)) : undefined;
  if (!i.financial && bs && bsYearAgo?.statements?.equity != null) {
    for (const [checkId, field, what] of [['receivable_days', 'receivables', 'Receivable'], ['inventory_days', 'inventory', 'Inventory']] as const) {
      const now = workingCapitalDays(byEnd, bs, field), before = workingCapitalDays(byEnd, bsYearAgo, field);
      if (now == null || before == null) continue;
      checked.add(checkId);
      const rise = before > 0 ? (now / before - 1) * 100 : 0;
      if (now - before >= 15 && rise >= 20) {
        add(checkId, rise >= 50 ? 'High' : 'Medium', `${what} days ${before.toFixed(0)} → ${now.toFixed(0)} (${bsYearAgo.periodEnd} → ${bs.periodEnd}), +${pct(rise)}`, bs.periodEnd);
      }
    }
  }

  const last = rows[rows.length - 1];
  if (last && !i.financial) {
    const oi = ttmAt(byEnd, last.periodEnd, r => r.otherIncome ?? 0);
    const pbt = ttmAt(byEnd, last.periodEnd, r => r.pbt);
    if (oi != null && pbt != null) {
      checked.add('other_income_share');
      const share = pbt > 0 ? (oi / pbt) * 100 : null;
      if (share != null && share >= 30) add('other_income_share', share >= 50 ? 'High' : 'Medium', `Other income ${crore(oi)} is ${pct(share)} of profit before tax ${crore(pbt)} over four quarters to ${last.periodEnd}`, last.periodEnd);
    }
  }

  const last4 = rows.slice(-4);
  if (last4.length === 4) {
    checked.add('recurring_exceptionals');
    const hits = last4.filter(r => r.exceptional && r.revenue && Math.abs(r.exceptional) >= 0.01 * Math.abs(r.revenue));
    if (hits.length >= 2) add('recurring_exceptionals', 'Medium', `Exceptional items in ${hits.length} of the last 4 quarters: ${hits.map(r => `${r.quarter} ${crore(r.exceptional)}`).join(', ')}`, last4[3].periodEnd);
  }

  if (bs?.statements && !i.financial) {
    const equity = bs.statements.equity!;
    const debt = debtOf(bs);
    if (equity > 0 && debt != null && bs.cash != null) {
      checked.add('cash_and_debt');
      if (bs.cash >= 0.25 * equity && debt >= 0.25 * equity) add('cash_and_debt', 'Medium', `Cash ${crore(bs.cash)} and borrowings ${crore(debt)} on equity of ${crore(equity)} (${bs.periodEnd})`, bs.periodEnd);
      const debtBefore = debtOf(bsYearAgo);
      if (debtBefore != null) {
        checked.add('debt_jump');
        if (debtBefore > 0 && debt >= 1.5 * debtBefore && debt / equity >= 0.5) add('debt_jump', 'Medium', `Borrowings ${crore(debtBefore)} → ${crore(debt)} (${bsYearAgo!.periodEnd} → ${bs.periodEnd}), debt/equity ${(debt / equity).toFixed(2)}`, bs.periodEnd);
      }
    }
    const gw = bs.statements.goodwill;
    if (equity > 0 && gw != null) {
      checked.add('goodwill_heavy');
      if (gw >= 0.3 * equity) add('goodwill_heavy', 'Low', `Goodwill ${crore(gw)} is ${pct((gw / equity) * 100)} of equity (${bs.periodEnd})`, bs.periodEnd);
    }
  }

  if (last?.shares) {
    const before = byEnd.get(prevQuarterEnd(last.periodEnd, 4))?.shares;
    if (before) {
      checked.add('equity_dilution');
      const g = (last.shares / before - 1) * 100;
      if (g >= 5) add('equity_dilution', g >= 10 ? 'Medium' : 'Low', `Shares outstanding +${g.toFixed(1)}% in a year (${last.periodEnd})`, last.periodEnd);
    }
  }

  if (i.pledge?.pctOfPromoter != null) {
    checked.add('promoter_pledge');
    const p = i.pledge.pctOfPromoter;
    if (p >= 10) add('promoter_pledge', p >= 25 || i.pledge.rising ? 'High' : 'Medium', `${p.toFixed(1)}% of promoter shares pledged${i.pledge.rising ? ', rising' : ''} (${i.pledge.asOf})`);
  }

  const cur = i.holdings[i.holdings.length - 1];
  const yearAgo = cur ? i.holdings.find(h => h.periodEnd === prevQuarterEnd(cur.periodEnd, 4)) : undefined;
  if (cur?.promoter != null && yearAgo?.promoter != null) {
    checked.add('promoter_stake_fall');
    const d = cur.promoter - yearAgo.promoter;
    if (d <= -2) add('promoter_stake_fall', d <= -5 ? 'High' : 'Medium', `Promoter holding ${yearAgo.promoter.toFixed(2)}% → ${cur.promoter.toFixed(2)}% (${yearAgo.periodEnd} → ${cur.periodEnd})`, cur.periodEnd);
  }

  annualReportChecks(i, add, checked);

  checked.add('auditor_exit');
  const since = addDays(i.today, -365);
  const exit = i.filings.find(f => f.date >= since && /auditor/i.test(f.title) && /resign|cessation|ceased/i.test(f.title));
  if (exit) add('auditor_exit', 'High', `${exit.title.slice(0, 140)} (${exit.date})`);

  // 2026-12-20: lenders' view of the company, from the rating agencies' own letters
  if (i.ratings) {
    checked.add('rating_downgrade');
    const bad = i.ratings.filter(r => r.ratedAt.slice(0, 10) >= since && (r.action === 'downgraded' || r.action === 'watch_negative'))
      .sort((a, b) => b.ratedAt.localeCompare(a.ratedAt));
    if (bad.length) {
      const r = bad[0];
      add('rating_downgrade', bad.some(x => isSubInvestmentGrade(x.ratingTo)) ? 'High' : 'Medium',
        `${r.agency} ${ACTION_WORDS[r.action]} ${r.instrument} ${ratingChange(r)} (${r.ratedAt.slice(0, 10)})${bad.length > 1 ? `; ${bad.length - 1} more in 12 months` : ''}`);
    }
  }

  flags.sort((a, b) => RANK[b.severity] - RANK[a.severity]);
  return { flags, notChecked: Object.keys(FORENSIC_CHECKS).filter(k => !checked.has(k)) };
}

const fyEnd = (fy: number) => `${fy}-03-31`;   // Indian fiscal year; December year-ends find no balance sheet and stay not checked

/** The four annual-report checks. A missing report, note, revenue or net worth leaves a check not checked. */
function annualReportChecks(i: ForensicInput, add: (id: string, s: Severity, d: string, p?: string) => void, checked: Set<string>) {
  if (i.financial) return;
  const reports = (i.annualReports ?? []).filter(r => r.status === 'done').sort((a, b) => b.fiscalYear - a.fiscalYear);
  const ar = reports[0];
  if (!ar) return;
  const end = fyEnd(ar.fiscalYear);
  const at = (basis: string) => {
    const byEnd = new Map(i.rows.filter(r => r.basis === basis).map(r => [r.periodEnd, r]));
    const equity = byEnd.get(end)?.statements?.equity;
    return { revenue: ttmAt(byEnd, end, r => r.revenue), equity: equity != null && equity > 0 ? equity : null };
  };
  const fy = `FY${ar.fiscalYear}`;

  if (ar.rpt) {
    const { revenue, equity } = at(ar.rpt.basis);
    const items = ar.rpt.items.filter(x => x.verified);
    const isSub = (x: { relationship: string }) => x.relationship === 'subsidiary' || x.relationship === 'wholly_owned_subsidiary';
    const basis = ar.rpt.basis.toLowerCase();
    if (revenue && revenue > 0) {
      checked.add('rpt_trade');
      const trade = items.filter(x => (x.type === 'sales' || x.type === 'purchases') && !x.closingBalance && !(ar.rpt!.basis === 'Consolidated' && isSub(x)))
        .reduce((a, x) => a + x.amount, 0);
      const share = (trade / revenue) * 100;
      if (share >= 10) add('rpt_trade', share >= 25 ? 'High' : 'Medium', `Related-party sales and purchases ${crore(trade)} are ${pct(share)} of ${fy} revenue ${crore(revenue)} (${basis} annual report, PDF p. ${ar.rpt.pages.join(', ')})`, end);
    }
    if (equity) {
      checked.add('rpt_loans');
      const lent = items.filter(x => (x.type === 'loans_given' || x.type === 'guarantees_given') && !isSub(x));
      // per type: year-end balances when the note gives any, else the year's amounts
      const sum = (type: string) => {
        const rows = lent.filter(x => x.type === type);
        const pick = rows.some(x => x.closingBalance) ? rows.filter(x => x.closingBalance) : rows;
        return pick.reduce((a, x) => a + x.amount, 0);
      };
      const total = sum('loans_given') + sum('guarantees_given');
      const share = (total / equity) * 100;
      if (share >= 5) add('rpt_loans', share >= 10 ? 'High' : 'Medium', `Loans, advances and guarantees to related parties other than subsidiaries ${crore(total)} are ${pct(share)} of net worth ${crore(equity)} (${end}, ${basis} annual report)`, end);
    }
  }

  const cl = ar.contingent;
  if (cl?.total != null) {
    const { equity } = at(cl.basis);
    if (equity) {
      checked.add('contingent_liabilities');
      const share = (cl.total / equity) * 100;
      if (share >= 25) add('contingent_liabilities', share >= 50 ? 'High' : 'Medium', `Contingent liabilities ${crore(cl.total)} are ${pct(share)} of net worth ${crore(equity)} (${end}, ${cl.basis.toLowerCase()} annual report, PDF p. ${cl.pages.join(', ')})`, end);
    }
    const prev = reports.find(r => r.fiscalYear === ar.fiscalYear - 1)?.contingent;
    if (prev?.total != null && prev.basis === cl.basis) {
      checked.add('contingent_jump');
      if (prev.total > 0 && cl.total >= 1.5 * prev.total) add('contingent_jump', 'Medium', `Contingent liabilities ${crore(prev.total)} → ${crore(cl.total)} (FY${ar.fiscalYear - 1} → ${fy}), +${pct((cl.total / prev.total - 1) * 100)}`, end);
    }
  }
}

/** New flags, and flags whose severity went up, compared with what was stored. */
export function newOrWorse(prev: ForensicFlag[], cur: ForensicFlag[]): ForensicFlag[] {
  const before = new Map(prev.map(f => [f.checkId, f]));
  return cur.filter(f => !before.has(f.checkId) || RANK[f.severity] > RANK[before.get(f.checkId)!.severity]);
}

const ICON: Record<Severity, string> = { High: '🔴', Medium: '🟠', Low: '⚪' };

export function formatForensicMessage(ticker: string, flags: ForensicFlag[], opts: { title?: string } = {}): string {
  const lines = [`🧾 <b>${escapeHtml(ticker)}</b> ${escapeHtml(opts.title ?? 'forensic checks')}`];
  if (!flags.length) lines.push('  No accounting flags on the filed numbers.');
  for (const f of flags) lines.push(`  ${ICON[f.severity]} <i>${escapeHtml(FORENSIC_CHECKS[f.checkId]?.label ?? f.checkId)}</i>: ${escapeHtml(f.detail)}`);
  return lines.join('\n');
}

// ── Store ─────────────────────────────────────────────────────────────────────

export interface StoredForensicFlag extends ForensicFlag { ticker: string; firstSeen: string; updatedAt: string }

export async function listForensicFlags(ticker?: string): Promise<StoredForensicFlag[]> {
  const { rows } = await db().execute({
    sql: `SELECT ticker, check_id, severity, detail, period_end, first_seen, updated_at FROM forensic_flags
          ${ticker ? 'WHERE ticker = ?' : ''} ORDER BY ticker, CASE severity WHEN 'High' THEN 0 WHEN 'Medium' THEN 1 ELSE 2 END`,
    args: ticker ? [ticker] : [],
  });
  return rows.map(r => ({
    ticker: String(r.ticker), checkId: String(r.check_id), severity: r.severity as Severity, detail: String(r.detail ?? ''),
    periodEnd: String(r.period_end ?? ''), firstSeen: String(r.first_seen ?? ''), updatedAt: String(r.updated_at ?? ''),
  }));
}

export async function forensicInputFor(ticker: string, sector: string, today = istDate(new Date())): Promise<ForensicInput> {
  const [rows, holdings, pledge, filings, ratings] = await Promise.all([
    listFinancials(ticker), listShareholding(ticker), latestPledge(ticker), getDailyFilings({ ticker, limit: 500 }),
    listCreditRatings(ticker, addDays(today, -400)).catch(() => undefined),   // table absent before db:init
  ]);
  return {
    rows, holdings, pledge: pledgeState(pledge), today, financial: FINANCIAL_SECTOR.test(sector),
    filings: filings.map(f => ({ date: f.filingDate, title: f.title })), ratings,
  const [rows, holdings, pledge, filings, annualReports] = await Promise.all([
    listFinancials(ticker), listShareholding(ticker), latestPledge(ticker), getDailyFilings({ ticker, limit: 500 }), listAnnualReports(ticker),
  ]);
  return {
    rows, holdings, pledge: pledgeState(pledge), today, financial: FINANCIAL_SECTOR.test(sector),
    filings: filings.map(f => ({ date: f.filingDate, title: f.title })), annualReports,
  };
}

/**
 * Runs every check for every tracked company and replaces the stored flags. Returns one
 * Telegram message per company with a new or worse Medium/High flag. The first run (empty
 * table) only stores: every existing flag would otherwise arrive as news.
 */
export async function runForensic(opts: { tickers?: string[] } = {}): Promise<{ messages: string[]; flagged: number; failures: string[] }> {
  const companies = (await listCompanies()).filter(c => !opts.tickers || opts.tickers.includes(c.ticker));
  const stored = await listForensicFlags();
  const firstRun = !stored.length;
  const watched = await watchedTickers();   // 2026-12-15: alerts only for watched companies
  const baseline = await firstTimeTickers('forensic_at');   // a company's first run is a baseline
  const messages: string[] = [];
  const failures: string[] = [];
  const checked: string[] = [];
  let flagged = 0;
  await mapLimit(companies, 8, async c => {
    try {
      const { flags } = forensicChecks(await forensicInputFor(c.ticker, c.sector));
      const prev = stored.filter(s => s.ticker === c.ticker);
      const keep = new Set(flags.map(f => f.checkId));
      const stmts = [
        ...prev.filter(p => !keep.has(p.checkId)).map(p => ({ sql: 'DELETE FROM forensic_flags WHERE ticker = ? AND check_id = ?', args: [c.ticker, p.checkId] })),
        ...flags.map(f => ({
          sql: `INSERT INTO forensic_flags (ticker, check_id, severity, detail, period_end) VALUES (?, ?, ?, ?, ?)
                ON CONFLICT (ticker, check_id) DO UPDATE SET severity = excluded.severity, detail = excluded.detail,
                  period_end = excluded.period_end, updated_at = datetime('now')`,
          args: [c.ticker, f.checkId, f.severity, f.detail, f.periodEnd],
        })),
      ];
      if (stmts.length) await db().batch(stmts, 'write');
      if (flags.length) flagged++;
      checked.push(c.ticker);
      const fresh = newOrWorse(prev, flags).filter(f => f.severity !== 'Low');
      if (!firstRun && !baseline.has(c.ticker) && fresh.length && watched.has(c.ticker)) {
        messages.push(formatForensicMessage(c.ticker, fresh, { title: 'new accounting flags' }));
      }
    } catch (err) {
      failures.push(`${c.ticker}: ${String((err as Error).message ?? err).slice(0, 80)}`);
    }
  });
  await markChecked('forensic_at', checked.filter(t => baseline.has(t)));
  if (firstRun && flagged) messages.push(`🧾 <b>Forensic checks</b> set up: ${flagged} of ${companies.length} companies have flags. New or worse ones will be sent from now on.`);
  return { messages, flagged, failures };
}
