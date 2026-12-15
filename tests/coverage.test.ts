// 2026-12-15: coverage plan (tiers, market-wide feeds, usage counters) and the new views
// (Results Tracker, Market, Relative Performance, Most Scan Matched, Saturday digest).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseBhavcopy, parseEquityList, csvLine, normName, datePieces } from '../src/backend/services/market-feeds.service';
import { bySymbol, pledgeRowsBySymbol } from '../src/backend/services/signals.service';
import { ruleClassify } from '../src/backend/utils/filing-tags';
import { wantsSummary } from '../src/backend/graphs/daily-filings.graph';
import { buildDigest } from '../src/backend/services/filings-digest';
import { diff, snapshot, countNse, countLlm, tokensFromResult, formatStep } from '../src/backend/services/usage.service';
import { mapLimit } from '../src/backend/utils/concurrency';
import {
  periodReturn, adjustedCloses, relativePerformance, marketSnapshot, resultsTable, seasonQuarter, mostMatched,
} from '../src/backend/services/market-views.service';
import { formatWeekly, type WeeklyData } from '../src/backend/services/weekly.service';
import { quarterFromPeriodEnd } from '../src/backend/services/financials.service';
import { routeAccess } from '../src/backend/middleware/auth';
import { HELP, COMMANDS } from '../src/backend/services/bot.service';
import type { Company } from '../src/backend/services/turso.service';
import type { DailyBar } from '../src/backend/services/nse.service';
import type { FinancialRow } from '../src/backend/services/market-store.service';

const co = (ticker: string, sector = 'IT', p: Partial<Company> = {}): Company =>
  ({ ticker, name: `${ticker} Ltd`, sector, bseCode: null, tier: 'listed', watch: false, ...p });

/** n daily bars ending 2026-12-11 with a constant daily move `r` (and an optional 1:2 split on day k). */
function bars(n: number, r: number, split?: number): DailyBar[] {
  const out: DailyBar[] = [];
  let close = 100;
  const end = Date.parse('2026-12-11T00:00:00Z');
  for (let i = 0; i < n; i++) {
    const prev = close;
    close = prev * (1 + r);
    let c = close, pc = prev;
    if (split != null && i >= split) { c = close / 2; pc = (i === split ? prev / 2 : prev / 2); }
    out.push({ date: new Date(end - (n - 1 - i) * 86_400_000).toISOString().slice(0, 10), close: c, prevClose: pc });
  }
  return out;
}

// ── Feeds ─────────────────────────────────────────────────────────────────────

test('bhavcopy: main-board series only, NSE previous close kept', () => {
  const csv = [
    'SYMBOL, SERIES, DATE1, PREV_CLOSE, OPEN_PRICE, HIGH_PRICE, LOW_PRICE, LAST_PRICE, CLOSE_PRICE, AVG_PRICE, TTL_TRD_QNTY, TURNOVER_LACS, NO_OF_TRADES, DELIV_QTY, DELIV_PER',
    '20MICRONS, EQ, 11-Dec-2026, 174.25, 175.60, 175.60, 170.50, 174.00, 172.71, 172.62, 28001, 48.34, 1458, 15726, 56.16',
    '21STCENMGM, BE, 11-Dec-2026, 47.90, 48.37, 49.45, 45.51, 49.45, 46.55, 46.89, 5744, 2.69, 104, -, -',
    'SOMEBOND, N1, 11-Dec-2026, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 5, 0.05, 1, -, -',
  ].join('\n');
  const rows = parseBhavcopy(csv);
  assert.deepEqual(rows.map(r => r.symbol), ['20MICRONS', '21STCENMGM']);
  assert.deepEqual({ ...rows[0] }, { symbol: '20MICRONS', series: 'EQ', date: '2026-12-11', prevClose: 174.25, open: 175.6, high: 175.6,
    low: 170.5, close: 172.71, volume: 28001, turnoverLacs: 48.34, deliveryPct: 56.16 });
  assert.equal(rows[1].deliveryPct, null);
});

test('equity list: quoted names, listing dates; names normalise for the pledge list', () => {
  const csv = 'SYMBOL,NAME OF COMPANY, SERIES, DATE OF LISTING, PAID UP VALUE, MARKET LOT, ISIN NUMBER, FACE VALUE\n' +
    '20MICRONS,20 Microns Limited,EQ,06-OCT-2008,5,1,INE144J01027,5\n"ABC","Foo, Bar & Co. Ltd.",BE,01-JAN-2020,10,1,INE000,10\n';
  assert.deepEqual(parseEquityList(csv), [
    { symbol: '20MICRONS', name: '20 Microns Limited', series: 'EQ', listedOn: '2008-10-06', isin: 'INE144J01027' },
    { symbol: 'ABC', name: 'Foo, Bar & Co. Ltd.', series: 'BE', listedOn: '2020-01-01', isin: 'INE000' },
  ]);
  assert.deepEqual(csvLine('a,"b, c",d'), ['a', 'b, c', 'd']);
  assert.equal(normName('20 MICRONS LTD.'), normName('20 Microns Limited'));
  const rows = [{ comName: '20 Microns Limited', shp: '30-Sep-2026' }, { comName: 'Unknown Co', shp: '' }];
  const m = pledgeRowsBySymbol(rows, new Map([[normName('20 MICRONS LTD'), '20MICRONS']]), new Set(['20MICRONS']));
  assert.deepEqual([...m.keys()], ['20MICRONS']);
});

test('date pieces cover the range without gaps', () => {
  assert.deepEqual(datePieces('2026-12-01', '2026-12-15', 7), [['2026-12-01', '2026-12-07'], ['2026-12-08', '2026-12-14'], ['2026-12-15', '2026-12-15']]);
  assert.deepEqual(datePieces('2026-12-01', '2026-12-01', 30), [['2026-12-01', '2026-12-01']]);
  const g = bySymbol([{ s: 'tcs' }, { s: 'INFY' }, { s: 'X' }], 's', new Set(['TCS', 'INFY']));
  assert.deepEqual([...g.keys()], ['TCS', 'INFY']);
});

// ── Filings at scale ──────────────────────────────────────────────────────────

test('rules place the common filings; the rest go to the model', () => {
  assert.deepEqual(ruleClassify('Closure of Trading Window', 'Trading Window'), { category: 'other', importance: 1 });
  assert.deepEqual(ruleClassify('Copy of Newspaper Publication', 'Newspaper Publication'), { category: 'other', importance: 1 });
  assert.deepEqual(ruleClassify('Outcome of Board Meeting: Un-audited Financial Results for Q2', 'Outcome of Board Meeting'), { category: 'earnings', importance: 5 });
  assert.deepEqual(ruleClassify('Resignation of Statutory Auditor'), { category: 'auditor', importance: 5 });
  assert.deepEqual(ruleClassify('Bags order worth Rs 120 crore', 'Bagging/Receiving of orders/contracts'), { category: 'order_win', importance: 4 });
  assert.equal(ruleClassify('Update on the proposed sale of stake', 'General Updates'), null);
  assert.equal(wantsSummary('deep', 3), true);
  assert.equal(wantsSummary('covered', 3), false);
  assert.equal(wantsSummary('covered', 4), true);
  assert.equal(wantsSummary('listed', 5), false);
  assert.equal(wantsSummary(undefined, 3), true);   // rows from before tiers existed
});

test('the digest counts unwatched filings instead of listing them', () => {
  const [msg] = buildDigest({ targetDate: '2026-12-15', companies: 500, totalScraped: 40, failures: [], newCount: 1, unclassified: [],
    processed: [{ ticker: 'MOREPENLAB', title: 'Results', importance: 5, isImportant: true, insights: null }], others: 37 });
  assert.match(msg, /\+37 filings from other tracked companies/);
  assert.match(msg, /MOREPENLAB/);
});

// ── Usage counters ────────────────────────────────────────────────────────────

test('usage counters and the step summary', async () => {
  const before = snapshot();
  countNse('api'); countNse('api'); countNse('archive');
  countLlm('main', 1200); countLlm('fast', 300);
  const d = diff(before);
  assert.deepEqual(d, { nseApi: 2, nseArchive: 1, llmCalls: { main: 1, fast: 1 }, llmTokens: { main: 1200, fast: 300 } });
  assert.equal(formatStep({ step: 'filings', seconds: 41.6, usage: d, companies: 500 }), 'filings 42s nse 2+1 llm 2/1.5k (500 co)');
  assert.equal(tokensFromResult({ llmOutput: { tokenUsage: { totalTokens: 812 } } }), 812);
  assert.equal(tokensFromResult({ generations: [[{ message: { usage_metadata: { total_tokens: 90 } } }]] }), 90);
  assert.equal(tokensFromResult({}), 0);
  let inFlight = 0, peak = 0;
  const out = await mapLimit([1, 2, 3, 4, 5, 6], 2, async x => {
    inFlight++; peak = Math.max(peak, inFlight);
    await new Promise(r => setTimeout(r, 5));
    inFlight--;
    return x * 10;
  });
  assert.deepEqual(out, [10, 20, 30, 40, 50, 60]);
  assert.equal(peak, 2);
});

// ── Views ─────────────────────────────────────────────────────────────────────

test('returns compound NSE adjusted closes, so a split is not a crash', () => {
  const b = bars(10, 0.01, 5);
  assert.ok(Math.abs((periodReturn(b, 10) as number) - (1.01 ** 10 - 1)) < 1e-9);
  assert.equal(periodReturn(b, 11), null);
  const adj = adjustedCloses(b);
  assert.ok(Math.abs(adj[9] / adj[0] - 1.01 ** 9) < 1e-9);   // smooth through the split
});

test('relative performance: stocks and equal-weight sectors vs the index', () => {
  const companies = [co('A', 'IT'), co('B', 'IT'), co('C', 'Banks'), co('OLD', 'IT')];
  const px = new Map<string, DailyBar[]>([['A', bars(260, 0.002)], ['B', bars(260, 0)], ['C', bars(260, -0.001)],
    ['OLD', bars(260, 0).map(b => ({ ...b, date: '2026-10-01' }))]]);
  const r = relativePerformance(companies, px, bars(260, 0.001));
  assert.deepEqual(r.stocks.map(s => s.ticker), ['A', 'B', 'C']);   // OLD: stale prices, left out
  const a = r.stocks[0];
  assert.ok(Math.abs((a.excess['1W'] as number) - ((1.002 ** 5 - 1) - (1.001 ** 5 - 1))) < 1e-12);
  const it = r.sectors.find(s => s.sector === 'IT')!;
  assert.equal(it.stocks, 2);
  assert.ok(Math.abs((it.ret['1M'] as number) - ((1.002 ** 21 - 1) + 0) / 2) < 1e-12);
  assert.equal(r.sectors[0].sector, 'IT');   // sorted by 3-month excess
});

test('market snapshot: breadth, movers, 52-week highs and lows', () => {
  const up = bars(260, 0.001), down = bars(260, -0.001), flat = bars(260, 0);
  const companies = [co('UP'), co('DOWN', 'Banks'), co('FLAT', 'Banks'), co('NOTRADE')];
  const px = new Map([['UP', up], ['DOWN', down], ['FLAT', flat], ['NOTRADE', up.slice(0, -1)]]);
  const m = marketSnapshot(companies, px, new Map([['NIFTY 50', up]]));
  assert.equal(m.asOf, '2026-12-11');
  assert.deepEqual(m.breadth, { advances: 1, declines: 1, unchanged: 1, highs: 1, lows: 1 });
  assert.equal(m.gainers[0].ticker, 'UP');
  assert.equal(m.losers[0].ticker, 'DOWN');
  assert.equal(m.highs[0].ticker, 'UP');
  assert.equal(m.lows[0].ticker, 'DOWN');
  assert.equal(m.covered, 3);
});

function fin(ticker: string, periodEnd: string, p: Partial<FinancialRow> = {}): FinancialRow {
  return { ticker, quarter: quarterFromPeriodEnd(periodEnd)!, periodEnd, basis: 'Consolidated', revenue: 100, otherIncome: 0, financeCosts: 0,
    depreciation: 0, exceptional: null, pbt: 15, pat: 10, eps: 1, ebitda: 20, filedAt: `${periodEnd}T18:00`, seqId: 1, sourceUrl: '', ...p };
}

test('results tracker: same-basis YoY, margin change and reaction; the season is the busiest recent quarter', () => {
  const rows = [
    fin('A', '2026-09-30', { revenue: 120, pat: 15, ebitda: 30, filedAt: '2026-11-10 17:00' }),
    fin('A', '2025-09-30', { revenue: 100, pat: 10, ebitda: 20 }),
    fin('B', '2026-09-30', { basis: 'Standalone', revenue: 90, pat: 5, filedAt: '2026-11-12 11:00' }),
    fin('B', '2025-09-30', { basis: 'Standalone', revenue: 100, pat: -2 }),
    fin('B', '2025-09-30', { revenue: 999 }),   // consolidated year-ago: must not be used for a standalone quarter
  ];
  const companies = new Map([['A', co('A')], ['B', co('B')]]);
  const t = resultsTable('2026-09-30', rows, companies, new Map(), []);
  const a = t.find(r => r.ticker === 'A')!, b = t.find(r => r.ticker === 'B')!;
  assert.ok(Math.abs((a.revenueYoY as number) - 20) < 1e-9);
  assert.ok(Math.abs((a.patYoY as number) - 50) < 1e-9);
  assert.ok(Math.abs((a.marginBps as number) - 500) < 1e-9);   // 25% vs 20%
  assert.ok(Math.abs((b.revenueYoY as number) + 10) < 1e-9);
  assert.equal(b.patYoY, null);                                // from a loss
  assert.equal(t[0].ticker, 'B');                              // latest filing first
  assert.equal(seasonQuarter(rows, '2026-12-15'), '2026-09-30');
});

test('most scan matched counts scans per company', () => {
  const m = mostMatched([{ scan: 'quality', ticker: 'A' }, { scan: 'promoter_buying', ticker: 'A' }, { scan: 'quality', ticker: 'B' }],
    new Map([['A', co('A')], ['B', co('B')]]));
  assert.deepEqual(m.map(x => [x.ticker, x.count]), [['A', 2], ['B', 1]]);
  assert.deepEqual(m[0].fundamental, ['High ROCE, low debt']);
  assert.deepEqual(m[0].holdings, ['Promoter buying']);
});

// ── Saturday digest ───────────────────────────────────────────────────────────

test('weekly digest: watched companies listed, the rest counted and the extremes named', () => {
  const result = (ticker: string, patYoY: number) => ({ ticker, name: ticker, sector: 'IT', quarter: 'Q2FY27', basis: 'Consolidated',
    filedAt: '2026-12-10', revenue: 1, revenueYoY: 10, pat: 1, patYoY, marginBps: 0, react1d: 0.012, react5d: null });
  const d: WeeklyData = {
    weekTo: '2026-12-19', index: { name: 'NIFTY 500', week: 0.0123 },
    results: [result('MINE', 25), ...['A', 'B', 'C', 'D', 'E', 'F', 'G'].map((t, i) => result(t, i * 10 - 20))],
    scans: [{ scan: 'quality', ticker: 'MINE', event: 'entered', detail: '' }, { scan: 'deleveraging', ticker: 'X', event: 'entered', detail: '' },
      { scan: 'deleveraging', ticker: 'Y', event: 'entered', detail: '' }, { scan: 'high_growth', ticker: 'Z', event: 'left', detail: '' }],
    flags: [{ ticker: 'Q', checkId: 'auditor_exit', severity: 'High', detail: 'Resignation of Statutory Auditor' }],
    holdings: [{ ticker: 'MINE', periodEnd: '2026-09-30', alerts: ['Promoter up 1.00 pp to 61.00%'] },
      { ticker: 'P', periodEnd: '2026-09-30', alerts: ['Promoter down 2.00 pp to 50.00%'] }],
    watched: new Set(['MINE']), coverage: '🗂 <b>Coverage</b>: 500 companies',
  };
  const msg = formatWeekly(d);
  assert.match(msg, /^🗓 <b>Week to 19 Dec<\/b> · NIFTY 500 \+1\.2%/);
  assert.match(msg, /<b>Results<\/b> · 8 reported\n  MINE Q2FY27: revenue \+10%, PAT \+25%, next day \+1\.2% vs NIFTY/);
  assert.match(msg, /Best: G \+40%, F \+30%, E \+20%/);
  assert.match(msg, /Worst: A -20%, B -10%, C \+0%/);
  assert.match(msg, /<b>Scans<\/b> · 3 entries, 1 exits\n  ✅ MINE entered <i>High ROCE, low debt<\/i>\n  Most new entries: Cutting debt 2/);
  assert.match(msg, /High elsewhere: Q \(Auditor resigned\)/);
  assert.match(msg, /MINE: Promoter up 1\.00 pp/);
  assert.match(msg, /Promoter moves elsewhere: P/);
  assert.ok(msg.endsWith('🗂 <b>Coverage</b>: 500 companies'));
  const quiet = formatWeekly({ ...d, results: [], scans: [], flags: [], holdings: [] });
  assert.match(quiet, /A quiet week/);
});

test('new routes need sign-in; the bot has the coverage commands', () => {
  for (const p of ['/views/market', '/views/relative', '/views/results', '/views/most-matched', '/views/coverage']) {
    assert.equal(routeAccess('GET', p), 'user');
  }
  for (const c of ['watch', 'unwatch', 'add', 'coverage']) {
    assert.ok(COMMANDS.some(x => x.command === c), c);
    assert.ok(HELP.includes(`/${c}`), c);
  }
});

test('equity list fallback: symbols from the price file, names from filings, EQ preferred', async () => {
  const { equitiesFromFeeds } = await import('../src/backend/services/market-feeds.service');
  const row = (symbol: string, series: string) => ({ symbol, series, date: '2026-12-11', prevClose: 1, open: 1, high: 1, low: 1, close: 1, volume: 1, turnoverLacs: 1, deliveryPct: null });
  const out = equitiesFromFeeds([row('ABC', 'BE'), row('ABC', 'EQ'), row('XYZ', 'BZ')], new Map([['ABC', 'Abc Industries Limited']]));
  assert.deepEqual(out.map(e => [e.symbol, e.name, e.series]), [['ABC', 'Abc Industries Limited', 'EQ'], ['XYZ', 'XYZ', 'BZ']]);
});
