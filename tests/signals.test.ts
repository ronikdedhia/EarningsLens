// 2026-12-20: the signal check (is an event type's average move more than noise?) and the
// transcript-level tone and promise events it tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blockMeans, checkHorizon, checkSignals, verdict, MIN_BLOCKS } from '../src/backend/services/signal-check.service';
import { eventId, quarterOrder, toneEvents, promiseEvents, type ToneInput } from '../src/backend/utils/transcript-events';
import type { ReactionRow } from '../src/backend/services/market-store.service';

const row = (ticker: string, baseDate: string, ret5: number | null, nifty5: number | null, label = 'High'): ReactionRow => ({
  eventType: 'red_flag', eventId: Math.floor(Math.random() * 1e9), ticker, eventDate: baseDate, label, category: '',
  baseDate, ret1: null, ret5, ret20: null, nifty1: null, nifty5, nifty20: null, complete: false,
});

/** One event per week from 2025-01-06 (a Monday), `weeks` weeks, with excess(i) in decimal. */
function weekly(weeks: number, excess: (i: number) => number, ticker = 'AAA'): ReactionRow[] {
  const out: ReactionRow[] = [];
  for (let i = 0; i < weeks; i++) {
    const d = new Date(Date.UTC(2025, 0, 6 + 7 * i)).toISOString().slice(0, 10);
    out.push(row(ticker, d, 0.01 + excess(i), 0.01));
  }
  return out;
}

test('signal check: events from one company and date count once; dates group into horizon-long blocks', () => {
  const rows = [
    row('AAA', '2025-01-06', 0.07, 0.01),   // three flags from one call: one observation, +2% on average
    row('AAA', '2025-01-06', 0.01, 0.01),
    row('AAA', '2025-01-06', 0.01, 0.01),
    row('BBB', '2025-01-07', -0.01, 0.01),  // same 7-day block, other company: -2%
    row('AAA', '2025-03-03', 0.02, 0.0),    // a later block
    row('CCC', '2025-03-03', null, 0.0),    // no 5-day return yet: ignored
  ];
  const b = blockMeans(rows, 5);
  assert.equal(b.events, 5);
  assert.equal(b.obs, 3);
  assert.equal(b.blocks.length, 2);
  assert.ok(Math.abs(b.blocks[0].mean - 0) < 1e-9);   // (+2 + -2) / 2
  assert.ok(Math.abs(b.blocks[1].mean - 2) < 1e-9);
  assert.deepEqual([b.from, b.to], ['2025-01-06', '2025-03-03']);
});

test('signal check verdicts: too few periods, signal, weak, and halves that disagree', () => {
  const half = (mean: number) => ({ blocks: 15, mean, t: 1 });
  assert.equal(verdict(MIN_BLOCKS - 1, 5, 1, half(1), half(1)), 'too_few');
  assert.equal(verdict(30, 3.2, 1, half(1), half(1)), 'signal');
  assert.equal(verdict(30, -3.2, -1, half(-1), half(-1)), 'signal');
  assert.equal(verdict(30, 2.4, 1, half(1), half(1)), 'weak');
  assert.equal(verdict(30, 3.5, 1, half(1), half(-0.2)), 'none');   // all of it in one half
  assert.equal(verdict(30, 1.5, 1, half(1), half(1)), 'none');
});

test('signal check: a steady excess is a signal, alternating noise is not, a short history is too few', () => {
  const steady = checkHorizon(weekly(40, i => (i % 2 ? 0.006 : 0.014)), 5);   // +1% a week, ±0.4%
  assert.equal(steady.blocks, 40);
  assert.ok(Math.abs(steady.meanExcess! - 1) < 1e-9);
  assert.ok(steady.t! > 3);
  assert.equal(steady.verdict, 'signal');
  assert.equal(steady.earlier.blocks + steady.later.blocks, 40);

  const noise = checkHorizon(weekly(40, i => (i % 2 ? 0.02 : -0.02)), 5);
  assert.ok(Math.abs(noise.meanExcess!) < 1e-9);
  assert.equal(noise.verdict, 'none');

  const flips = checkHorizon(weekly(40, i => (i < 20 ? 0.02 : -0.01) + (i % 2 ? 0.001 : -0.001)), 5);
  assert.equal(flips.verdict, 'none');   // positive early, negative late

  assert.equal(checkHorizon(weekly(10, () => 0.05), 5).verdict, 'too_few');
});

test('checkSignals tests every event type x label x horizon and counts the tests with enough data', () => {
  const rows = [...weekly(30, i => 0.01 + (i % 2 ? 0.002 : -0.002)), ...weekly(5, () => 0.01).map(r => ({ ...r, label: 'Low' }))];
  const c = checkSignals(rows);
  assert.deepEqual(c.buckets.map(b => b.label), ['High', 'Low']);
  assert.deepEqual(c.buckets[0].horizons.map(h => h.horizon), [1, 5, 20]);
  assert.equal(c.buckets[0].horizons[0].verdict, 'too_few');   // no 1-day returns in these rows
  assert.equal(c.tests, 1);                                     // only High at 5 days has 20+ periods
  assert.equal(c.expectedWeakByChance, 0.1);
});

test('transcript events: stable ids and fiscal-quarter order', () => {
  assert.equal(eventId('SUNPHARMA', 'Q2FY27'), eventId('SUNPHARMA', 'Q2FY27'));
  assert.notEqual(eventId('SUNPHARMA', 'Q2FY27'), eventId('SUNPHARMA', 'Q3FY27'));
  assert.ok(eventId('X', 'Q1FY25') > 0 && eventId('X', 'Q1FY25') <= 0x7fffffff);
  assert.ok(quarterOrder('Q4FY25', 2025) < quarterOrder('Q1FY26', 2026));
});

test('tone events: signed tone per call, change vs the previous call, first call is no event', () => {
  const call = (quarter: string, fy: number, pos: number, neg: number, neu: number): ToneInput[] => ([
    { ticker: 'AAA', quarter, fiscalYear: fy, filedAt: `${fy - 1}-11-0${fy - 2024} 18:30`, label: 'positive', sumScore: pos, n: pos ? 10 : 0 },
    { ticker: 'AAA', quarter, fiscalYear: fy, filedAt: `${fy - 1}-11-0${fy - 2024} 18:30`, label: 'negative', sumScore: neg, n: neg ? 10 : 0 },
    { ticker: 'AAA', quarter, fiscalYear: fy, filedAt: `${fy - 1}-11-0${fy - 2024} 18:30`, label: 'neutral', sumScore: 0, n: neu },
  ] satisfies ToneInput[]).filter(r => r.n > 0);
  // tone = (pos - neg) / chunks: Q2FY25 (8-2)/30 = 0.2, Q2FY26 (4-4)/30 = 0, Q2FY27 (4.5-4)/30 ≈ 0.017
  const evs = toneEvents([...call('Q2FY27', 2027, 4.5, 4, 10), ...call('Q2FY25', 2025, 8, 2, 10), ...call('Q2FY26', 2026, 4, 4, 10)]);
  assert.deepEqual(evs.map(e => [e.quarter, e.label]), [['Q2FY26', 'fell'], ['Q2FY27', 'flat']]);
  assert.equal(evs[0].category, '-0.20 vs Q2FY25');
  assert.equal(evs[0].id, eventId('AAA', 'Q2FY26'));
});

test('promise events: grouped per company and resolving call', () => {
  const p = (ticker: string, quarter: string, status: 'delivered' | 'partial' | 'missed') => ({ ticker, quarter, filedAt: '2026-11-03 19:00', status });
  const evs = promiseEvents([
    p('AAA', 'Q2FY27', 'missed'), p('AAA', 'Q2FY27', 'missed'), p('AAA', 'Q2FY27', 'delivered'), p('AAA', 'Q2FY27', 'partial'),
    p('BBB', 'Q2FY27', 'delivered'), p('BBB', 'Q2FY27', 'partial'),
    p('CCC', 'Q2FY27', 'missed'), p('CCC', 'Q2FY27', 'delivered'), p('CCC', 'Q2FY27', 'delivered'),
  ]);
  const by = Object.fromEntries(evs.map(e => [e.ticker, [e.label, e.category]]));
  assert.deepEqual(by.AAA, ['mostly missed', '2/4 missed']);
  assert.deepEqual(by.BBB, ['none missed', '0/2 missed']);
  assert.deepEqual(by.CCC, ['some missed', '1/3 missed']);
});
