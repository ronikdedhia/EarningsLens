// 2026-12-15: every figure the AI writes is checked against the text it was given. A number in an
// overview or filing summary that appears nowhere in its sources (allowing for rounding and unit
// conversion: ₹1,200 Cr = ₹12 bn) is listed as unverified, shown with a warning on the page and
// in Telegram. The check is deliberately literal: it doesn't do arithmetic, so a growth rate the
// model computed itself is flagged even when correct. That's the point: you see which figures came
// from the source and which didn't.

export type NumberKind = 'money' | 'percent' | 'count';

export interface FoundNumber {
  text:  string;        // as written, e.g. "₹1,250 Cr", "18.5%"
  value: number;        // money in crore, percent as written, counts as written
  kind:  NumberKind;
}

// money unit → crore
const MONEY_UNITS: Array<[RegExp, number]> = [
  [/^(?:cr|crs|crore|crores)\b/i, 1],
  [/^(?:lakh|lakhs|lac|lacs|lk)\b/i, 0.01],
  [/^(?:bn|billion|b)\b/i, 100],
  [/^(?:mn|million|m)\b/i, 0.1],
  [/^(?:k|thousand)\b/i, 0.0001],
];
const CURRENCY = /(?:₹|rs\.?|inr|rupees?)\s*$/i;
const NUMBER = /(?<![\w.])(\d{1,3}(?:,\d{2,3})+(?:\.\d+)?|\d+(?:\.\d+)?)/g;

/** Years, quarter labels and list numbering aren't claims. */
function ignorable(text: string, start: number, raw: string, value: number): boolean {
  const before = text.slice(Math.max(0, start - 3), start);
  const after = text.slice(start + raw.length, start + raw.length + 3);
  if (/^(19|20)\d{2}$/.test(raw)) return true;                          // a year
  if (/[QqHh]$/.test(before) || /FY$/i.test(before) || /^FY/i.test(after)) return true;   // Q2, H1, FY27
  if (/^\s*[-–]\s*\d/.test(after) && value < 32) return true;          // date ranges like 1-2
  return false;
}

export function extractNumbers(text: string): FoundNumber[] {
  const out: FoundNumber[] = [];
  for (const m of text.matchAll(NUMBER)) {
    const raw = m[1];
    const start = m.index ?? 0;
    const value = Number(raw.replace(/,/g, ''));
    if (!Number.isFinite(value) || ignorable(text, start, raw, value)) continue;
    const rest = text.slice(start + raw.length).replace(/^\s+/, '');
    const head = text.slice(Math.max(0, start - 6), start);
    if (/^%|^per\s?cent/i.test(rest)) {
      out.push({ text: `${raw}%`, value, kind: 'percent' });
      continue;
    }
    const unit = MONEY_UNITS.find(([re]) => re.test(rest));
    if (unit || CURRENCY.test(head)) {
      out.push({ text: `₹${raw}${unit ? ` ${rest.match(/^\w+/)?.[0] ?? ''}` : ''}`.trim(), value: unit ? value * unit[1] : value / 1e7, kind: 'money' });
      continue;
    }
    if (value < 10) continue;   // small counts ("2 plants", "3 segments") are noise
    out.push({ text: raw, value, kind: 'count' });
  }
  return out;
}

const close = (a: number, b: number, kind: NumberKind) => {
  if (a === b) return true;
  const rel = Math.abs(a - b) / Math.max(Math.abs(a), Math.abs(b));
  if (kind === 'percent') return Math.abs(a - b) <= 0.5 || rel <= 0.02;
  return rel <= 0.02;   // rounding: ₹746.53 Cr written as ₹747 Cr or ₹750 Cr is fine, ₹800 Cr is not
};

export interface NumberCheck { checked: number; unverified: string[] }

/**
 * Which numbers in `claim` don't appear in `sources`. A money figure may match a source money figure
 * in any unit; a percentage must match a percentage; a plain count may match any source number
 * (sources often write "1,200 MW" where the summary writes "1.2 GW", which stays flagged).
 */
export function checkNumbers(claim: string, sources: string | FoundNumber[]): NumberCheck {
  const src = typeof sources === 'string' ? extractNumbers(sources) : sources;
  const found = extractNumbers(claim);
  // A source table often writes a crore figure or a percentage without its unit, so a bare source
  // number may confirm any claim; a money claim never matches a source percentage and vice versa.
  const unverified = found.filter(n => !src.some(s =>
    (n.kind === s.kind || n.kind === 'count' || s.kind === 'count') && close(n.value, s.value, n.kind)));
  return { checked: found.length, unverified: [...new Set(unverified.map(n => n.text))] };
}

/** Every string inside a value (objects, arrays), for checking a whole AI output at once. */
export function allText(v: unknown): string {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map(allText).join('\n');
  if (v && typeof v === 'object') return Object.values(v).map(allText).join('\n');
  return '';
}

/**
 * 2026-12-20: is `value` printed in `text` as a number, exactly as written up to rounding in the
 * last decimal? For figures the model copies from a table (annual report notes), where small
 * values ("5.32") matter, so unlike extractNumbers nothing is skipped as noise; in exchange the
 * tolerance is tight. Brackets and minus signs are ignored: (1,234.56) is 1234.56.
 */
export function numberAppearsIn(value: number, text: string): boolean {
  if (!Number.isFinite(value) || value === 0) return false;
  const v = Math.abs(value);
  for (const m of text.matchAll(NUMBER)) {
    const n = Number(m[1].replace(/,/g, ''));
    if (Number.isFinite(n) && Math.abs(n - v) <= Math.max(0.006, 0.001 * n)) return true;
  }
  return false;
}
