import type { FILING_CATEGORIES } from '../schemas';

export type FilingCategory = typeof FILING_CATEGORIES[number];

// 2026-12-14: announcement tags. NSE and BSE file these under recognisable subjects
// ("Credit Rating", "Bagging/Receiving of orders/contracts", "Scheme of Arrangement"), so a
// rule on the exchange category + title tags them more reliably than a model reading the same
// line. The model's category is used when no rule matches. Order matters: first match wins.
const RULES: Array<[RegExp, FilingCategory]> = [
  [/credit rating|\brating(s)? (assigned|reaffirmed|revised|upgraded|downgraded|withdrawn)|\b(crisil|icra|care ratings|india ratings|acuite|brickwork|infomerics)\b/i, 'credit_rating'],
  [/\bauditor/i, 'auditor'],
  [/\b(demerger|de-merger|amalgamation|scheme of arrangement|merger)\b/i, 'merger_demerger'],
  [/bagging|receiving of orders?|\border (win|wins|received|inflow)\b|letter of (award|intent)|\bwork orders?\b|\bpurchase orders?\b|\bcontract(s)? (awarded|received|won)\b/i, 'order_win'],
  [/\bbuy-?back\b|\bdividend\b/i, 'dividend_buyback'],
];
// Fund raising, but not employee stock allotments (routine) filed under the same heading
const FUND_RAISING = /\bqip\b|qualified institution|preferential (issue|allotment)|rights issue|fund ?rais|raising of funds|\bwarrants\b|non-convertible debentures|\bncds?\b|commercial paper|issue of (equity|shares|securities)|allotment of (equity|securities)/i;
const EMPLOYEE_STOCK = /\besop|\besos|\besps|employee stock|stock option/i;

/** The tag the exchange subject and title make obvious, or null (let the model decide). */
export function tagFromTitle(title: string, exchangeCategory = ''): FilingCategory | null {
  const text = `${exchangeCategory} ${title}`;
  for (const [re, cat] of RULES) if (re.test(text)) return cat;
  if (FUND_RAISING.test(text) && !EMPLOYEE_STOCK.test(text)) return 'fund_raising';
  return null;
}

export const TAG_LABELS: Partial<Record<FilingCategory, string>> = {
  fund_raising:     'Fund raising',
  merger_demerger:  'Merger/demerger',
  credit_rating:    'Credit rating',
  order_win:        'Order win',
  auditor:          'Auditor',
  dividend_buyback: 'Dividend/buyback',
  acquisition:      'Acquisition',
  management_change:'Management change',
};
