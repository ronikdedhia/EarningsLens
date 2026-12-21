// 2026-12-20: investor presentations (utils/presentations.ts, services/presentations.service.ts).
// The deck pages below are SYNTHETIC, written for these tests; no model or network is used.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isPresentationFiling, inferQuarter, presentationContext, verifyPresentationFacts, type RawPresentationFacts,
} from '../src/backend/utils/presentations';
import { readPresentation, presentationBriefLines, type LatestPresentation } from '../src/backend/services/presentations.service';

test('presentation filings: decks yes, schedules / transcripts / recordings no', () => {
  assert.equal(isPresentationFiling('Investor Presentation', 'Investor Presentation', 'investor_meet'), true);
  assert.equal(isPresentationFiling('Earnings Presentation for Q2 FY27', 'General Updates', 'earnings'), true);
  assert.equal(isPresentationFiling('Presentation', 'Analysts/Institutional Investor Meet/Con. Call Updates', 'other'), true);
  assert.equal(isPresentationFiling('Presentation made to analysts', 'Updates', 'press_release'), true);
  assert.equal(isPresentationFiling('Intimation of schedule of analyst meet and presentation', 'Analysts/Institutional Investor Meet/Con. Call Updates', 'investor_meet'), false);
  assert.equal(isPresentationFiling('Transcript of earnings call and presentation', 'Analysts/Institutional Investor Meet/Con. Call Updates', 'investor_meet'), false);
  assert.equal(isPresentationFiling('Audio recording of the investor presentation', 'Investor Presentation', 'investor_meet'), false);
  assert.equal(isPresentationFiling('Outcome of Board Meeting', 'Outcome of Board Meeting', 'earnings'), false);
  assert.equal(isPresentationFiling('Presentation of the scheme of arrangement', 'Scheme of Arrangement', 'merger_demerger'), false);
});

test('inferQuarter: labels in the title, then the cover slide', () => {
  assert.equal(inferQuarter('Investor Presentation Q2 FY27'), 'Q2FY27');
  assert.equal(inferQuarter('Earnings Presentation Q3FY2027'), 'Q3FY27');
  assert.equal(inferQuarter('2QFY27 Earnings Update'), 'Q2FY27');
  assert.equal(inferQuarter('Q4 & FY26 Results Presentation'), 'Q4FY26');
  assert.equal(inferQuarter('Investor Presentation', 'Results for the quarter ended September 30, 2026'), 'Q2FY27');
  assert.equal(inferQuarter('Investor Presentation', 'Performance for the quarter ended 31st March 2027'), 'Q4FY27');
  assert.equal(inferQuarter('Investor Presentation', 'Company overview and strategy'), null);
});

const PAGES = [
  'ABC Industries Limited\nInvestor Presentation\nQ2 FY27',
  'Safe Harbour\nThis presentation may contain forward-looking statements which involve risks and uncertainties.',
  'Segment performance Q2FY27\nSpecialty Chemicals revenue ₹1,250 Cr, up 18% YoY\nAgro revenue ₹430 Cr',
  'Operating highlights\nCapacity utilisation 82%\nVolumes 1,42,000 MT in Q2FY27',
  'Outlook\nWe expect revenue growth of 15-18% in FY27\nEBITDA margin to stay at 20-22% over the medium term',
];

test('presentationContext marks pages and skips near-empty and safe-harbour slides', () => {
  const c = presentationContext(PAGES);
  assert.match(c, /\[Page 3\]\nSegment performance/);
  assert.doesNotMatch(c, /Safe Harbour/);
  assert.doesNotMatch(presentationContext(['Thank you', ...PAGES]), /\[Page 1\]/, 'under 40 characters');
  assert.ok(presentationContext(PAGES, 120).length <= 120);
});

const RAW: RawPresentationFacts = {
  guidance: [
    { metric: 'Revenue growth', target: '15-18%', timeframe: 'FY27', quote: 'We expect revenue growth of 15-18% in FY27', page: 5 },
    { metric: 'EBITDA margin', target: '25%', timeframe: 'medium term', quote: 'EBITDA margin to stay at 20-22% over the medium term', page: 5 },   // target not in the deck
    { metric: 'Capex', target: '₹500 Cr', timeframe: 'FY28', quote: 'Capex of ₹500 Cr planned for FY28', page: 5 },   // invented
  ],
  segments: [
    { name: 'Specialty Chemicals – Revenue', value: '1,250', unit: '₹ Cr', period: 'Q2FY27', quote: 'Specialty Chemicals revenue ₹1,250 Cr, up 18% YoY', page: 2 },   // wrong page
    { name: 'Agro – Revenue', value: '430', unit: 'Cr', period: 'Q2FY27', quote: 'Agro revenue Rs 430 crore', page: 3 },   // quote reworded, figure on the deck
  ],
  kpis: [
    { name: 'Capacity utilisation', value: '82', unit: '%', period: 'Q2FY27', quote: 'Capacity utilisation 82%', page: 4 },
    { name: 'Volumes', value: '1,60,000', unit: 'MT', period: 'Q2FY27', quote: 'Volumes 1,60,000 MT', page: 4 },   // wrong figure, quote not found
  ],
};

test('verifyPresentationFacts: quotes located, figures checked, unsupported facts dropped', () => {
  const facts = verifyPresentationFacts(RAW, PAGES);
  const by = Object.fromEntries(facts.map(f => [f.name, f]));
  assert.equal(by['Revenue growth'].verified, true);
  assert.equal(by['Revenue growth'].page, 5);
  assert.equal(by['EBITDA margin'].verified, false, 'quote found but 25% is not in the deck');
  assert.deepEqual(by['EBITDA margin'].unverified, ['25%']);
  assert.equal(by['Capex'], undefined, 'neither the quote nor the figure is in the deck');
  assert.equal(by['Specialty Chemicals – Revenue'].page, 3, 'page corrected from where the quote is');
  assert.equal(by['Specialty Chemicals – Revenue'].verified, true);
  assert.equal(by['Agro – Revenue'].verified, false, 'figure found, quote not verbatim: kept, flagged');
  assert.equal(by['Agro – Revenue'].page, 3, 'the claimed page is kept when the quote is not found');
  assert.equal(by['Capacity utilisation'].verified, true);
  assert.equal(by['Volumes'], undefined);
});

test('readPresentation: one model call with the page-marked deck; no call for a deck without text', async () => {
  let seen = '';
  const r = await readPresentation({ id: 1, ticker: 'ABC', title: 'Investor Presentation', pdfUrl: 'x', filedAt: '2026-11-05 17:00:00' }, {
    fetchPages: async () => PAGES,
    extract: async ctx => { seen = ctx; return RAW; },
  });
  assert.match(seen, /\[Page 5\]/);
  assert.equal(r.quarter, 'Q2FY27');
  assert.equal(r.modelCalled, true);
  assert.equal(r.facts.length, 5);
  let called = false;
  const scanned = await readPresentation({ id: 2, ticker: 'ABC', title: 'Investor Presentation', pdfUrl: 'x', filedAt: '' }, {
    fetchPages: async () => ['', ' ', ''], extract: async () => { called = true; return RAW; },
  });
  assert.equal(called, false);
  assert.equal(scanned.facts.length, 0);
});

test('results-day brief lines: recent deck guidance only, unverified marked', () => {
  const p: LatestPresentation = { filingId: 1, title: 'Investor Presentation', pdfUrl: 'x', filedAt: '2026-11-05 17:00:00', quarter: 'Q2FY27',
    facts: verifyPresentationFacts(RAW, PAGES) };
  const lines = presentationBriefLines(p, '2027-01-20');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /<b>Revenue growth<\/b>: 15-18% \(FY27\) p\.5$/);
  assert.match(lines[1], /EBITDA margin.*⚠ not verified/);
  assert.deepEqual(presentationBriefLines(p, '2027-06-01'), [], 'older than 120 days');
  assert.deepEqual(presentationBriefLines(null, '2027-01-20'), []);
});
