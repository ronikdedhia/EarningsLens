// 2026-12-14: forensic checks, fundamental and holdings scans, announcement tags, company overview.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseResultsXbrl, quarterFromPeriodEnd } from '../src/backend/services/financials.service';
import { computeMetrics, chooseBasis, ttmAt, debtOf } from '../src/backend/services/fundamentals.service';
import { evaluateScans, diffMembers, formatScanChanges, pledgeState, formatScansMessage, type ScanInput } from '../src/backend/services/scans.service';
import { forensicChecks, newOrWorse, formatForensicMessage, type ForensicInput } from '../src/backend/services/forensic.service';
import { tagFromTitle } from '../src/backend/utils/filing-tags';
import { buildDigest, tagPrefix } from '../src/backend/services/filings-digest';
import { overviewContext, formatOverviewUpdate, metricsText } from '../src/backend/services/overview.service';
import { routeAccess } from '../src/backend/middleware/auth';
import { HELP, COMMANDS } from '../src/backend/services/bot.service';
import type { FinancialRow, Statements, SignalRow } from '../src/backend/services/market-store.service';
import type { ShareholdingRow } from '../src/backend/services/shareholding.service';
import type { DailyBar } from '../src/backend/services/nse.service';

const fixture = (f: string) => readFileSync(path.join(__dirname, 'fixtures', f), 'utf8');
const CR = 1e7;
const ENDS = ['2024-12-31', '2025-03-31', '2025-06-30', '2025-09-30', '2025-12-31', '2026-03-31', '2026-06-30', '2026-09-30'];

function statements(p: Partial<Statements>): Statements {
  return { ytdStart: null, ytdEnd: null, ytdRevenue: null, ytdPat: null, cfo: null, capex: null, receivables: null,
    inventory: null, cwip: null, fixedAssets: null, goodwill: null, equity: null, totalAssets: null, ...p };
}

function row(periodEnd: string, p: Partial<FinancialRow> = {}): FinancialRow {
  return {
    ticker: 'TEST', quarter: quarterFromPeriodEnd(periodEnd)!, periodEnd, basis: 'Consolidated',
    revenue: 100 * CR, otherIncome: 1 * CR, financeCosts: 2 * CR, depreciation: 3 * CR, exceptional: null,
    pbt: 15 * CR, pat: 11 * CR, eps: 1, ebitda: 19 * CR, shares: 1e8, debt: null, cash: null, statements: null,
    filedAt: `${periodEnd}T18:00:00`, seqId: 1, sourceUrl: periodEnd, ...p,
  };
}

/** Eight quarters: revenue 100 → 128 Cr, PAT 10 → 15.6 Cr, balance sheets at Sep and Mar, debt halved. */
function growingCompany(): FinancialRow[] {
  return ENDS.map((e, i) => row(e, {
    revenue: (100 + i * 4) * CR, pat: (10 + i * 0.8) * CR, pbt: (14 + i) * CR, ebitda: (18 + i * 1.2) * CR,
    ...(e.endsWith('-09-30') || e.endsWith('-03-31') ? {
      debt: (i >= 4 ? 20 : 40) * CR, cash: 5 * CR,
      statements: statements({ equity: 200 * CR, totalAssets: 300 * CR, receivables: 50 * CR, inventory: 40 * CR,
        cwip: 20 * CR, fixedAssets: 100 * CR, goodwill: 0 }),
    } : {}),
  }));
}

function bars(n: number, from: number, to: number): DailyBar[] {
  const start = Date.parse('2025-06-01');
  return Array.from({ length: n }, (_, i) => {
    const close = from + ((to - from) * i) / (n - 1);
    return { date: new Date(start + i * 86_400_000).toISOString().slice(0, 10), close, prevClose: close };
  });
}

function holding(periodEnd: string, p: Partial<ShareholdingRow> = {}): ShareholdingRow {
  return { ticker: 'TEST', periodEnd, promoter: 60, fii: 10, dii: 8, mf: 5, publicPct: 22, totalShares: 1e8,
    shareholders: 50_000, holders: [], filedAt: '', recordId: periodEnd, ...p };
}

// ── XBRL: balance sheet and cash flow ─────────────────────────────────────────

test('results XBRL: balance sheet and year-to-date cash flow from the Q2 filing', () => {
  const s = parseResultsXbrl(fixture('morepen-q2fy27-consolidated.xml'))!.statements!;
  assert.deepEqual([s.ytdStart, s.ytdEnd], ['2026-04-01', '2026-09-30']);
  assert.equal(s.ytdRevenue, 13166300000);
  assert.equal(s.ytdPat, 1452941000);
  assert.equal(s.cfo, 1274811000);
  assert.equal(s.capex, 647818000);
  assert.equal(s.receivables, 3445161000);
  assert.equal(s.inventory, 3235763000);
  assert.equal(s.cwip, 227985000);
  assert.equal(s.fixedAssets, 4213547000);
  assert.equal(s.equity, 13818881000);
  assert.equal(s.totalAssets, 23059247000);
});

// ── Fundamentals ──────────────────────────────────────────────────────────────

test('metrics: YoY, TTM, margin change, ROCE, debt, CWIP and price levels', () => {
  const m = computeMetrics(growingCompany(), bars(260, 100, 150));
  assert.equal(m.quarter, 'Q2FY27');
  assert.ok(Math.abs(m.revenueYoY! - (128 / 112 - 1) * 100) < 1e-9);
  assert.ok(Math.abs(m.patYoY! - (15.6 / 12.4 - 1) * 100) < 1e-9);
  assert.equal(m.ttmRevenue, (116 + 120 + 124 + 128) * CR);
  assert.ok(Math.abs(m.ttmRevenueYoY! - (488 / 424 - 1) * 100) < 1e-9);
  // TTM EBITDA margin 98.4/488 vs 79.2/424
  assert.ok(Math.abs(m.marginChangeBps! - (98.4 / 488 - 79.2 / 424) * 1e4) < 1e-6);
  assert.equal(m.balanceSheetDate, '2026-09-30');
  assert.equal(m.debtChangePct, -50);   // 40 Cr → 20 Cr
  assert.equal(m.debtToEquity, 0.1);
  // EBIT = PBT + finance costs: (18+19+20+21) + 4×2 = 86 Cr on 200 + 20 Cr capital
  assert.ok(Math.abs(m.roce! - (86 / 220) * 100) < 1e-9);
  assert.equal(m.cwipPct, 20);
  assert.equal(m.close, 150);
  assert.ok(m.sma50! < 150 && m.sma200! < m.sma50!);
  assert.equal(m.fromHighPct, 0);
});

test('metrics: gaps give nulls, not wrong numbers; bases are never mixed', () => {
  assert.equal(computeMetrics(growingCompany().filter(r => r.periodEnd !== '2025-12-31')).ttmRevenue, null);
  const mixed = [row('2026-09-30', { basis: 'Standalone' }), row('2026-09-30'), row('2026-06-30', { basis: 'Standalone' })];
  assert.deepEqual(chooseBasis(mixed).map(r => r.basis), ['Consolidated']);
  assert.equal(ttmAt(new Map(), '2026-09-30', r => r.revenue), null);
  assert.equal(debtOf(row('2026-09-30', { statements: statements({ equity: 1 }) })), 0);   // balance sheet without borrowings
  assert.equal(debtOf(row('2026-06-30')), null);
  const loss = growingCompany().map(r => (r.periodEnd === '2025-09-30' ? { ...r, pat: -1 * CR } : r));
  assert.equal(computeMetrics(loss).patYoY, null);   // growth from a loss isn't growth
});

// ── Scans ─────────────────────────────────────────────────────────────────────

const input = (p: Partial<ScanInput> = {}): ScanInput => ({
  metrics: computeMetrics(growingCompany(), bars(260, 100, 150)), holdings: [], pledge: null, today: '2026-12-14', ...p,
});
const ids = (i: ScanInput) => evaluateScans('T', i).matches.map(m => m.scan).sort();

test('fundamental scans follow the written rules', () => {
  // revenue +14.3% (under 15), PAT +25.8%, ROCE 39%, D/E 0.1, debt −50%, CWIP 20%
  assert.deepEqual(ids(input()), ['deleveraging', 'margin_expansion', 'quality']);
  const rows = growingCompany();
  rows[7] = { ...rows[7], revenue: 140 * CR, pat: 20 * CR };
  assert.deepEqual(ids(input({ metrics: computeMetrics(rows, bars(260, 100, 150)) })),
    ['capex_expansion', 'deleveraging', 'high_growth', 'margin_expansion', 'quality', 'super_growth']);
  // the same numbers in a falling stock: not a growth leader
  assert.ok(!ids(input({ metrics: computeMetrics(rows, bars(260, 150, 100)) })).includes('super_growth'));
  const { unknown } = evaluateScans('T', input());
  assert.ok(unknown.includes('promoter_buying') && unknown.includes('pledge_high'));   // no holdings stored
});

test('holdings scans read the latest two quarters, and only recent ones', () => {
  const holdings = [holding('2026-06-30'), holding('2026-09-30', { promoter: 61, fii: 8.5, mf: 5.2, shareholders: 60_000,
    holders: [{ name: 'SBI Small Cap Fund', category: 'MF', pct: 1.2 }] })];
  const found = evaluateScans('T', input({ holdings, metrics: computeMetrics([]) }));
  assert.deepEqual(found.matches.map(m => m.scan).sort(), ['fii_selling', 'mf_buying', 'promoter_buying', 'retail_surge']);
  assert.match(found.matches.find(m => m.scan === 'mf_buying')!.detail, /new: SBI Small Cap Fund/);
  assert.ok(evaluateScans('T', input({ holdings, today: '2027-06-30' })).unknown.includes('promoter_buying'));
});

test('pledge state from the stored snapshot text', () => {
  const s = { detail: '4.2% of shares pledged (12.5% of promoter holding) as of 2026-09-30, was 3.1%', direction: 'increase', eventDate: '2026-12-01' } as SignalRow;
  assert.deepEqual(pledgeState(s), { pctOfPromoter: 12.5, rising: true, asOf: '2026-12-01' });
  const r = evaluateScans('T', input({ pledge: pledgeState(s) })).matches.find(m => m.scan === 'pledge_high')!;
  assert.match(r.detail, /12\.5% of promoter shares pledged, rising/);
  assert.equal(pledgeState(null), null);
});

test('scan membership diff and the Telegram messages', () => {
  const prev = [{ scan: 'quality', ticker: 'A', detail: '' }, { scan: 'high_growth', ticker: 'B', detail: '' }];
  const cur = [{ scan: 'quality', ticker: 'A', detail: 'x' }, { scan: 'deleveraging', ticker: 'C<b>', detail: 'debt −20%' },
    { scan: 'promoter_buying', ticker: 'D', detail: 'Promoter +1.0 pp' }];
  const d = diffMembers(prev, cur);
  assert.deepEqual(d.entered.map(m => m.scan), ['deleveraging', 'promoter_buying']);
  assert.deepEqual(d.left.map(m => m.ticker), ['B']);
  assert.deepEqual(d.stayed.map(m => m.ticker), ['A']);
  const msg = formatScanChanges(d.entered, d.left)!;
  assert.match(msg, /<b>C&lt;b&gt;<\/b> entered <i>Cutting debt<\/i>: debt −20%/);
  assert.match(msg, /<b>B<\/b> left <i>High growth<\/i>/);
  assert.ok(!msg.includes('Promoter buying'));   // holdings already get their own message
  assert.equal(formatScanChanges([cur[2]], []), null);
  assert.match(formatScansMessage(cur), /<i>High ROCE, low debt<\/i>: A/);
  assert.equal(formatScansMessage([], 'X'), 'X is in no scan right now.');
});

// ── Forensic checks ───────────────────────────────────────────────────────────

const fInput = (p: Partial<ForensicInput> = {}): ForensicInput => ({
  rows: growingCompany(), holdings: [], pledge: null, filings: [], financial: false, today: '2026-12-14', ...p,
});
const checks = (i: ForensicInput) => Object.fromEntries(forensicChecks(i).flags.map(f => [f.checkId, f.severity]));

test('a clean company has no flags', () => {
  const rows = growingCompany();
  rows[7] = { ...rows[7], statements: { ...rows[7].statements!, ytdStart: '2026-04-01', ytdEnd: '2026-09-30', ytdPat: 30 * CR, cfo: 28 * CR } };
  const r = forensicChecks(fInput({ rows }));
  assert.deepEqual(r.flags, []);
  assert.ok(r.notChecked.includes('promoter_pledge') && !r.notChecked.includes('cfo_vs_profit'));
});

test('cash flow vs profit: negative is High, under half is Medium', () => {
  const withCf = (cfo: number) => {
    const rows = growingCompany();
    rows[7] = { ...rows[7], statements: { ...rows[7].statements!, ytdStart: '2026-04-01', ytdEnd: '2026-09-30', ytdPat: 30 * CR, cfo } };
    return fInput({ rows });
  };
  assert.equal(checks(withCf(-5 * CR)).cfo_vs_profit, 'High');
  assert.equal(checks(withCf(10 * CR)).cfo_vs_profit, 'Medium');
  assert.match(forensicChecks(withCf(10 * CR)).flags[0].detail, /₹10 Cr is 33% of profit ₹30 Cr \(2026-04-01 to 2026-09-30\)/);
  assert.equal(checks(withCf(20 * CR)).cfo_vs_profit, undefined);
});

test('receivable and inventory days against a year earlier', () => {
  const rows = growingCompany();
  rows[7] = { ...rows[7], statements: { ...rows[7].statements!, receivables: 90 * CR, inventory: 45 * CR } };
  // receivables 50 Cr on 424 Cr TTM = 43 days → 90 Cr on 488 Cr = 67 days (+56%): High; inventory 34 → 34 days: no flag
  const r = checks(fInput({ rows }));
  assert.equal(r.receivable_days, 'High');
  assert.equal(r.inventory_days, undefined);
  assert.equal(checks(fInput({ rows, financial: true })).receivable_days, undefined);   // not for lenders
});

test('other income, recurring exceptionals, cash with debt, debt jump, dilution, goodwill', () => {
  const rows = growingCompany().map((r, i) => ({ ...r, otherIncome: 6 * CR, exceptional: i >= 5 ? -3 * CR : null }));
  rows[7] = { ...rows[7], debt: 80 * CR, cash: 60 * CR, shares: 1.12e8,
    statements: { ...rows[7].statements!, goodwill: 70 * CR } };
  const r = checks(fInput({ rows }));
  assert.equal(r.other_income_share, 'Medium');        // 24 of 78 Cr PBT = 31%
  assert.equal(r.recurring_exceptionals, 'Medium');    // 3 of the last 4 quarters
  assert.equal(r.cash_and_debt, 'Medium');             // 60 and 80 Cr on 200 Cr equity
  assert.equal(r.debt_jump, undefined);                // doubled, but debt/equity 0.4
  assert.equal(r.equity_dilution, 'Medium');           // +12%
  assert.equal(r.goodwill_heavy, 'Low');               // 35% of equity
});

test('pledge, promoter stake and auditor exit', () => {
  const holdings = [holding('2025-09-30', { promoter: 62 }), holding('2026-06-30'), holding('2026-09-30', { promoter: 59.5 })];
  const r = checks(fInput({
    holdings, pledge: { pctOfPromoter: 12, rising: false, asOf: '2026-12-01' },
    filings: [{ date: '2026-08-02', title: 'Resignation of Statutory Auditor' }, { date: '2026-09-01', title: 'Appointment of Secretarial Auditor' }],
  }));
  assert.equal(r.promoter_pledge, 'Medium');
  assert.equal(r.promoter_stake_fall, 'Medium');       // −2.5 pp in a year
  assert.equal(r.auditor_exit, 'High');
  assert.equal(checks(fInput({ pledge: { pctOfPromoter: 12, rising: true, asOf: '' } })).promoter_pledge, 'High');
  assert.equal(checks(fInput({ filings: [{ date: '2025-06-01', title: 'Resignation of Statutory Auditor' }] })).auditor_exit, undefined);
});

test('only new or worse flags are announced, most severe first', () => {
  const prev = [{ checkId: 'a', severity: 'Medium' as const, detail: '', periodEnd: '' }, { checkId: 'b', severity: 'High' as const, detail: '', periodEnd: '' }];
  const cur = [{ checkId: 'a', severity: 'High' as const, detail: '', periodEnd: '' }, { checkId: 'b', severity: 'High' as const, detail: '', periodEnd: '' },
    { checkId: 'c', severity: 'Low' as const, detail: '', periodEnd: '' }];
  assert.deepEqual(newOrWorse(prev, cur).map(f => f.checkId), ['a', 'c']);
  const msg = formatForensicMessage('X&Y', [{ checkId: 'auditor_exit', severity: 'High', detail: 'Resignation <of> auditor', periodEnd: '' }]);
  assert.equal(msg, '🧾 <b>X&amp;Y</b> forensic checks\n  🔴 <i>Auditor resigned</i>: Resignation &lt;of&gt; auditor');
});

// ── Announcement tags ─────────────────────────────────────────────────────────

test('announcement tags from the exchange subject and title', () => {
  assert.equal(tagFromTitle('CRISIL reaffirms long term rating at AA-', 'Credit Rating'), 'credit_rating');
  assert.equal(tagFromTitle('Intimation of revision in credit rating'), 'credit_rating');
  assert.equal(tagFromTitle('Ion Exchange bags order worth Rs 120 crore', 'Bagging/Receiving of orders/contracts'), 'order_win');
  assert.equal(tagFromTitle('Receipt of Letter of Award from NHAI'), 'order_win');
  assert.equal(tagFromTitle('Scheme of Arrangement for demerger of the API business'), 'merger_demerger');
  assert.equal(tagFromTitle('Board approves raising of funds through QIP up to Rs 500 crore'), 'fund_raising');
  assert.equal(tagFromTitle('Allotment of equity shares on preferential basis'), 'fund_raising');
  assert.equal(tagFromTitle('Allotment of equity shares under ESOP 2021', 'Allotment of Securities'), null);
  assert.equal(tagFromTitle('Resignation of Statutory Auditor'), 'auditor');
  assert.equal(tagFromTitle('Record date for interim dividend'), 'dividend_buyback');
  assert.equal(tagFromTitle('Board approves buy-back of equity shares'), 'dividend_buyback');
  assert.equal(tagFromTitle('Intimation of analyst meet', 'Analysts/Institutional Investor Meet'), null);
});

test('the digest shows the tag before the title', () => {
  assert.equal(tagPrefix('order_win'), '[Order win] ');
  assert.equal(tagPrefix('board'), '');
  assert.equal(tagPrefix(undefined), '');
  const [msg] = buildDigest({
    targetDate: '2026-12-14', companies: 1, totalScraped: 1, failures: [], newCount: 1, unclassified: [],
    processed: [{ ticker: 'IONEXCHANG', title: 'Bags order', importance: 4, isImportant: true, insights: null, filingCat: 'order_win' }],
  });
  assert.match(msg, /🟡 \[Order win\] Bags order/);
});

// ── Company overview ──────────────────────────────────────────────────────────

const OVERVIEW = {
  business: 'Makes APIs & formulations.', segments: [], revenueDrivers: [], risks: [], changedSinceLast: 'Capacity timing moved.',
  catalysts: [
    { title: 'New <plant>', detail: 'Commissions in Q4FY27', evidence: 'q', status: 'new' },
    { title: 'US exports', detail: 'Ramp-up', evidence: 'q', status: 'continuing' },
    { title: 'Old launch', detail: '', evidence: '', status: 'dropped' },
  ],
};

test('overview context carries every source and the previous page', () => {
  const ctx = overviewContext({
    quarter: 'Q2FY27', notes: { business: ['Largest maker of X'], catalysts: [{ title: 'Plant', detail: 'Q4', evidence: 'we will commission' }], risks: ['Pricing'] },
    results: '[Reported results Q2FY27]', metrics: 'ROCE 18%', filings: [{ date: '2026-11-02', title: 'Order win', summary: '₹50 Cr' }],
    previous: OVERVIEW,
  });
  for (const s of ['Largest maker of X', 'Plant: Q4 (quote: "we will commission")', 'Pricing', '[Reported results Q2FY27]',
    'ROCE 18%', '2026-11-02 Order win: ₹50 Cr', '=== Previous version of this page ===', '- US exports: Ramp-up']) {
    assert.ok(ctx.includes(s), s);
  }
  assert.ok(!ctx.includes('Old launch'));   // dropped catalysts aren't fed back
  assert.match(metricsText(computeMetrics(growingCompany())), /ROCE 39\.1%, debt\/equity 0\.10 at 2026-09-30/);
});

test('overview update message: live catalysts, dropped ones, escaped', () => {
  const msg = formatOverviewUpdate({ ticker: 'MOREPENLAB', quarter: 'Q2FY27', overview: OVERVIEW });
  assert.match(msg, /^🏢 <b>MOREPENLAB<\/b> growth catalysts after Q2FY27/);
  assert.match(msg, /<b>New &lt;plant&gt;<\/b> 🆕: Commissions in Q4FY27/);
  assert.match(msg, /Not mentioned any more: Old launch/);
  assert.match(msg, /<i>Capacity timing moved\.<\/i>/);
});

// ── Wiring ────────────────────────────────────────────────────────────────────

test('company routes need sign-in; the bot lists the new commands', () => {
  assert.equal(routeAccess('GET', '/company/profile'), 'user');
  assert.equal(routeAccess('GET', '/company/scans'), 'user');
  assert.equal(routeAccess('POST', '/company/overview/refresh'), 'user');
  for (const c of ['forensic', 'scans', 'overview']) {
    assert.ok(HELP.includes(`/${c}`));
    assert.ok(COMMANDS.some(x => x.command === c));
  }
});

test('a weak full year is flagged even when the next half-year looks different', () => {
  // Ion Exchange, NSE filings: FY26 operating cash flow −₹28 Cr on ₹143 Cr profit; H1 FY27 a loss
  const rows = growingCompany();
  rows[5] = { ...rows[5], statements: { ...rows[5].statements!, ytdStart: '2025-04-01', ytdEnd: '2026-03-31', ytdPat: 143 * CR, cfo: -28 * CR } };
  rows[7] = { ...rows[7], statements: { ...rows[7].statements!, ytdStart: '2026-04-01', ytdEnd: '2026-09-30', ytdPat: -80 * CR, cfo: 40 * CR } };
  const f = forensicChecks(fInput({ rows })).flags.find(x => x.checkId === 'cfo_vs_profit')!;
  assert.equal(f.severity, 'High');
  assert.match(f.detail, /₹-28 Cr against profit ₹143 Cr \(2025-04-01 to 2026-03-31\)/);
});
