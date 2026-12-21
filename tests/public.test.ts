import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { routeAccess } from '../src/backend/middleware/auth';
import {
  buildPublicCompanyPage, truncateQuote, isPublicEligible, takeToken, clientKey, QUOTE_MAX,
  type PublicPageInput, type Bucket,
} from '../src/backend/services/public.service';
import { publicRouter } from '../src/backend/routes/public.route';

// 2026-12-20: public company pages (/c/<ticker>)

const ENV = { ...process.env };
afterEach(() => { process.env = { ...ENV }; });

// Keys and sentinel values that must never reach a public page: NSE prices and anything
// computed from them. Every input row below carries some of them.
const EXCHANGE_KEY = /valuation|^pe$|peRatio|marketCap|mcap|^close$|price|reaction|nifty|sma\d*|high52w|low52w|fromHighPct|evEbitda|^ev$|percentile|return/i;
const SENTINEL = 987654.321;

const priceJunk = {
  valuation: { pe: SENTINEL, marketCap: SENTINEL, evEbitda: SENTINEL }, pe: SENTINEL, marketCap: SENTINEL,
  close: SENTINEL, price: SENTINEL, reaction: { stock: SENTINEL, nifty: SENTINEL }, nifty: SENTINEL,
  sma50: SENTINEL, sma200: SENTINEL, high52w: SENTINEL, fromHighPct: SENTINEL, priceReaction1d: SENTINEL,
};

function input(): PublicPageInput {
  const long = 'Management said demand stayed strong across segments '.repeat(20);
  return {
    company: { ticker: 'ABC', name: 'ABC Ltd', sector: 'Pharma', ...priceJunk } as PublicPageInput['company'],
    overview: {
      ticker: 'ABC', quarter: 'Q2FY27', sources: ['x'], generatedAt: '2026-12-01T00:00:00Z',
      overview: {
        business: 'Makes generics.', segments: [{ name: 'US', detail: 'Half of revenue', ...priceJunk } as never],
        revenueDrivers: ['volume'], risks: ['pricing'], changedSinceLast: 'First version.',
        catalysts: [
          { title: 'New plant', detail: 'Starts FY28', evidence: long, status: 'new', ...priceJunk } as never,
          { title: 'Old idea', detail: 'gone', evidence: 'q', status: 'dropped' },
        ],
        unverified: ['₹12 Cr'], numbersChecked: 4,
        ...priceJunk,
      } as never,
      ...priceJunk,
    } as never,
    redFlags: [
      { id: 1, ticker: 'ABC', quarter: 'Q1FY27', flagType: 'old', severity: 'Low', evidence: 'old', detectedAt: '', ...priceJunk } as never,
      { id: 2, ticker: 'ABC', quarter: 'Q2FY27', flagType: 'Deflection', severity: 'High', evidence: long, detectedAt: '', ...priceJunk } as never,
    ],
    promises: [{
      id: 1, ticker: 'ABC', quarterPromised: 'Q1FY27', speaker: 'CFO', category: 'Margin', verbatimQuote: long,
      timeframe: 'FY27', confidenceScore: 4, directLanguage: true, status: 'delivered', resolutionNote: 'n',
      resolvedInQuarter: 'Q2FY27', createdAt: '', ...priceJunk,
    } as never],
    management: [
      { id: 2, ticker: 'ABC', quarter: 'Q2FY27', composite: 71, confidence: 1, transparency: 1, followThrough: 1, summary: 's', hedgeWords: [], prevPromises: [], deliveryNote: '', createdAt: '', ...priceJunk } as never,
      { id: 1, ticker: 'ABC', quarter: 'Q4FY26', composite: 64, confidence: 1, transparency: 1, followThrough: 1, summary: 's', hedgeWords: [], prevPromises: [], deliveryNote: '', createdAt: '', ...priceJunk } as never,
    ],
    financials: [
      { ticker: 'ABC', quarter: 'Q2FY27', periodEnd: '2026-09-30', basis: 'Standalone', revenue: 1, otherIncome: 0, financeCosts: 0, depreciation: 0, exceptional: 0, pbt: 0, pat: 0, eps: 0, ebitda: 0, filedAt: '2026-11-10 18:00', seqId: 1, sourceUrl: 'https://nsearchives.nseindia.com/s.xml', ...priceJunk } as never,
      { ticker: 'ABC', quarter: 'Q2FY27', periodEnd: '2026-09-30', basis: 'Consolidated', revenue: 1e9, otherIncome: 1, financeCosts: 1, depreciation: 1, exceptional: 0, pbt: 1, pat: 2e8, eps: 4.5, ebitda: 3e8, shares: 1e7, debt: 5, cash: 6, filedAt: '2026-11-10 18:00', seqId: 2, sourceUrl: 'https://nsearchives.nseindia.com/c.xml', ...priceJunk } as never,
    ],
    shareholding: [{
      ticker: 'ABC', periodEnd: '2026-09-30', promoter: 55.1, fii: 10, dii: 12, mf: 8, publicPct: 22.9,
      totalShares: 1e7, shareholders: 50000, holders: [{ name: 'Some Fund', category: 'MF', pct: 2 }], filedAt: '', recordId: 'r1', ...priceJunk,
    } as never],
    transcripts: [{ quarter: 'Q2FY27', pdfUrl: 'https://nsearchives.nseindia.com/t.pdf', ...priceJunk } as never, { quarter: 'Q1FY27', pdfUrl: 'javascript:alert(1)' }],
  };
}

function allKeys(v: unknown, out: string[] = []): string[] {
  if (Array.isArray(v)) v.forEach(x => allKeys(x, out));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { out.push(k); allKeys(x, out); }
  return out;
}

test('public page contains no exchange-data fields even when every input row has them', () => {
  const page = buildPublicCompanyPage(input());
  const leaked = allKeys(page).filter(k => EXCHANGE_KEY.test(k));
  assert.deepEqual(leaked, []);
  assert.ok(!JSON.stringify(page).includes(String(SENTINEL)), 'a price-derived value reached the page');
  // nor internal columns that aren't on the allowlist
  for (const k of ['id', 'seqId', 'shares', 'debt', 'cash', 'holders', 'shareholders', 'totalShares', 'recordId',
    'speaker', 'resolutionNote', 'hedgeWords', 'summary', 'confidence', 'otherIncome', 'pbt', 'sourceUrl', 'pdfUrl']) {
    assert.ok(!allKeys(page).includes(k), `${k} leaked`);
  }
});

test('public page: latest red-flag quarter, truncated quotes, consolidated basis, safe links', () => {
  const page = buildPublicCompanyPage(input());
  assert.equal(page.redFlags?.quarter, 'Q2FY27');
  assert.deepEqual(page.redFlags?.flags.map(f => f.type), ['Deflection']);
  for (const q of [page.redFlags!.flags[0].quote, page.promises[0].quote, page.overview!.catalysts[0].quote]) {
    assert.ok(q.length <= QUOTE_MAX, `quote of ${q.length} chars`);
    assert.ok(q.endsWith('…'));
  }
  assert.deepEqual(page.overview!.catalysts.map(c => c.title), ['New plant']);   // dropped catalyst left out
  assert.deepEqual(page.overview!.unverifiedFigures, ['₹12 Cr']);
  assert.deepEqual(page.financials, [{ quarter: 'Q2FY27', periodEnd: '2026-09-30', basis: 'Consolidated', filedAt: '2026-11-10', revenue: 1e9, ebitda: 3e8, pat: 2e8, eps: 4.5 }]);
  assert.deepEqual(page.shareholding, [{ quarter: 'Q2FY27', periodEnd: '2026-09-30', promoter: 55.1, fii: 10, dii: 12, mf: 8, publicPct: 22.9 }]);
  assert.deepEqual(page.management.map(m => m.quarter), ['Q4FY26', 'Q2FY27']);
  assert.deepEqual(page.promises[0], { quarter: 'Q1FY27', category: 'Margin', quote: page.promises[0].quote, status: 'delivered' });
  assert.deepEqual(page.sources.map(s => s.url), ['https://nsearchives.nseindia.com/t.pdf', 'https://nsearchives.nseindia.com/c.xml']);
});

test('public page with no analysis yet', () => {
  const page = buildPublicCompanyPage({ ...input(), overview: null, redFlags: [], promises: [], management: [] });
  assert.equal(page.overview, null);
  assert.equal(page.redFlags, null);
});

test('truncateQuote', () => {
  assert.equal(truncateQuote('  short   quote '), 'short quote');
  assert.equal(truncateQuote(null), '');
  const t = truncateQuote('word '.repeat(100), 50);
  assert.ok(t.length <= 50 && t.endsWith('word…'));
  assert.equal(truncateQuote('x'.repeat(400)).length, QUOTE_MAX);
});

test('isPublicEligible: deep tier with an analysed call only', () => {
  assert.equal(isPublicEligible({ tier: 'deep' }, 1), true);
  assert.equal(isPublicEligible({ tier: 'deep' }, 0), false);
  assert.equal(isPublicEligible({ tier: 'covered' }, 3), false);
  assert.equal(isPublicEligible({ tier: 'listed' }, 3), false);
  assert.equal(isPublicEligible(null, 3), false);
});

test('takeToken: burst up to capacity, then refill over time, per key', () => {
  const b = new Map<string, Bucket>();
  for (let i = 0; i < 3; i++) assert.equal(takeToken(b, 'a', 0, 3, 1), true);
  assert.equal(takeToken(b, 'a', 0, 3, 1), false);
  assert.equal(takeToken(b, 'b', 0, 3, 1), true);           // other IPs unaffected
  assert.equal(takeToken(b, 'a', 999, 3, 1), false);        // not yet a whole token
  assert.equal(takeToken(b, 'a', 1000, 3, 1), true);
  assert.equal(takeToken(b, 'a', 1000, 3, 1), false);
  assert.equal(takeToken(b, 'a', 60_000, 3, 1), true);      // capped at capacity
  assert.equal(takeToken(b, 'a', 60_000, 3, 1), true);
  assert.equal(takeToken(b, 'a', 60_000, 3, 1), true);
  assert.equal(takeToken(b, 'a', 60_000, 3, 1), false);
});

test('clientKey: last X-Forwarded-For hop (not client-spoofable), else socket', () => {
  assert.equal(clientKey('1.1.1.1, 2.2.2.2', '9.9.9.9'), '2.2.2.2');
  assert.equal(clientKey(['1.1.1.1', '3.3.3.3'], undefined), '3.3.3.3');
  assert.equal(clientKey(undefined, '9.9.9.9'), '9.9.9.9');
  assert.equal(clientKey('', undefined), 'unknown');
});

test('routeAccess: only the two public page paths are public', () => {
  assert.equal(routeAccess('GET', '/public/company/ABC'), 'public');
  assert.equal(routeAccess('GET', '/public/companies'), 'public');
  assert.equal(routeAccess('POST', '/public/company/ABC'), 'user');
  assert.equal(routeAccess('GET', '/public/company/ABC/extra'), 'user');
  assert.equal(routeAccess('GET', '/public/other'), 'user');
  assert.equal(routeAccess('GET', '/company/profile'), 'user');
});

async function withServer(fn: (base: string) => Promise<void>) {
  const app = express();
  app.use('/api/public', publicRouter);
  const server = app.listen(0);
  try {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/public`);
  } finally {
    server.close();
  }
}

test('public routes are 404 when PUBLIC_PAGES is not 1', async () => {
  delete process.env.PUBLIC_PAGES;
  await withServer(async base => {
    assert.equal((await fetch(`${base}/companies`)).status, 404);
    assert.equal((await fetch(`${base}/company/ABC`)).status, 404);
  });
});

test('public routes are rate limited per IP', async () => {
  process.env.PUBLIC_PAGES = '1';
  await withServer(async base => {
    // An invalid ticker is a 404 without touching the database; it still spends a token
    const statuses: number[] = [];
    for (let i = 0; i < 70; i++) statuses.push((await fetch(`${base}/company/not!valid`, { headers: { 'x-forwarded-for': '203.0.113.7' } })).status);
    assert.equal(statuses[0], 404);
    assert.equal(statuses.at(-1), 429);
    // a different client still gets through
    assert.equal((await fetch(`${base}/company/not!valid`, { headers: { 'x-forwarded-for': '203.0.113.8' } })).status, 404);
  });
});

// ── Frontend: meta description, sitemap, robots ───────────────────────────────

test('metaDescription: overview text cut near 155 chars, fallback without an overview', async () => {
  const { metaDescription } = await import('../src/frontend/public-pages');
  const long = { name: 'ABC Ltd', ticker: 'ABC', overview: { business: 'ABC makes generic medicines for the US and Indian markets. '.repeat(5) } as never };
  const d = metaDescription(long);
  assert.ok(d.length <= 155 && d.endsWith('…'), d);
  assert.match(metaDescription({ name: 'ABC Ltd', ticker: 'ABC', overview: null }), /^ABC Ltd \(ABC\): quarterly results/);
});

test('robots and sitemap: minimal when off, /c/ pages when on', async () => {
  const realFetch = globalThis.fetch;
  const robots = (await import('../src/app/robots')).default;
  const sitemap = (await import('../src/app/sitemap')).default;
  try {
    let calls = 0;
    globalThis.fetch = (async () => { calls++; return new Response(JSON.stringify({ tickers: ['ABC', 'M&M'] })); }) as typeof fetch;
    delete process.env.NEXT_PUBLIC_PUBLIC_PAGES;
    assert.deepEqual(robots(), { rules: { userAgent: '*', allow: '/' } });
    assert.deepEqual((await sitemap()).map(e => e.url), ['https://earnings-lens.vercel.app/']);
    assert.equal(calls, 0, 'no backend call while off');

    process.env.NEXT_PUBLIC_PUBLIC_PAGES = '1';
    const r = robots();
    const rules = r.rules as { allow: string[]; disallow: string[] };
    assert.ok(rules.allow.includes('/c/'));
    for (const p of ['/research', '/company', '/scorecard', '/market', '/pipeline']) assert.ok(rules.disallow.includes(p), p);
    assert.ok(!rules.disallow.some(p => '/c/ABC'.startsWith(p)), 'a disallow rule blocks /c/');
    assert.equal(r.sitemap, 'https://earnings-lens.vercel.app/sitemap.xml');
    assert.deepEqual((await sitemap()).map(e => e.url),
      ['https://earnings-lens.vercel.app/', 'https://earnings-lens.vercel.app/c/ABC', 'https://earnings-lens.vercel.app/c/M%26M']);

    globalThis.fetch = (async () => { throw new Error('down'); }) as typeof fetch;
    assert.deepEqual((await sitemap()).map(e => e.url), ['https://earnings-lens.vercel.app/']);
  } finally {
    globalThis.fetch = realFetch;
  }
});
