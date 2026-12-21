import { checkNumbers } from './number-check';

// 2026-12-20: investor / earnings presentations. Companies file the deck they show on the call as
// an announcement ("Investor Presentation", "Earnings Presentation"); it often has segment revenue,
// volumes and other operating KPIs, and explicit guidance, that the call itself skips. These are the
// pure parts: which filings are decks, which quarter a deck is about, what the model reads, and
// which of its facts the PDF backs (presentations.service.ts does the I/O).

// Filing categories (FILING_CATEGORIES) a deck is filed under
const DECK_CATEGORIES = new Set(['investor_meet', 'press_release', 'earnings']);
// NSE's exchange subjects for decks and analyst meets
const DECK_SUBJECT = /presentation|analysts?\s*\/?\s*institutional|investors?\s+meet|con\.?\s*call/i;
// Same subjects, but not the deck itself
const NOT_A_DECK = /\b(?:transcripts?|audio|recordings?|video|webcast|link|schedule|postal ballot)\b|intimation of (?:analyst|investor)/i;

/** True for a filing that is the presentation deck itself (title must say "presentation"). */
export function isPresentationFiling(title: string, exchangeCategory: string, filingCat: string): boolean {
  if (!/\bpresentation\b/i.test(title) || NOT_A_DECK.test(title)) return false;
  return DECK_CATEGORIES.has(filingCat) || DECK_SUBJECT.test(exchangeCategory);
}

const MONTH_Q: Record<string, [number, number]> = { jun: [1, 1], sep: [2, 1], dec: [3, 1], mar: [4, 0] };

/**
 * The quarter a deck reports, from "Q2 FY27", "Q2FY2027", "2QFY27", "Q4 & FY26" or "quarter ended
 * September 30, 2026", in the title first, then the first pages. Null when it doesn't say.
 */
export function inferQuarter(title: string, firstPages = ''): string | null {
  for (const text of [title, firstPages.slice(0, 4000)]) {
    const q = text.match(/\b(?:Q([1-4])|([1-4])Q)\s*(?:[-'’]|\s*(?:&|and)\s*)?\s*FY\s*'?(\d{4}|\d{2})\b/i);
    if (q) return `Q${q[1] ?? q[2]}FY${q[3].slice(-2)}`;
    const e = text.match(/quarter\s+(?:and\s+\w+\s+(?:months?\s+)?)?end(?:ed|ing)\s+(?:on\s+)?(?:(\d{1,2})(?:st|nd|rd|th)?\s+)?(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?,?\s*(?:\d{1,2}(?:st|nd|rd|th)?)?,?\s*(\d{4})/i);
    if (e) {
      const hit = MONTH_Q[e[2].toLowerCase()];
      if (hit) return `Q${hit[0]}FY${String(+e[3] + hit[1]).slice(-2)}`;
    }
  }
  return null;
}

const DISCLAIMER = /safe\s+harbou?r|disclaimer|forward[- ]looking\s+statements/i;

/**
 * What the model reads: each page marked "[Page n]", skipping near-empty pages and the disclaimer,
 * up to `maxChars` (the main model's per-minute token limit is the constraint).
 */
export function presentationContext(pages: string[], maxChars = 20000): string {
  const parts: string[] = [];
  let used = 0;
  pages.forEach((raw, i) => {
    const t = raw.replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();
    if (t.length < 40 || DISCLAIMER.test(t.slice(0, 200))) return;
    const part = `[Page ${i + 1}]\n${t}\n`;
    if (used + part.length > maxChars) return;
    parts.push(part);
    used += part.length;
  });
  return parts.join('\n');
}

// ── Checking the model's facts against the PDF ────────────────────────────────
export type FactKind = 'guidance' | 'segment' | 'kpi';

export interface RawPresentationFacts {
  guidance: Array<{ metric: string; target: string; timeframe: string; quote: string; page: number | null }>;
  segments: Array<{ name: string; value: string; unit: string; period: string; quote: string; page: number | null }>;
  kpis:     Array<{ name: string; value: string; unit: string; period: string; quote: string; page: number | null }>;
}

export interface PresentationFact {
  kind:       FactKind;
  name:       string;   // guidance: the metric
  value:      string;   // guidance: the target
  unit:       string;
  period:     string;   // guidance: the timeframe
  quote:      string;
  page:       number | null;
  verified:   boolean;
  unverified: string[]; // figures not found on the page (or in the deck)
}

const norm = (s: string) => s.toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[\u2010-\u2015\u2212]/g, '-').replace(/\s+/g, ' ').trim();
const CAPS: Record<FactKind, number> = { guidance: 10, segment: 20, kpi: 20 };

/**
 * Keeps the facts the deck backs. A fact's quote is looked up in the pages (which also corrects
 * the page number); its figures (the target, or value + unit) are checked with number-check
 * against that page, or the whole deck when the quote isn't found. verified = quote found and
 * every figure matched. A fact with neither a quote found nor a matched figure is dropped; the
 * rest are kept, unverified ones flagged, as overviews do.
 */
export function verifyPresentationFacts(raw: RawPresentationFacts, pages: string[]): PresentationFact[] {
  const normPages = pages.map(norm);
  const whole = pages.join('\n');
  const items: Array<Omit<PresentationFact, 'verified' | 'unverified'>> = [
    ...raw.guidance.map(g => ({ kind: 'guidance' as const, name: g.metric, value: g.target, unit: '', period: g.timeframe, quote: g.quote, page: g.page })),
    ...raw.segments.map(s => ({ kind: 'segment' as const, name: s.name, value: s.value, unit: s.unit, period: s.period, quote: s.quote, page: s.page })),
    ...raw.kpis.map(k => ({ kind: 'kpi' as const, name: k.name, value: k.value, unit: k.unit, period: k.period, quote: k.quote, page: k.page })),
  ];
  const out: PresentationFact[] = [];
  const seen = new Set<string>();
  const count: Record<FactKind, number> = { guidance: 0, segment: 0, kpi: 0 };
  for (const f of items) {
    const name = f.name.trim().slice(0, 120), value = f.value.trim().slice(0, 120), quote = f.quote.trim().slice(0, 300);
    if (!name || (f.kind !== 'guidance' && !value) || (f.kind === 'guidance' && !quote)) continue;
    const q = norm(quote);
    const found = q.length >= 8 ? normPages.findIndex(p => p.includes(q)) : -1;
    const claimed = f.page != null && Number.isFinite(f.page) && f.page >= 1 && f.page <= pages.length ? Math.round(f.page) : null;
    const claim = f.kind === 'guidance' ? value : `${value} ${f.unit}`;
    const check = checkNumbers(claim, found >= 0 ? pages[found] : whole);
    if (found < 0 && (check.checked === 0 || check.unverified.length > 0)) continue;
    const key = `${f.kind}|${norm(name)}|${norm(f.period)}|${norm(value)}`;
    if (seen.has(key) || count[f.kind] >= CAPS[f.kind]) continue;
    seen.add(key);
    count[f.kind]++;
    out.push({
      kind: f.kind, name, value, unit: f.unit.trim().slice(0, 40), period: f.period.trim().slice(0, 60), quote,
      page: found >= 0 ? found + 1 : claimed, verified: found >= 0 && check.unverified.length === 0, unverified: check.unverified,
    });
  }
  return out;
}
