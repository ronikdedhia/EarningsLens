// 2026-12-21: scoring for the red-flag and promise evals (eval/scoring.ts). No model or network calls.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import {
  isGrounded, jaccard, prf, addCounts, matchFlags, flagCountsByType, severityAgreement,
  matchQuotes, confusionMatrix, accuracy, falseMissed, type Flag,
} from '../eval/scoring';

const flag = (flagType: string, severity: Flag['severity'] = 'Medium', evidence = 'x'): Flag => ({ flagType, severity, evidence });

test('prf: normal case and F1', () => {
  const r = prf({ tp: 3, fp: 1, fn: 2 });
  assert.equal(r.precision, 0.75);
  assert.equal(r.recall, 0.6);
  assert.ok(Math.abs(r.f1! - 2 / 3) < 1e-9);
});

test('prf: undefined parts are null, not 0 or 1', () => {
  assert.deepEqual(prf({ tp: 0, fp: 0, fn: 0 }), { tp: 0, fp: 0, fn: 0, precision: null, recall: null, f1: null });
  // Nothing expected, something predicted: precision 0, recall undefined.
  assert.deepEqual(prf({ tp: 0, fp: 2, fn: 0 }), { tp: 0, fp: 2, fn: 0, precision: 0, recall: null, f1: null });
  // Something expected, nothing predicted: precision undefined, recall 0.
  assert.deepEqual(prf({ tp: 0, fp: 0, fn: 3 }), { tp: 0, fp: 0, fn: 3, precision: null, recall: 0, f1: null });
  // Both defined and both 0: F1 is 0, no division by zero.
  assert.equal(prf({ tp: 0, fp: 1, fn: 1 }).f1, 0);
  assert.deepEqual(addCounts({ tp: 1, fp: 2, fn: 3 }, { tp: 1, fp: 0, fn: 1 }), { tp: 2, fp: 2, fn: 4 });
});

test('isGrounded: ignores case, whitespace, curly quotes, wrapping quotes and ellipses', () => {
  const src = 'We have taken a  one-time\nprovision of ₹420 crore on a “single” account.';
  assert.ok(isGrounded('ONE-TIME provision of ₹420 crore', src));
  assert.ok(isGrounded('"provision of ₹420 crore on a "single" account…"', src));
  assert.ok(isGrounded('...one-time provision', src));
  assert.ok(!isGrounded('one-time provision of ₹520 crore', src));
  assert.ok(!isGrounded('', src));
  assert.ok(!isGrounded('  "" ', src));
});

test('jaccard: token overlap, punctuation ignored, empty strings score 0', () => {
  assert.equal(jaccard('We expect NIM of 3.4%', 'we expect nim of 3.4%'), 1);
  assert.equal(jaccard('a b c d', 'a b c e'), 3 / 5);
  // Numbers are whole tokens, so 3.4% and 3.5% differ by one token, not share a "3".
  assert.equal(jaccard('NIM of 3.4%.', 'NIM of 3.5%'), 2 / 4);
  assert.equal(jaccard('₹15,000 crore', '15,000 crore'), 1);
  assert.equal(jaccard('', ''), 0);
  assert.equal(jaccard('margin', ''), 0);
});

test('matchFlags: same type matches regardless of evidence; extra and missing types counted', () => {
  const pred = [flag('deflected_questions', 'High', 'other sentence'), flag('leadership_change')];
  const exp  = [flag('deflected_questions', 'Medium', 'labelled sentence'), flag('capex_guidance_cut')];
  const m = matchFlags(pred, exp);
  assert.deepEqual(m.matched.map(p => p.exp.flagType), ['deflected_questions']);
  assert.deepEqual(m.falsePositives.map(f => f.flagType), ['leadership_change']);
  assert.deepEqual(m.falseNegatives.map(f => f.flagType), ['capex_guidance_cut']);
  assert.deepEqual(flagCountsByType(m), {
    deflected_questions: { tp: 1, fp: 0, fn: 0 },
    leadership_change:   { tp: 0, fp: 1, fn: 0 },
    capex_guidance_cut:  { tp: 0, fp: 0, fn: 1 },
  });
});

test('matchFlags: clean item and a duplicated predicted type', () => {
  assert.deepEqual(matchFlags([], []), { matched: [], falsePositives: [], falseNegatives: [] });
  const m = matchFlags([flag('exceptional_charges'), flag('exceptional_charges')], [flag('exceptional_charges')]);
  assert.equal(m.matched.length, 1);
  assert.equal(m.falsePositives.length, 1);   // a second flag of the same type cannot match twice
});

test('severityAgreement: exact and within one level', () => {
  const pairs = [
    { pred: flag('a', 'High'), exp: flag('a', 'High') },
    { pred: flag('b', 'Medium'), exp: flag('b', 'High') },
    { pred: flag('c', 'Low'), exp: flag('c', 'High') },
    { pred: flag('d', 'Low'), exp: flag('d', 'Medium') },
  ];
  assert.deepEqual(severityAgreement(pairs), { n: 4, exact: 0.25, withinOne: 0.75 });
  assert.deepEqual(severityAgreement([]), { n: 0, exact: null, withinOne: null });
});

test('matchQuotes: fuzzy one-to-one at Jaccard >= 0.6, best pair wins', () => {
  const pred = [
    { verbatimQuote: 'we expect NIM to be in the range of 3.4% to 3.5% for the year' },   // close to e1
    { verbatimQuote: 'we expect NIM to be in the range of 3.4% to 3.5%' },                // exact e1
    { verbatimQuote: 'we will hire 3,000 freshers' },                                       // no counterpart
  ];
  const exp = [
    { quote: 'we expect NIM to be in the range of 3.4% to 3.5%' },
    { quote: 'credit costs should normalise to around 1.1% by Q4' },
  ];
  const m = matchQuotes(pred, exp);
  assert.equal(m.matched.length, 1);
  assert.equal(m.matched[0].pred, pred[1]);
  assert.equal(m.matched[0].score, 1);
  assert.deepEqual(m.falsePositives, [pred[0], pred[2]]);
  assert.deepEqual(m.falseNegatives, [exp[1]]);
});

test('matchQuotes: threshold is inclusive; below it is no match', () => {
  // 3 shared of 5 distinct tokens = 0.6
  assert.equal(matchQuotes([{ verbatimQuote: 'a b c d' }], [{ quote: 'a b c e' }]).matched.length, 1);
  // 2 shared of 4 = 0.5
  assert.equal(matchQuotes([{ verbatimQuote: 'a b c' }], [{ quote: 'a b d' }]).matched.length, 0);
  assert.deepEqual(matchQuotes([], []), { matched: [], falsePositives: [], falseNegatives: [] });
});

test('confusion matrix, accuracy and the false "missed" rate', () => {
  const m = confusionMatrix([
    { truth: 'delivered', predicted: 'delivered' },
    { truth: 'delivered', predicted: 'missed' },
    { truth: 'pending',   predicted: 'missed' },
    { truth: 'pending',   predicted: 'pending' },
    { truth: 'missed',    predicted: 'missed' },
    { truth: 'missed',    predicted: 'partial' },
  ]);
  assert.equal(m.delivered.missed, 1);
  assert.equal(m.pending.missed, 1);
  assert.equal(m.missed.partial, 1);
  assert.equal(accuracy(m), 3 / 6);
  // 2 of the 4 non-missed items were called missed; the true "missed" row doesn't count.
  assert.deepEqual(falseMissed(m), { count: 2, of: 4, rate: 0.5 });
});

test('confusion matrix: empty input', () => {
  const m = confusionMatrix([]);
  assert.equal(accuracy(m), null);
  assert.deepEqual(falseMissed(m), { count: 0, of: 0, rate: null });
  assert.deepEqual(falseMissed(confusionMatrix([{ truth: 'missed', predicted: 'missed' }])), { count: 0, of: 0, rate: null });
});

test('seed sets: every labelled quote is verbatim in its excerpt', () => {
  const read = (f: string) => fs.readFileSync(path.join(__dirname, '..', 'eval', f), 'utf8').split('\n').filter(l => l.trim()).map(l => JSON.parse(l));
  for (const it of read('redflags.jsonl')) for (const f of it.expected) assert.ok(isGrounded(f.evidence, it.excerpt), `${it.id} ${f.flagType}`);
  for (const it of read('promises-extract.jsonl')) for (const p of it.expected) assert.ok(isGrounded(p.quote, it.excerpt), `${it.id} ${p.quote}`);
  assert.ok(read('redflags.jsonl').some(it => !it.expected.length), 'red-flag set needs items with no flags');
  assert.ok(read('promises-resolve.jsonl').every(it => ['delivered', 'partial', 'missed', 'pending'].includes(it.expected_status)));
});
