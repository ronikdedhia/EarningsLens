// 2026-12-20: credit-rating actions read from rating filings (filing_cat 'credit_rating'). The
// exchange title says "Credit Rating" and little else; the direction is in the PDF: "CARE AA-;
// Stable (Reaffirmed)", "upgraded from [ICRA]A+ to [ICRA]AA-", "Rating Watch with Negative
// Implications", "withdrawn". Rules first, because every Indian agency writes its ratings with a
// fixed prefix (CRISIL, [ICRA], CARE, IND, ACUITE, BWR, IVR) that a regex finds reliably. The
// model (ratings.service.ts) only sees filings these rules can't read. Pure, no I/O.

export const AGENCIES = ['CRISIL', 'ICRA', 'CARE', 'India Ratings', 'Acuité', 'Brickwork', 'Infomerics'] as const;
export type Agency = typeof AGENCIES[number];

export const RATING_ACTIONS = [
  'assigned', 'reaffirmed', 'upgraded', 'downgraded',
  'watch_positive', 'watch_negative', 'watch_developing', 'withdrawn', 'outlook_changed',
] as const;
export type RatingActionType = typeof RATING_ACTIONS[number];

export type Outlook = 'Stable' | 'Positive' | 'Negative' | 'Developing';

export interface RatingAction {
  agency:     Agency;
  instrument: string;
  action:     RatingActionType;
  ratingFrom: string | null;   // as written, e.g. "[ICRA]A+"
  ratingTo:   string | null;   // as written, e.g. "[ICRA]AA-"
  outlook:    Outlook | null;
  direction:  -1 | 0 | 1;
  evidence:   string;          // verbatim from the (whitespace-normalised) text
}

// ── Rating scale ──────────────────────────────────────────────────────────────
// Long-term AAA (best) … D; short-term A1+ … A4, D. The (CE)/(SO) suffixes (credit enhancement,
// structured obligation) and the agency prefix don't change the grade.
const LONG_SCALE = ['AAA', 'AA+', 'AA', 'AA-', 'A+', 'A', 'A-', 'BBB+', 'BBB', 'BBB-', 'BB+', 'BB', 'BB-', 'B+', 'B', 'B-', 'C+', 'C', 'C-', 'D'];
const SHORT_SCALE = ['A1+', 'A1', 'A2+', 'A2', 'A3+', 'A3', 'A4+', 'A4', 'D'];

const GRADE = String.raw`(?:A[1-4]\+?|AAA|AA[+-]?|A[+-]?|BBB[+-]?|BB[+-]?|B[+-]?|C[+-]?|D)`;
// Case-sensitive on purpose: "Ind AS" (accounting standards) must not read as an IND rating.
const PREFIX = String.raw`(CRISIL|Crisil|\[ICRA\]|ICRA|CARE|IND|ACUIT[EÉ]|Acuit[eé]|BWR|IVR)`;
const TOKEN = new RegExp(String.raw`${PREFIX}\s?(${GRADE})(?:\s?\((?:CE|SO)\))?[&#@]?(?![A-Za-z0-9+])`, 'g');

const AGENCY_BY_PREFIX: Record<string, Agency> = {
  CRISIL: 'CRISIL', ICRA: 'ICRA', '[ICRA]': 'ICRA', CARE: 'CARE', IND: 'India Ratings',
  ACUITE: 'Acuité', 'ACUITÉ': 'Acuité', BWR: 'Brickwork', IVR: 'Infomerics',
};

/** The grade inside a rating string ("[ICRA]AA- (CE)" → "AA-"), or null. */
export function gradeOf(rating: string): string | null {
  const m = new RegExp(String.raw`${PREFIX}\s?(${GRADE})(?![A-Za-z0-9+])`).exec(rating)
    ?? new RegExp(String.raw`(?:^|[^A-Za-z0-9])(${GRADE})(?![A-Za-z0-9+])`).exec(rating);
  return m ? m[m.length - 1] : null;
}

export function scaleOf(grade: string): 'long' | 'short' | 'any' {
  if (grade === 'D') return 'any';
  return /^A[1-4]/.test(grade) ? 'short' : 'long';
}

/**
 * +1 when `to` is a better grade than `from`, −1 when worse, 0 when equal, null when either isn't
 * a grade or they're on different scales (a long-term and a short-term rating can't be compared).
 */
export function compareRatings(from: string | null, to: string | null): -1 | 0 | 1 | null {
  const a = from && gradeOf(from), b = to && gradeOf(to);
  if (!a || !b) return null;
  if (a === b) return 0;
  const sa = scaleOf(a), sb = scaleOf(b);
  const scale = sa === 'any' ? sb : sa;
  if (sa !== 'any' && sb !== 'any' && sa !== sb) return null;
  const list = scale === 'short' ? SHORT_SCALE : LONG_SCALE;
  const ra = a === 'D' ? list.length - 1 : list.indexOf(a);
  const rb = b === 'D' ? list.length - 1 : list.indexOf(b);
  if (ra < 0 || rb < 0) return null;
  return rb < ra ? 1 : -1;
}

/** Below BBB- (long term) or A4 (short term) is sub-investment grade; D is default. */
export function isSubInvestmentGrade(rating: string | null): boolean {
  const g = rating && gradeOf(rating);
  if (!g) return false;
  if (g === 'D') return true;
  return scaleOf(g) === 'short' ? false : LONG_SCALE.indexOf(g) > LONG_SCALE.indexOf('BBB-');
}

// ── Text patterns ─────────────────────────────────────────────────────────────
const OUTLOOK_WORD = /(stable|positive|negative|developing)/i;
const OUTLOOK_RANK: Record<Outlook, number> = { Negative: -1, Developing: 0, Stable: 0, Positive: 1 };
const WATCH = /(?:rating|credit)\s+watch\s+(?:with\s+)?(negative|positive|developing)|watch\s+(negative|positive|developing)|\bRW([NPD])\b/i;
const WATCH_REMOVED = /removed\s+from\s+(?:the\s+)?(?:rating|credit)\s+watch|watch\s+(?:has been\s+)?(?:removed|resolved)/i;
const OUTLOOK_REVISED = /outlook\s+(?:has been\s+)?(?:revised|changed)(?:\s+from\s+['"‘’]?(stable|positive|negative|developing)['"‘’]?)?(?:\s+to\s+['"‘’]?(stable|positive|negative|developing))?/i;

const ACTION_PATTERNS: Array<[RegExp, RatingActionType | 'revised']> = [
  [/\bwithdraw(?:n|al|s)?\b/i, 'withdrawn'],
  [/\bupgrad(?:e|ed|es|ing)\b|revised\s+upwards?/i, 'upgraded'],
  [/\bdowngrad(?:e|ed|es|ing)\b|revised\s+downwards?/i, 'downgraded'],
  [/\bre-?affirm(?:ed|s|ation)?\b|\bretained\b|\breiterated\b/i, 'reaffirmed'],
  [/\bassign(?:ed|s|ment)?\b|\bnewly\s+rated\b/i, 'assigned'],
  [/\brevised\b/i, 'revised'],
];

const INSTRUMENTS: Array<[RegExp, string]> = [
  [/long[\s-]*term\s*(?:\/|and|&)\s*short[\s-]*term(?:\s+bank)?(?:\s+(?:loan\s+)?facilit(?:y|ies))?/gi, 'Long/short-term bank facilities'],
  [/commercial\s+papers?(?:\s+programme)?/gi, 'Commercial paper'],
  [/\bCP\b/g, 'Commercial paper'],
  [/non[\s-]*convertible\s+debentures?|\bNCDs?\b|\bdebentures?\b/gi, 'NCDs'],
  [/\bbonds?\b|subordinated\s+debt|perpetual\s+debt/gi, 'Bonds'],
  [/fixed\s+deposits?|deposit\s+programme/gi, 'Fixed deposits'],
  [/issuer\s+rating/gi, 'Issuer rating'],
  [/long[\s-]*term(?:\s+bank)?(?:\s+(?:loan\s+)?facilit(?:y|ies))?|term\s+loans?|fund[\s-]*based(?:\s+facilit(?:y|ies))?/gi, 'Long-term bank facilities'],
  [/short[\s-]*term(?:\s+bank)?(?:\s+(?:loan\s+)?facilit(?:y|ies))?|non[\s-]*fund[\s-]*based(?:\s+facilit(?:y|ies))?/gi, 'Short-term bank facilities'],
  [/bank\s+(?:loan\s+)?facilit(?:y|ies)|bank\s+loans?/gi, 'Bank facilities'],
];

// Annexures list three years of past ratings; read only what comes before them.
const HISTORY = /rating\s+history|history\s+of\s+ratings?|ratings?\s+history/i;

/** Collapses whitespace and maps the dashes PDFs use (– − ‑) to "-", so "AA–" reads as AA-. */
export function normalizeRatingText(text: string): string {
  return text.replace(/[\u2010-\u2015\u2212]/g, '-').replace(/[ \t\u00a0]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();
}
const flat = (s: string) => s.replace(/\s+/g, ' ').trim();

const toOutlook = (w: string | undefined | null): Outlook | null => {
  if (!w) return null;
  const l = w.toLowerCase();
  return l === 'stable' ? 'Stable' : l === 'positive' ? 'Positive' : l === 'negative' ? 'Negative' : l === 'developing' ? 'Developing' : null;
};

/** The outlook written right after a rating: "/Stable", "; Stable", "(Stable)", "with Stable outlook". */
function outlookAfter(after: string): Outlook | null {
  const m = after.match(/^\s*['"‘’]?\s*(?:[/;,(:-]|with|and)?\s*(?:outlook\s*[:-]?\s*)?['"‘’(]?\s*(stable|positive|negative|developing)\b/i);
  return toOutlook(m?.[1]);
}

function firstAction(text: string): RatingActionType | 'revised' | null {
  let best: { at: number; a: RatingActionType | 'revised' } | null = null;
  for (const [re, a] of ACTION_PATTERNS) {
    const m = re.exec(text);
    if (m && (!best || m.index < best.at)) best = { at: m.index, a };
  }
  return best?.a ?? null;
}
function lastAction(text: string): RatingActionType | 'revised' | null {
  let best: { at: number; a: RatingActionType | 'revised' } | null = null;
  for (const [re, a] of ACTION_PATTERNS) {
    const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
    for (const m of text.matchAll(g)) if (!best || m.index! > best.at) best = { at: m.index!, a };
  }
  return best?.a ?? null;
}

/** The instrument named closest before a rating (the column to its left in a rating table). */
function instrumentBefore(before: string): string | null {
  let best: { end: number; start: number; label: string } | null = null;
  for (const [re, label] of INSTRUMENTS) {
    for (const m of before.matchAll(re)) {
      const start = m.index!, end = start + m[0].length;
      if (!best || end > best.end || (end === best.end && start < best.start)) best = { end, start, label };
    }
  }
  return best?.label ?? null;
}

function watchOf(text: string): RatingActionType | null {
  if (WATCH_REMOVED.test(text)) return null;
  const m = text.match(WATCH);
  if (!m) return null;
  const w = (m[1] ?? m[2] ?? m[3] ?? '').toLowerCase();
  return w.startsWith('n') ? 'watch_negative' : w.startsWith('p') ? 'watch_positive' : 'watch_developing';
}

/** −1/0/+1 for an action; an outlook change counts by where the outlook went. */
export function directionOf(action: RatingActionType, outlookFrom: Outlook | null = null, outlookTo: Outlook | null = null): -1 | 0 | 1 {
  switch (action) {
    case 'upgraded': case 'watch_positive': return 1;
    case 'downgraded': case 'watch_negative': return -1;
    case 'outlook_changed': {
      if (!outlookTo) return 0;
      const d = OUTLOOK_RANK[outlookTo] - (outlookFrom ? OUTLOOK_RANK[outlookFrom] : 0);
      return d > 0 ? 1 : d < 0 ? -1 : 0;
    }
    default: return 0;   // assigned, reaffirmed, withdrawn, watch_developing
  }
}

/** The label a rating action gets in the price-reaction table (event type 'rating'). */
export function reactionLabel(action: RatingActionType, direction: number): string {
  switch (action) {
    case 'upgraded':   return 'upgrade';
    case 'downgraded': return 'downgrade';
    case 'reaffirmed': return 'reaffirm';
    case 'assigned':   return 'assign';
    case 'withdrawn':  return 'withdraw';
    case 'outlook_changed': return direction > 0 ? 'outlook_up' : direction < 0 ? 'outlook_down' : 'outlook_change';
    default: return action;   // watch_negative / watch_positive / watch_developing
  }
}

export function agencyFromName(text: string): Agency | null {
  if (/\bcrisil\b/i.test(text)) return 'CRISIL';
  if (/\bicra\b/i.test(text)) return 'ICRA';
  if (/care\s*ratings|care\s*edge/i.test(text) || /\bCARE\b/.test(text)) return 'CARE';   // bare "care" is a word
  if (/india\s+ratings|\bind-?ra\b|\bfitch\b/i.test(text)) return 'India Ratings';
  if (/acuit[eé]/i.test(text)) return 'Acuité';
  if (/brickwork|\bBWR\b/i.test(text)) return 'Brickwork';
  if (/infomerics|\bIVR\b/i.test(text)) return 'Infomerics';
  return null;
}

interface Token { text: string; grade: string; agency: Agency; start: number; end: number; isFrom: boolean }

/**
 * Every rating action the rules can read from a filing's title and PDF text. Empty when the text
 * carries no agency-prefixed rating (then the model may try, see ratings.service.ts).
 */
export function parseRatingFiling(title: string, pdfText: string): RatingAction[] {
  // Acuité repeats each rating in words: 'ACUITE A' (read as ACUITE A)
  let body = normalizeRatingText(pdfText).replace(/\(read as [^)]*\)/gi, '');
  const hist = body.search(HISTORY);
  if (hist > 200) body = body.slice(0, hist);
  const text = `${normalizeRatingText(title)}\n${body}`;
  const tokens: Token[] = [];
  for (const m of text.matchAll(TOKEN)) {
    const prefix = m[1].replace(/^Crisil$/, 'CRISIL').replace(/^Acuit[eé]$/, 'ACUITE').toUpperCase();
    tokens.push({ text: m[0], grade: m[2], agency: AGENCY_BY_PREFIX[prefix] ?? 'CRISIL', start: m.index!, end: m.index! + m[0].length,
      isFrom: /\bfrom\s*['"‘’]?\s*$/i.test(text.slice(Math.max(0, m.index! - 12), m.index!)) });
  }
  const primaries = tokens.filter(t => !t.isFrom);
  if (!primaries.length) return withdrawalOnly(title, body);

  // Each "from" rating belongs to one current rating: the next one when "to" follows it
  // ("upgraded from [ICRA]A+ to [ICRA]AA-"), else the previous one ("CRISIL AA/Stable (Upgraded
  // from 'CRISIL AA-/Positive')", "to 'IND AA' from 'IND AA-'").
  const fromOf = new Map<Token, Token>();
  for (const f of tokens.filter(t => t.isFrom)) {
    const next = primaries.find(p => p.start > f.end);
    const prev = [...primaries].reverse().find(p => p.end <= f.start);
    const gapNext = next ? text.slice(f.end, next.start) : '';
    const target = next && gapNext.length <= 40 && /\bto\b/i.test(gapNext) ? next : prev ?? next;
    if (target && !fromOf.has(target)) fromOf.set(target, f);
  }

  const docAction = firstAction(title) ?? firstAction(body.slice(0, 2000));
  const docOutlook = toOutlook(text.match(/\boutlook\s+(?:is|remains|has been|stays)\s*(?:at\s*)?['"‘’]?(stable|positive|negative|developing)/i)?.[1]);
  const out: RatingAction[] = [];
  const seen = new Set<string>();
  primaries.forEach((tok, i) => {
    const prevEnd = i > 0 ? primaries[i - 1].end : 0;
    const nextStart = i + 1 < primaries.length ? primaries[i + 1].start : text.length;
    let before = text.slice(Math.max(prevEnd, tok.start - 200), tok.start);
    const from = fromOf.get(tok) ?? null;
    if (from && from.end <= tok.start) before = text.slice(Math.max(prevEnd, from.start - 200), from.start);
    // After the rating: its outlook and the action column, up to the sentence end (past the
    // "from" rating when it follows) or the next rating.
    let afterEnd = Math.min(nextStart, tok.end + 200);
    const minEnd = from && from.start > tok.end ? from.end : tok.end;
    const stop = text.slice(minEnd, afterEnd).search(/\.\s+[A-Z]/);
    if (stop >= 0) afterEnd = minEnd + stop + 1;
    const after = text.slice(tok.end, afterEnd);

    const outlookTo = outlookAfter(after) ?? docOutlook;
    const outlookFrom = from ? outlookAfter(text.slice(from.end, from.end + 40)) : null;
    const revised = after.match(OUTLOOK_REVISED) ?? before.match(OUTLOOK_REVISED);

    // The action column follows the rating; in prose the verb comes before it ("has reaffirmed
    // the rating at …"). A watch phrase before the rating counts only when no other verb is closer.
    const ownAction = firstAction(after);
    const verbBefore = ownAction ? null : lastAction(before);
    let action: RatingActionType | 'revised' | null = ownAction ?? verbBefore ?? docAction;
    const watch = watchOf(after) ?? (ownAction || verbBefore ? null : watchOf(before));
    if (watch && action !== 'withdrawn') action = watch;
    // The grades decide when both are given: a keyword can come from the narrative
    const cmp = from ? compareRatings(from.text, tok.text) : null;
    if (action !== 'withdrawn' && !watch) {
      if (cmp === 1) action = 'upgraded';
      else if (cmp === -1) action = 'downgraded';
      else if (revised || (cmp === 0 && outlookFrom && outlookTo && outlookFrom !== outlookTo)) action = 'outlook_changed';
    }
    if (action === 'revised') action = cmp === 0 ? 'reaffirmed' : null;
    if (!action) return;

    const oFrom = action === 'outlook_changed' ? toOutlook(revised?.[1]) ?? outlookFrom : outlookFrom;
    const oTo = action === 'outlook_changed' ? toOutlook(revised?.[2]) ?? outlookTo : outlookTo;
    let instrument = instrumentBefore(before);
    if (!instrument || instrument === 'Bank facilities') {
      const sc = scaleOf(tok.grade);
      instrument = sc === 'short' ? (instrument ? 'Short-term bank facilities' : 'Short-term rating')
        : instrument ? 'Long-term bank facilities' : 'Long-term rating';
    }
    const ratingTo = flat(tok.text);
    const outlook = scaleOf(tok.grade) === 'short' ? null : oTo;   // short-term ratings carry no outlook
    const key = `${tok.agency}|${instrument}|${ratingTo}`;
    if (seen.has(key)) return;
    seen.add(key);
    // Evidence: the instrument and rating up to the action words, not the next table row
    const evStart = Math.max(prevEnd, Math.min(tok.start, from?.start ?? tok.start) - 80);
    const suffix = (at: number) => at + (text.slice(at).match(/^\s?['"‘’]?\s?[/;,(]?\s?(?:stable|positive|negative|developing)?\)?['"‘’]?\)?/i)?.[0].length ?? 0);
    const evEnd = Math.min(afterEnd, from && from.end > tok.end ? suffix(from.end) : tok.end + 60);
    out.push({
      agency: tok.agency, instrument, action, ratingFrom: from ? flat(from.text) : null, ratingTo, outlook,
      direction: directionOf(action, oFrom, oTo),
      evidence: flat(text.slice(evStart, evEnd)).replace(/^\S*\s/, '').slice(0, 240),
    });
  });
  return out;
}

/**
 * CARE and ICRA write a withdrawn rating as "Withdrawn" with no rating next to it. With no rating
 * anywhere in the text, a withdrawal by a named agency is still an action (rating unknown).
 */
function withdrawalOnly(title: string, body: string): RatingAction[] {
  const text = `${title}\n${body}`;
  const m = /\bwithdraw(?:n|al)?\b/i.exec(text);
  const agency = agencyFromName(text);
  if (!m || !agency) return [];
  const line = text.slice(Math.max(0, text.lastIndexOf('\n', m.index) + 1), m.index);
  return [{ agency, instrument: instrumentBefore(line) ?? 'Rating', action: 'withdrawn', ratingFrom: null, ratingTo: null,
    outlook: null, direction: 0, evidence: flat(text.slice(Math.max(0, m.index - 160), m.index + 20)) }];
}

// ── Model output (ratings.service.ts) ─────────────────────────────────────────
export interface ModelRating {
  agency: string; instrument: string; action: string;
  ratingFrom: string | null; ratingTo: string | null; outlook: string | null; evidence: string;
}

function actionFromWords(s: string): RatingActionType | null {
  const l = s.toLowerCase();
  if (/withdraw/.test(l)) return 'withdrawn';
  if (/watch/.test(l)) return /neg/.test(l) ? 'watch_negative' : /pos/.test(l) ? 'watch_positive' : 'watch_developing';
  if (/outlook/.test(l)) return 'outlook_changed';
  if (/upgrad/.test(l)) return 'upgraded';
  if (/downgrad/.test(l)) return 'downgraded';
  if (/affirm|retain/.test(l)) return 'reaffirmed';
  if (/assign|new/.test(l)) return 'assigned';
  return null;
}

/**
 * Keeps the model's ratings that the PDF backs: every rating string it gives must appear verbatim
 * in the text (whitespace and dashes normalised) and contain a grade; anything else is discarded.
 * Direction comes from the scale when both grades are known, as with the rules.
 */
export function acceptModelRatings(raw: ModelRating[], pdfText: string): RatingAction[] {
  const src = flat(normalizeRatingText(pdfText));
  const inText = (s: string) => src.includes(flat(normalizeRatingText(s)));
  const out: RatingAction[] = [];
  for (const r of raw) {
    const to = r.ratingTo?.trim() || null, from = r.ratingFrom?.trim() || null;
    if (!to || !gradeOf(to) || !inText(to)) continue;
    if (from && (!gradeOf(from) || !inText(from))) continue;
    let action = actionFromWords(r.action);
    const cmp = compareRatings(from, to);
    if (action !== 'withdrawn' && !action?.startsWith('watch')) {
      if (cmp === 1) action = 'upgraded';
      else if (cmp === -1) action = 'downgraded';
    }
    if (!action) continue;
    const agency = agencyFromName(r.agency) ?? agencyFromName(to) ?? (AGENCY_BY_PREFIX[to.match(/^\[?[A-ZÉ]+\]?/)?.[0] ?? ''] ?? null);
    if (!agency) continue;
    const outlook = toOutlook(r.outlook?.match(OUTLOOK_WORD)?.[1]);
    out.push({
      agency, instrument: r.instrument.trim().slice(0, 80) || (scaleOf(gradeOf(to)!) === 'short' ? 'Short-term rating' : 'Long-term rating'),
      action, ratingFrom: from ? flat(normalizeRatingText(from)) : null, ratingTo: flat(normalizeRatingText(to)), outlook,
      direction: directionOf(action, null, outlook),
      evidence: r.evidence && inText(r.evidence) ? flat(r.evidence).slice(0, 240) : '',
    });
  }
  return out;
}

// ── Wording for messages and flags ────────────────────────────────────────────
export const ACTION_WORDS: Record<RatingActionType, string> = {
  assigned: 'assigned', reaffirmed: 'reaffirmed', upgraded: 'upgraded', downgraded: 'downgraded',
  watch_positive: 'put on watch (positive)', watch_negative: 'put on watch (negative)', watch_developing: 'put on watch (developing)',
  withdrawn: 'withdrew', outlook_changed: 'changed the outlook on',
};

/** "CARE AA- → CARE A+", or just the current rating. */
export function ratingChange(r: Pick<RatingAction, 'ratingFrom' | 'ratingTo'>): string {
  return r.ratingFrom && r.ratingTo ? `${r.ratingFrom} → ${r.ratingTo}` : r.ratingTo ?? 'rating not stated';
}
