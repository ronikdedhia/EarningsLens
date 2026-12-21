import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { routeAccess } from '../src/backend/middleware/auth';
import { buildDigest, selectEvents, sinceFor, dueBefore, sqlTime, type AlertEvent, type DigestInput } from '../src/backend/services/user-alerts-digest';
import { sendUserAlerts, type Recipient } from '../src/backend/services/user-alerts.service';
import { buildQuarterViews, summaryLines } from '../src/backend/services/financials.service';
import type { FinancialRow } from '../src/backend/services/market-store.service';

const ENV = { ...process.env };
afterEach(() => { process.env = { ...ENV }; });

const SINCE = '2026-12-19 11:00:00';
const AFTER = '2026-12-20 10:30:00';
const BEFORE = '2026-12-18 10:30:00';

function input(events: AlertEvent[], over: Partial<DigestInput> = {}): DigestInput {
  return {
    tickers: ['MOREPENLAB', 'SUNPHARMA'],
    names: new Map([['MOREPENLAB', 'Morepen Laboratories'], ['SUNPHARMA', 'Sun Pharma & Co']]),
    events, since: SINCE, frequency: 'daily',
    unsubscribeUrl: 'https://api.example.com/api/alerts/unsubscribe?token=abc',
    manageUrl: 'https://site.example.com/pipeline',
    ...over,
  };
}

function fin(periodEnd: string, quarter: string, revenue: number, pat: number): FinancialRow {
  return { ticker: 'MOREPENLAB', quarter, periodEnd, basis: 'Consolidated', revenue, otherIncome: 0, financeCosts: 0,
    depreciation: 0, exceptional: 0, pbt: pat, pat, eps: null, ebitda: null, filedAt: '', seqId: 1, sourceUrl: '' };
}

test('routeAccess: only GET /alerts/unsubscribe is public', () => {
  assert.equal(routeAccess('GET', '/alerts/unsubscribe'), 'public');
  assert.equal(routeAccess('GET', '/alerts/unsubscribe/'), 'public');
  assert.equal(routeAccess('POST', '/alerts/unsubscribe'), 'user');
  assert.equal(routeAccess('GET', '/alerts/prefs'), 'user');
  assert.equal(routeAccess('PUT', '/alerts/prefs'), 'user');
  assert.equal(routeAccess('GET', '/alerts/watchlist'), 'user');
  assert.equal(routeAccess('DELETE', '/alerts/watchlist/SUNPHARMA'), 'user');
  assert.equal(routeAccess('GET', '/alerts/unsubscribe-all'), 'user');
});

test('due and since: one email per period, first one looks one period back', () => {
  const now = new Date('2026-12-20T10:30:00Z');
  assert.equal(sqlTime(now), '2026-12-20 10:30:00');
  assert.equal(dueBefore('daily', now), '2026-12-19 14:30:00');    // 20 h, for a late GitHub start
  assert.equal(dueBefore('weekly', now), '2026-12-13 14:30:00');
  assert.equal(sinceFor({ frequency: 'daily', lastSentAt: null }, now), '2026-12-19 10:30:00');
  assert.equal(sinceFor({ frequency: 'weekly', lastSentAt: null }, now), '2026-12-13 10:30:00');
  assert.equal(sinceFor({ frequency: 'weekly', lastSentAt: SINCE }, now), SINCE);
});

test('selectEvents: the user\'s companies, new since, Medium/High flags, filings 4+', () => {
  const evs: AlertEvent[] = [
    { ticker: 'MOREPENLAB', at: AFTER, kind: 'red_flag', quarter: 'Q2FY27', flagType: 'deflected_questions', severity: 'High', evidence: 'x' },
    { ticker: 'MOREPENLAB', at: AFTER, kind: 'red_flag', quarter: 'Q2FY27', flagType: 'leadership_change', severity: 'Low', evidence: '' },
    { ticker: 'MOREPENLAB', at: BEFORE, kind: 'forensic', checkId: 'cfo_vs_profit', severity: 'High', detail: 'old' },
    { ticker: 'MOREPENLAB', at: AFTER, kind: 'forensic', checkId: 'cfo_vs_profit', severity: 'Medium', detail: 'new' },
    { ticker: 'WOCKPHARMA', at: AFTER, kind: 'forensic', checkId: 'cfo_vs_profit', severity: 'High', detail: 'not theirs' },
    { ticker: 'SUNPHARMA', at: AFTER, kind: 'filing', date: '2026-12-20', title: 'Routine', filingCat: 'other', importance: 3, summary: '', unverified: [] },
    { ticker: 'SUNPHARMA', at: AFTER, kind: 'filing', date: '2026-12-20', title: 'Acquisition', filingCat: 'acquisition', importance: 4, summary: 's', unverified: [] },
    { ticker: 'SUNPHARMA', at: AFTER, kind: 'holdings', periodEnd: '2026-09-30', alerts: [] },
    { ticker: 'SUNPHARMA', at: SINCE, kind: 'promise', quarterPromised: 'Q1FY27', resolvedInQuarter: 'Q2FY27', quote: 'q', note: '' },
  ];
  const kept = selectEvents(input(evs));
  assert.deepEqual(kept.map(e => `${e.ticker}:${e.kind}`), ['MOREPENLAB:red_flag', 'MOREPENLAB:forensic', 'SUNPHARMA:filing']);
  assert.equal((kept[1] as { detail: string }).detail, 'new');
});

test('buildDigest: nothing new → no email', () => {
  assert.equal(buildDigest(input([])), null);
  assert.equal(buildDigest(input([
    { ticker: 'MOREPENLAB', at: BEFORE, kind: 'holdings', periodEnd: '2026-09-30', alerts: ['Promoter up 1.00 pp to 40.00%'] },
  ])), null);
});

test('buildDigest: results with YoY, every section, escaped, unsubscribe link and reason', () => {
  const views = buildQuarterViews([fin('2025-09-30', 'Q2FY26', 100e7, 10e7), fin('2026-09-30', 'Q2FY27', 120e7, 15e7)]);
  const lines = summaryLines(views[1]);
  const html = buildDigest(input([
    { ticker: 'MOREPENLAB', at: AFTER, kind: 'result', quarter: 'Q2FY27', basis: 'Consolidated', lines },
    { ticker: 'MOREPENLAB', at: AFTER, kind: 'red_flag', quarter: 'Q2FY27', flagType: 'deflected_questions', severity: 'High', evidence: 'We will <b>not</b> comment' },
    { ticker: 'MOREPENLAB', at: AFTER, kind: 'forensic', checkId: 'cfo_vs_profit', severity: 'Medium', detail: 'CFO < PAT' },
    { ticker: 'SUNPHARMA', at: AFTER, kind: 'filing', date: '2026-12-20', title: 'Order <script>alert(1)</script>', filingCat: 'order_win', importance: 5, summary: 'Won a ₹500 Cr order & more', unverified: ['₹600 Cr'] },
    { ticker: 'SUNPHARMA', at: AFTER, kind: 'holdings', periodEnd: '2026-09-30', alerts: ['FII down 1.20 pp to 10.00%'] },
    { ticker: 'SUNPHARMA', at: AFTER, kind: 'promise', quarterPromised: 'Q1FY27', resolvedInQuarter: 'Q2FY27', quote: 'Margins > 20%', note: 'Came in at 17%' },
  ], { unsubscribeUrl: 'https://api.example.com/api/alerts/unsubscribe?token=a"b&c' }))!;
  assert.ok(html);
  assert.equal(html.count, 6);
  assert.match(html.subject, /6 updates on your companies: MOREPENLAB, SUNPHARMA/);
  const h = html.html;
  assert.match(h, /Revenue ₹120 Cr \(\+20\.0% YoY\)/);
  assert.match(h, /PAT ₹15 Cr \(\+50\.0% YoY\)/);
  assert.match(h, /deflected questions/);
  assert.match(h, /We will &lt;b&gt;not&lt;\/b&gt; comment/);
  assert.match(h, /CFO &lt; PAT/);
  assert.match(h, /Order &lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.ok(!h.includes('<script>'));
  assert.match(h, /Won a ₹500 Cr order &amp; more/);
  assert.match(h, /Figures not found in the filing: ₹600 Cr/);
  assert.match(h, /FII down 1\.20 pp/);
  assert.match(h, /Margins &gt; 20%/);
  assert.match(h, /Sun Pharma &amp; Co/);
  assert.match(h, /href="https:\/\/api\.example\.com\/api\/alerts\/unsubscribe\?token=a&quot;b&amp;c"/);
  assert.match(h, /href="https:\/\/site\.example\.com\/pipeline"/);
  assert.match(h, /because you turned on email alerts for your companies/);
  // filings-derived and EarningsLens analysis only: no prices or valuation
  assert.doesNotMatch(h, /P\/E|EV\/EBITDA|market cap|NIFTY|price/i);
});

test('buildDigest: caps items per company and kind', () => {
  const evs: AlertEvent[] = Array.from({ length: 8 }, (_, i) => ({
    ticker: 'MOREPENLAB', at: `2026-12-20 10:3${i}:00`, kind: 'forensic', checkId: `c${i}`, severity: 'High', detail: `d${i}`,
  }) as AlertEvent);
  const h = buildDigest(input(evs))!.html;
  assert.match(h, /and 3 more/);
  assert.match(h, /d7/);          // newest first
  assert.doesNotMatch(h, /d0\b/);
});

function recipient(userId: string, tickers: string[], lastSentAt: string | null = SINCE): Recipient {
  return { userId, email: `${userId}@example.com`, frequency: 'daily', lastSentAt, token: 'f'.repeat(64), tickers };
}

test('sendUserAlerts: skips quiet users, lists failures, marks only successful sends, respects the cap', async () => {
  process.env.BACKEND_PUBLIC_URL = 'https://api.example.com/';
  process.env.FRONTEND_URL = 'https://site.example.com';
  const now = new Date('2026-12-20T11:00:00Z');
  const events: AlertEvent[] = [
    { ticker: 'A', at: AFTER, kind: 'forensic', checkId: 'x', severity: 'High', detail: 'a' },
    { ticker: 'B', at: AFTER, kind: 'forensic', checkId: 'x', severity: 'High', detail: 'b' },
    { ticker: 'C', at: AFTER, kind: 'forensic', checkId: 'x', severity: 'High', detail: 'c' },
  ];
  const sentTo: Array<{ to: string; headers: Record<string, string> }> = [];
  const marked: Array<[string, string]> = [];
  let gatheredSince = '';
  const r = await sendUserAlerts({
    now, delayMs: 0, limit: 2,
    recipients: [recipient('u_quiet', ['Q']), recipient('u_a', ['A']), recipient('u_fail', ['B']), recipient('u_c', ['C'], null), recipient('u_over', ['A'])],
    gather: async (_tickers, since) => { gatheredSince = since; return { events, names: new Map() }; },
    send: async (to, _subject, _html, headers) => {
      if (to.startsWith('u_fail')) throw new Error('Brevo 400: bad address');
      sentTo.push({ to, headers });
    },
    markSent: async (userId, at) => { marked.push([userId, at]); },
  });
  assert.deepEqual(sentTo.map(s => s.to), ['u_a@example.com', 'u_c@example.com']);
  assert.equal(sentTo[0].headers['List-Unsubscribe'], `<https://api.example.com/api/alerts/unsubscribe?token=${'f'.repeat(64)}>`);
  assert.deepEqual(marked, [['u_a', '2026-12-20 11:00:00'], ['u_c', '2026-12-20 11:00:00']]);
  assert.equal(r.sent, 2);
  assert.equal(r.skipped, 1);
  assert.equal(r.failures.length, 1);
  assert.match(r.failures[0], /^u_fail: Brevo 400/);
  assert.ok(!r.failures[0].includes('@'));
  assert.equal(gatheredSince, '2026-12-19 11:00:00');   // the earliest of the recipients' windows
});

test('sendUserAlerts: no public backend URL → no email (the unsubscribe link must work)', async () => {
  delete process.env.BACKEND_PUBLIC_URL;
  let sends = 0;
  const r = await sendUserAlerts({
    delayMs: 0, recipients: [recipient('u_a', ['A'])],
    gather: async () => ({ events: [{ ticker: 'A', at: AFTER, kind: 'forensic', checkId: 'x', severity: 'High', detail: 'a' }], names: new Map() }),
    send: async () => { sends++; }, markSent: async () => {},
  });
  assert.equal(sends, 0);
  assert.equal(r.sent, 0);
  assert.match(r.failures[0], /BACKEND_PUBLIC_URL/);
});
