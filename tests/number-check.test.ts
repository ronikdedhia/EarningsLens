// 2026-12-15: figures in AI overviews and filing summaries are matched to their sources.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractNumbers, checkNumbers } from '../src/backend/utils/number-check';
import { withNumberCheck, formatOverviewUpdate, formatOverviewMessage } from '../src/backend/services/overview.service';

test('extractNumbers: money in crore across units, percentages, skips years and quarter labels', () => {
  const n = extractNumbers('Revenue of ₹1,250 Cr in Q2FY27, up 18.5% YoY; order book Rs 12 bn; capex ₹5 crore in 2026; 2 plants');
  assert.deepEqual(n.map(x => [x.kind, x.value]), [['money', 1250], ['percent', 18.5], ['money', 1200], ['money', 5]]);
});

test('checkNumbers: rounding and unit conversion pass, a made-up figure is flagged', () => {
  const src = 'Revenue from operations stood at ₹1,246.8 crore. EBITDA margin was 21.3%. Order book of Rs. 4,500 Cr. Capacity 1,200 MW.';
  const r = checkNumbers('Revenue ₹1,250 Cr, margin 21%, order book ₹45 bn, capacity 1,200 MW, guidance ₹2,000 Cr', src);
  assert.equal(r.checked, 5);
  assert.deepEqual(r.unverified, ['₹2,000 Cr']);
});

test('checkNumbers: a computed growth rate is flagged; a money claim does not match a percentage', () => {
  const src = 'Revenue ₹1,000 Cr last year and ₹1,200 Cr this year. Margin 20%.';
  assert.deepEqual(checkNumbers('Revenue grew 20%', src).unverified, []);                  // 20% is in the source
  assert.deepEqual(checkNumbers('Revenue grew 25%', src).unverified, ['25%']);
  assert.deepEqual(checkNumbers('Profit ₹20 Cr', 'Margin 20%').unverified, ['₹20 Cr']);
});

test('checkNumbers: a bare number in a results table confirms a crore or percent claim', () => {
  assert.deepEqual(checkNumbers('Revenue ₹1,246 Cr, margin 21.3%', 'Revenue 1,246.8\nEBITDA margin 21.3').unverified, []);
});

test('overview: unverified figures are stored and shown in Telegram', () => {
  const o = withNumberCheck({
    business: 'Makes cement with 40 MTPA capacity.', segments: [], revenueDrivers: [],
    catalysts: [{ title: 'New plant', detail: 'Adds 12 MTPA by FY28 for ₹3,000 Cr', evidence: 'we will add 12 MTPA', status: 'new' }],
    risks: [], changedSinceLast: 'First version.',
  }, 'Capacity of 40 MTPA. We will add 12 MTPA in FY28.');
  assert.equal(o.numbersChecked, 4);
  assert.deepEqual(o.unverified, ['₹3,000 Cr']);
  assert.match(formatOverviewUpdate({ ticker: 'ACC', quarter: 'Q2FY27', overview: o }), /⚠ Not found in the sources: ₹3,000 Cr/);
  assert.match(formatOverviewMessage({ ticker: 'ACC', quarter: 'Q2FY27', overview: o, sources: [], generatedAt: '' }), /⚠ Not found/);
  const clean = withNumberCheck({ ...o, catalysts: [] }, 'Capacity of 40 MTPA.');
  assert.doesNotMatch(formatOverviewUpdate({ ticker: 'ACC', quarter: 'Q2FY27', overview: clean }), /⚠/);
});
