// 2026-12-20: peer comparison by sector (peers.service.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSector, peerRow, quarterKey, median, isLenderSector, type PeerRow } from '../src/backend/services/peers.service';
import type { Company } from '../src/backend/services/turso.service';

const row = (ticker: string, over: Partial<PeerRow> = {}): PeerRow => ({
  ticker, name: ticker, quarter: 'Q2FY27', periodEnd: '2026-09-30', basis: 'Consolidated', stale: false,
  ttmRevenue: null, revenueYoY: null, patYoY: null, ttmEbitdaMargin: null, marginChangeBps: null, roce: null,
  debtToEquity: null, management: null, managementQuarter: null, promisesKept: null, promisesResolved: 0,
  redFlags: null, redFlagQuarter: null, ...over,
});

test('quarterKey orders fiscal quarters; median of odd and even lists', () => {
  assert.ok(quarterKey('Q4FY26') < quarterKey('Q1FY27'));
  assert.ok(quarterKey('Q2FY2027') === quarterKey('Q2FY27'));
  assert.equal(quarterKey('annual'), 0);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([]), null);
});

test('peer ranks: best is 1, ties share a rank, lower is better for debt and red flags, blanks are unranked', () => {
  const s = buildSector('Pharmaceuticals', [
    row('AAA', { roce: 20, debtToEquity: 0.5, redFlags: 2, ttmRevenue: 100e7 }),
    row('BBB', { roce: 25, debtToEquity: 0.1, redFlags: 0, ttmRevenue: 300e7 }),
    row('CCC', { roce: 20, debtToEquity: 1.2, redFlags: null, ttmRevenue: 200e7 }),
    row('DDD', { roce: null, debtToEquity: 0.3, redFlags: 1, periodEnd: '2026-06-30', quarter: 'Q1FY27' }),
  ]);
  assert.deepEqual([s.ranks.BBB.roce, s.ranks.AAA.roce, s.ranks.CCC.roce, s.ranks.DDD.roce], [1, 2, 2, null]);
  assert.deepEqual([s.ranks.BBB.debtToEquity, s.ranks.DDD.debtToEquity, s.ranks.AAA.debtToEquity, s.ranks.CCC.debtToEquity], [1, 2, 3, 4]);
  assert.deepEqual([s.ranks.BBB.redFlags, s.ranks.DDD.redFlags, s.ranks.AAA.redFlags, s.ranks.CCC.redFlags], [1, 2, 3, null]);
  assert.equal(s.medians.roce, 20);
  assert.equal(s.counts.roce, 3);
  assert.deepEqual(s.rows.map(r => r.ticker), ['BBB', 'CCC', 'AAA', 'DDD']);   // by TTM revenue, blanks last
  assert.equal(s.rows.find(r => r.ticker === 'DDD')!.stale, true);              // a quarter behind the sector
  assert.equal(s.rows.find(r => r.ticker === 'AAA')!.stale, false);
  assert.equal(s.lenders, false);
});

test('lenders: margin, ROCE and debt/equity are not compared', () => {
  assert.equal(isLenderSector('Banks'), true);
  assert.equal(isLenderSector('Non Banking Financial Company (NBFC)'), true);
  assert.equal(isLenderSector('Pharmaceuticals'), false);
  const s = buildSector('Banks', [row('HDFC', { roce: 3, debtToEquity: 8, management: 70 }), row('ICICI', { roce: 4, debtToEquity: 7, management: 80 })]);
  assert.equal(s.lenders, true);
  assert.ok(s.rows.every(r => r.roce == null && r.debtToEquity == null));
  assert.equal(s.counts.roce, 0);
  assert.equal(s.ranks.ICICI.management, 1);
});

test('peerRow: promises kept counts partial as half; no filings means blank numbers, not zeros', () => {
  const c: Company = { ticker: 'AAA', name: 'Aaa Ltd', sector: 'Pharmaceuticals', bseCode: null } as Company;
  const r = peerRow(c, [], {
    management: new Map([['AAA', { quarter: 'Q2FY27', composite: 64 }]]),
    promises: new Map([['AAA', { delivered: 2, partial: 2, missed: 1 }]]),
    redFlags: new Map([['AAA', { quarter: 'Q2FY27', count: 0 }]]),
  });
  assert.equal(r.promisesResolved, 5);
  assert.ok(Math.abs(r.promisesKept! - 60) < 1e-9);   // (2 + 1) / 5
  assert.equal(r.management, 64);
  assert.equal(r.redFlags, 0);
  assert.equal(r.ttmRevenue, null);
  assert.equal(r.roce, null);
  const none = peerRow({ ...c, ticker: 'ZZZ' } as Company, [], { management: new Map(), promises: new Map(), redFlags: new Map() });
  assert.equal(none.promisesKept, null);
  assert.equal(none.redFlags, null);
});
