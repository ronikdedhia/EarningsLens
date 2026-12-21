// 2026-12-20: credit-rating actions (utils/credit-rating.ts, services/ratings.service.ts).
// Every rating letter below is SYNTHETIC: written for these tests in each agency's usual wording
// and layout (pdf-parse output of a rating table: one row per line), not copied from a filing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseRatingFiling, compareRatings, gradeOf, isSubInvestmentGrade, acceptModelRatings, reactionLabel,
  type RatingAction,
} from '../src/backend/utils/credit-rating';
import { readRatingFiling, formatRatingMessage, alertWorthy, type RatingFilingInput } from '../src/backend/services/ratings.service';
import { forensicChecks, type ForensicInput } from '../src/backend/services/forensic.service';

const pick = (r: RatingAction[]) => r.map(a => ({ agency: a.agency, instrument: a.instrument, action: a.action,
  from: a.ratingFrom, to: a.ratingTo, outlook: a.outlook, direction: a.direction }));

// ── Rating scale ──────────────────────────────────────────────────────────────
test('rating scale: long-term AAA > AA+ > … > D, short-term A1+ > A1 > A2+ … > D', () => {
  assert.equal(compareRatings('CARE A+', 'CARE AA-'), 1);
  assert.equal(compareRatings('[ICRA]AA', '[ICRA]AA-'), -1);
  assert.equal(compareRatings('CRISIL BBB-', 'CRISIL BB+'), -1);
  assert.equal(compareRatings('CRISIL AAA', 'CRISIL AAA'), 0);
  assert.equal(compareRatings('CARE A1', 'CARE A1+'), 1);
  assert.equal(compareRatings('IND A2+', 'IND A3+'), -1);
  assert.equal(compareRatings('IND A4', 'IND D'), -1);
  assert.equal(compareRatings('IND BB', 'IND D'), -1);
  assert.equal(compareRatings('CARE AA', 'CARE A1+'), null, 'long vs short term is not comparable');
  assert.equal(compareRatings(null, 'CARE AA'), null);
  assert.equal(gradeOf('[ICRA]AA- (CE)'), 'AA-');
  assert.equal(gradeOf('CRISIL A1+'), 'A1+');
  assert.equal(gradeOf('ACUITE BBB+'), 'BBB+');
  assert.equal(isSubInvestmentGrade('BWR BB+'), true);
  assert.equal(isSubInvestmentGrade('BWR BBB-'), false);
  assert.equal(isSubInvestmentGrade('CARE D'), true);
  assert.equal(isSubInvestmentGrade('CARE A4'), false);
});

// ── One snippet per agency (all synthetic) ────────────────────────────────────
test('CARE: table with reaffirmed and assigned rows, commercial paper', () => {
  const text = `CARE Ratings Limited
Ratings
Facilities/Instruments Amount (₹ crore) Rating Rating Action
Long Term Bank Facilities 450.00 CARE AA-; Stable Reaffirmed
Short Term Bank Facilities 120.00 CARE A1+ Reaffirmed
Commercial Paper 100.00 CARE A1+ Assigned
Details of instruments/facilities in Annexure-1.
Annexure-2: Rating history for the last three years
1 Fund-based - LT-Term Loan LT 450.00 CARE AA-; Stable 1)CARE A+; Stable (05-Oct-25)`;
  assert.deepEqual(pick(parseRatingFiling('Credit Rating', text)), [
    { agency: 'CARE', instrument: 'Long-term bank facilities', action: 'reaffirmed', from: null, to: 'CARE AA-', outlook: 'Stable', direction: 0 },
    { agency: 'CARE', instrument: 'Short-term bank facilities', action: 'reaffirmed', from: null, to: 'CARE A1+', outlook: null, direction: 0 },
    { agency: 'CARE', instrument: 'Commercial paper', action: 'assigned', from: null, to: 'CARE A1+', outlook: null, direction: 0 },
  ]);
});

test('CARE: placed on rating watch with negative implications', () => {
  const text = `Facilities Amount (₹ crore) Rating Rating Action
Long Term Bank Facilities 300.00 CARE AA; Rating Watch with Negative Implications Placed on Rating Watch with Negative Implications`;
  const [r] = parseRatingFiling('Credit Rating', text);
  assert.equal(r.action, 'watch_negative');
  assert.equal(r.direction, -1);
  assert.equal(r.ratingTo, 'CARE AA');
});

test('CARE: a withdrawal written without a rating', () => {
  const text = `Pursuant to Regulation 30, we inform you that CARE Ratings Limited has withdrawn the rating.
Non-Convertible Debentures 0.00 - Withdrawn`;
  const [r] = parseRatingFiling('Credit Rating', text);
  assert.equal(r.action, 'withdrawn');
  assert.equal(r.agency, 'CARE');
  assert.equal(r.ratingTo, null);
});

test('CARE: one cell per line (pdf-parse of a wrapped table), revised = downgraded by the grades', () => {
  const text = `We wish to inform you that CARE Ratings Limited has revised the ratings of the Company as under:
Facilities
Amount
(Rs. crore)
Ratings
Rating Action
Long Term Bank
Facilities
450.00
CARE A; Negative
Revised from CARE A+; Stable
Short Term Bank
Facilities
100.00
CARE A1
Revised from CARE A1+
Kindly take the same on record.`;
  assert.deepEqual(pick(parseRatingFiling('Credit Rating', text)), [
    { agency: 'CARE', instrument: 'Long-term bank facilities', action: 'downgraded', from: 'CARE A+', to: 'CARE A', outlook: 'Negative', direction: -1 },
    { agency: 'CARE', instrument: 'Short-term bank facilities', action: 'downgraded', from: 'CARE A1+', to: 'CARE A1', outlook: null, direction: -1 },
  ]);
});

test('ICRA: watch with developing implications does not spill onto the next rating', () => {
  const text = 'ICRA has placed the long-term rating of [ICRA]AA on Rating Watch with Developing Implications and reaffirmed the short-term rating at [ICRA]A1+.';
  assert.deepEqual(parseRatingFiling('Credit Rating', text).map(r => r.action), ['watch_developing', 'reaffirmed']);
});

test('ICRA: sentence upgrade from → to, short-term reaffirmed in the same sentence', () => {
  const text = 'ICRA has upgraded the long-term rating of the Company from [ICRA]A+ (Stable) to [ICRA]AA- (Stable) and reaffirmed the short-term rating at [ICRA]A1+.';
  assert.deepEqual(pick(parseRatingFiling('Intimation of Credit Rating', text)), [
    { agency: 'ICRA', instrument: 'Long-term bank facilities', action: 'upgraded', from: '[ICRA]A+', to: '[ICRA]AA-', outlook: 'Stable', direction: 1 },
    { agency: 'ICRA', instrument: 'Short-term bank facilities', action: 'reaffirmed', from: null, to: '[ICRA]A1+', outlook: null, direction: 0 },
  ]);
});

test('ICRA: table rows with en dashes, upgrade derived from the grades', () => {
  const text = `Instrument Previous Rated Amount (Rs. crore) Current Rated Amount (Rs. crore) Rating Action
Long-term – Fund-based – Term loan 500.00 650.00 [ICRA]AA– (Stable); revised from [ICRA]A+ (Stable)
Short-term – Non-fund based 100.00 100.00 [ICRA]A1+; reaffirmed`;
  assert.deepEqual(pick(parseRatingFiling('Credit Rating', text)), [
    { agency: 'ICRA', instrument: 'Long-term bank facilities', action: 'upgraded', from: '[ICRA]A+', to: '[ICRA]AA-', outlook: 'Stable', direction: 1 },
    { agency: 'ICRA', instrument: 'Short-term bank facilities', action: 'reaffirmed', from: null, to: '[ICRA]A1+', outlook: null, direction: 0 },
  ]);
});

test('CRISIL: "Upgraded from" in brackets after the new rating; outlook revision', () => {
  const up = `Total Bank Loan Facilities Rated Rs.1200 Crore
Long Term Rating CRISIL AA/Stable (Upgraded from 'CRISIL AA-/Positive')
Short Term Rating CRISIL A1+ (Reaffirmed)`;
  assert.deepEqual(pick(parseRatingFiling('Credit Rating', up)), [
    { agency: 'CRISIL', instrument: 'Long-term bank facilities', action: 'upgraded', from: 'CRISIL AA-', to: 'CRISIL AA', outlook: 'Stable', direction: 1 },
    { agency: 'CRISIL', instrument: 'Short-term bank facilities', action: 'reaffirmed', from: null, to: 'CRISIL A1+', outlook: null, direction: 0 },
  ]);
  const outlook = `Long Term Rating Crisil A+/Positive (Outlook revised from 'Stable'; Rating Reaffirmed)`;
  const [r] = parseRatingFiling('Credit Rating', outlook);
  assert.equal(r.action, 'outlook_changed');
  assert.equal(r.outlook, 'Positive');
  assert.equal(r.direction, 1);
  assert.equal(r.ratingTo, 'Crisil A+');
});

test('India Ratings: "to … from …" sentence, outlook in the next sentence, Ind AS is not a rating', () => {
  const text = `India Ratings and Research (Ind-Ra) has downgraded XYZ Limited's Long-Term Issuer Rating to 'IND A' from 'IND A+'. The Outlook is Negative.
The company prepares its accounts under Ind AS.`;
  assert.deepEqual(pick(parseRatingFiling('Credit Rating', text)), [
    { agency: 'India Ratings', instrument: 'Issuer rating', action: 'downgraded', from: 'IND A+', to: 'IND A', outlook: 'Negative', direction: -1 },
  ]);
  const watch = parseRatingFiling('Credit Rating', 'Bank loans INR 500 crore IND AA-/Rating Watch Negative Placed on Rating Watch Negative');
  assert.equal(watch[0].action, 'watch_negative');
});

test('Acuité: "read as" repeats are ignored; the document-level action and outlook apply', () => {
  const text = `Acuité has reaffirmed its long-term rating of 'ACUITE A' (read as ACUITE A) and its short-term rating of 'ACUITE A1' (read as ACUITE A one) on the Rs.250.00 Cr. bank facilities of ABC Limited. The outlook is 'Stable'.`;
  assert.deepEqual(pick(parseRatingFiling('Credit Rating', text)), [
    { agency: 'Acuité', instrument: 'Long-term bank facilities', action: 'reaffirmed', from: null, to: 'ACUITE A', outlook: 'Stable', direction: 0 },
    { agency: 'Acuité', instrument: 'Short-term bank facilities', action: 'reaffirmed', from: null, to: 'ACUITE A1', outlook: null, direction: 0 },
  ]);
});

test('Brickwork: downgrade with a negative outlook', () => {
  const text = 'Bank Loan Facilities 85.00 BWR BBB-/Negative Downgraded from BWR BBB/Stable';
  assert.deepEqual(pick(parseRatingFiling('Credit Rating', text)), [
    { agency: 'Brickwork', instrument: 'Long-term bank facilities', action: 'downgraded', from: 'BWR BBB', to: 'BWR BBB-', outlook: 'Negative', direction: -1 },
  ]);
});

test('Infomerics: assigned and withdrawn rows; words in brackets are not ratings', () => {
  const text = `Facility Amount (Rs. crore) Ratings Rating Action
Long Term Bank Facilities 50.00 IVR BBB+/ Stable (IVR Triple B Plus with Stable Outlook) Assigned
Proposed Long Term Bank Facilities 10.00 IVR BBB/ Stable Withdrawn`;
  assert.deepEqual(pick(parseRatingFiling('Credit Rating', text)), [
    { agency: 'Infomerics', instrument: 'Long-term bank facilities', action: 'assigned', from: null, to: 'IVR BBB+', outlook: 'Stable', direction: 0 },
    { agency: 'Infomerics', instrument: 'Long-term bank facilities', action: 'withdrawn', from: null, to: 'IVR BBB', outlook: 'Stable', direction: 0 },
  ]);
});

test('NCDs reaffirmed, read from the title alone', () => {
  const [r] = parseRatingFiling('CRISIL reaffirms CRISIL AA+/Stable on Non-Convertible Debentures', '');
  assert.equal(r.action, 'reaffirmed');
  assert.equal(r.ratingTo, 'CRISIL AA+');
});

test('a filing with no agency-prefixed rating gives nothing (the model may try)', () => {
  assert.deepEqual(parseRatingFiling('Credit Rating', 'Please find enclosed the letter received from the rating agency.'), []);
});

test('reaction labels', () => {
  assert.equal(reactionLabel('upgraded', 1), 'upgrade');
  assert.equal(reactionLabel('reaffirmed', 0), 'reaffirm');
  assert.equal(reactionLabel('watch_negative', -1), 'watch_negative');
  assert.equal(reactionLabel('outlook_changed', -1), 'outlook_down');
});

// ── Model fallback ────────────────────────────────────────────────────────────
const SCANNED = 'Rating letter. The rating committee has revised the rating of the bank facilities to "AA-" from "A+" with a Stable outlook. CareEdge Ratings.';

test('model ratings must appear verbatim in the PDF text, or they are discarded', () => {
  const r = acceptModelRatings([
    { agency: 'CareEdge', instrument: 'Bank facilities', action: 'revised', ratingFrom: 'A+', ratingTo: 'AA-', outlook: 'Stable', evidence: 'revised the rating of the bank facilities to "AA-" from "A+"' },
    { agency: 'CARE', instrument: 'NCD', action: 'upgraded', ratingFrom: null, ratingTo: 'CARE AA+', outlook: null, evidence: '' },   // not in the text
    { agency: 'CARE', instrument: 'NCD', action: 'reaffirmed', ratingFrom: 'BBB', ratingTo: 'AA-', outlook: null, evidence: '' },   // from not in the text
  ], SCANNED);
  assert.equal(r.length, 1);
  assert.equal(r[0].action, 'upgraded');
  assert.equal(r[0].direction, 1);
  assert.equal(r[0].agency, 'CARE');
  assert.match(r[0].evidence, /revised the rating/);
});

const filing = (p: Partial<RatingFilingInput> = {}): RatingFilingInput => ({
  id: 1, ticker: 'ABC', title: 'Credit Rating', pdfUrl: 'https://example.invalid/a.pdf', textContent: '', tier: 'covered', ...p,
});

test('readRatingFiling: rules first; no model call when they find a rating', async () => {
  let calls = 0;
  const r = await readRatingFiling(filing(), { calls: 0, cap: 5 }, {
    fetchText: async () => 'Long Term Bank Facilities 450.00 CARE AA-; Stable Reaffirmed',
    extract: async () => { calls++; return []; },
  });
  assert.equal(calls, 0);
  assert.equal(r.method, 'rule');
  assert.equal(r.actions.length, 1);
  assert.equal(r.done, true);
});

test('readRatingFiling: model only when rules find nothing, within the per-run cap, never for listed', async () => {
  let calls = 0;
  const deps = {
    fetchText: async () => SCANNED,
    extract: async () => { calls++; return [{ agency: 'CARE', instrument: 'Bank facilities', action: 'upgraded', ratingFrom: 'A+', ratingTo: 'AA-', outlook: 'Stable', evidence: '' }]; },
  };
  const budget = { calls: 0, cap: 1 };
  const a = await readRatingFiling(filing(), budget, deps);
  assert.equal(a.method, 'model');
  assert.equal(a.actions[0].ratingTo, 'AA-');
  const b = await readRatingFiling(filing({ id: 2 }), budget, deps);   // cap reached
  assert.equal(b.actions.length, 0);
  assert.equal(b.done, false, 'left for a later run');
  const c = await readRatingFiling(filing({ id: 3, tier: 'listed' }), { calls: 0, cap: 5 }, deps);
  assert.equal(c.actions.length, 0);
  assert.equal(calls, 1);
});

test('readRatingFiling: a PDF that cannot be fetched is retried later', async () => {
  const r = await readRatingFiling(filing(), { calls: 0, cap: 5 }, { fetchText: async () => { throw new Error('403'); }, extract: async () => [] });
  assert.equal(r.done, false);
});

// ── Alerts and forensic flag ──────────────────────────────────────────────────
const stored = (p: Partial<RatingAction> & { ratedAt?: string }) => ({
  ticker: 'ABC', agency: 'CARE' as const, instrument: 'Long-term bank facilities', action: 'downgraded' as const,
  ratingFrom: 'CARE AA-', ratingTo: 'CARE A+', outlook: 'Negative' as const, direction: -1 as const, evidence: '',
  ratedAt: '2026-11-02 18:10:00', method: 'rule' as const, ...p,
});

test('Telegram: upgrades, downgrades and negative watch only, not reaffirmations', () => {
  assert.equal(alertWorthy(stored({})), true);
  assert.equal(alertWorthy(stored({ action: 'upgraded', direction: 1 })), true);
  assert.equal(alertWorthy(stored({ action: 'watch_negative' })), true);
  assert.equal(alertWorthy(stored({ action: 'reaffirmed', direction: 0 })), false);
  assert.equal(alertWorthy(stored({ action: 'watch_positive', direction: 1 })), false);
  const msg = formatRatingMessage([stored({})])!;
  assert.match(msg, /<b>ABC<\/b> CARE downgraded Long-term bank facilities: CARE AA- → CARE A\+ \(Negative\)/);
  assert.equal(formatRatingMessage([]), null);
});

test('forensic: downgrade or negative watch in the last 12 months is flagged', () => {
  const base: ForensicInput = { rows: [], holdings: [], pledge: null, filings: [], financial: false, today: '2026-12-20' };
  const flag = (i: ForensicInput) => forensicChecks(i).flags.find(f => f.checkId === 'rating_downgrade');
  assert.equal(flag(base), undefined);
  assert.ok(forensicChecks(base).notChecked.includes('rating_downgrade'), 'no ratings loaded = not checked');
  assert.equal(flag({ ...base, ratings: [stored({ action: 'reaffirmed', direction: 0 })] }), undefined);
  assert.equal(flag({ ...base, ratings: [stored({ ratedAt: '2025-10-01' })] }), undefined, 'older than 12 months');
  const f = flag({ ...base, ratings: [stored({})] })!;
  assert.equal(f.severity, 'Medium');
  assert.match(f.detail, /CARE downgraded Long-term bank facilities CARE AA- → CARE A\+ \(2026-11-02\)/);
  assert.equal(flag({ ...base, ratings: [stored({ ratingTo: 'CARE BB+' })] })!.severity, 'High', 'below investment grade');
  assert.equal(flag({ ...base, ratings: [stored({ action: 'watch_negative', ratingFrom: null, ratingTo: 'CARE AA' })] })!.severity, 'Medium');
});
