/**
 * 2026-12-21: scoring for the red-flag and promise evals. Pure functions only (no I/O,
 * no model calls), unit-tested in tests/eval-scoring.test.ts.
 */

// ── Text matching ─────────────────────────────────────────────────────────────

/** Lowercase, straight quotes, single spaces. Same rule as the golden-set evidence check in run.ts. */
export const normText = (s: string) =>
  s.toLowerCase().replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/\s+/g, ' ').trim();

/**
 * True when `quote` appears in `source`, ignoring case and whitespace. Surrounding
 * quote marks and leading/trailing ellipses are dropped first, since models wrap or
 * trim quotes that way. An empty quote is never grounded.
 */
export function isGrounded(quote: string, source: string): boolean {
  const q = normText(quote).replace(/^["'\s.…]+|["'\s.…]+$/g, '');
  return q.length > 0 && normText(source).includes(q);
}

/** Lowercase word tokens as a set. Numbers stay whole: "3.4%", "15,000". */
export function tokenSet(s: string): Set<string> {
  return new Set(s.toLowerCase().match(/[a-z0-9]+(?:[.,][0-9]+)*%?/g) ?? []);
}

/** |A ∩ B| / |A ∪ B| over word tokens. Two empty strings score 0, not 1. */
export function jaccard(a: string, b: string): number {
  const A = tokenSet(a), B = tokenSet(b);
  if (!A.size && !B.size) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return inter / (A.size + B.size - inter);
}

// ── Precision / recall ────────────────────────────────────────────────────────

export interface Counts { tp: number; fp: number; fn: number }
export interface PRF extends Counts { precision: number | null; recall: number | null; f1: number | null }

/**
 * null means "undefined", not 0: precision with no predictions, recall with nothing
 * expected. F1 is null when either is null, and 0 when both are 0.
 */
export function prf({ tp, fp, fn }: Counts): PRF {
  const precision = tp + fp ? tp / (tp + fp) : null;
  const recall    = tp + fn ? tp / (tp + fn) : null;
  const f1 = precision == null || recall == null ? null
    : precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  return { tp, fp, fn, precision, recall, f1 };
}

export function addCounts(a: Counts, b: Counts): Counts {
  return { tp: a.tp + b.tp, fp: a.fp + b.fp, fn: a.fn + b.fn };
}

// ── Red flags ─────────────────────────────────────────────────────────────────

export type Severity = 'Low' | 'Medium' | 'High';
export interface Flag { flagType: string; severity: Severity; evidence: string }

export interface FlagMatch<T extends Flag = Flag> {
  matched: Array<{ pred: T; exp: Flag }>;
  falsePositives: T[];
  falseNegatives: Flag[];
}

/**
 * Matching rule: a predicted flag matches the expected flag of the same flagType in
 * the same item. Evidence overlap is not required.
 *
 * Why: production keeps one flag per type per transcript (mergeRedFlags), and the
 * labelled set allows one expected flag per type per item, so type alone pairs them
 * one-to-one with no ambiguity. A flag such as deflected_questions can be backed by
 * several sentences of the same exchange; requiring the model to pick the labeller's
 * sentence would count a correct detection as both a false positive and a false
 * negative. Fabricated evidence is caught separately by the grounding check.
 */
export function matchFlags<T extends Flag>(predicted: T[], expected: Flag[]): FlagMatch<T> {
  const byType = new Map(expected.map(e => [e.flagType, e]));
  const used = new Set<string>();
  const matched: FlagMatch<T>['matched'] = [];
  const falsePositives: T[] = [];
  for (const p of predicted) {
    const e = byType.get(p.flagType);
    if (e && !used.has(p.flagType)) { used.add(p.flagType); matched.push({ pred: p, exp: e }); }
    else falsePositives.push(p);
  }
  return { matched, falsePositives, falseNegatives: expected.filter(e => !used.has(e.flagType)) };
}

/** Per-type counts for one item. Types with nothing predicted or expected are omitted. */
export function flagCountsByType(m: FlagMatch): Record<string, Counts> {
  const out: Record<string, Counts> = {};
  const get = (t: string) => (out[t] ??= { tp: 0, fp: 0, fn: 0 });
  for (const { exp } of m.matched) get(exp.flagType).tp++;
  for (const p of m.falsePositives) get(p.flagType).fp++;
  for (const e of m.falseNegatives) get(e.flagType).fn++;
  return out;
}

const SEVERITY_LEVEL: Record<Severity, number> = { Low: 1, Medium: 2, High: 3 };

/** Over matched pairs: share with the same severity, and share at most one level apart. */
export function severityAgreement(pairs: Array<{ pred: Flag; exp: Flag }>): { n: number; exact: number | null; withinOne: number | null } {
  if (!pairs.length) return { n: 0, exact: null, withinOne: null };
  const d = pairs.map(p => Math.abs(SEVERITY_LEVEL[p.pred.severity] - SEVERITY_LEVEL[p.exp.severity]));
  return { n: pairs.length, exact: d.filter(x => x === 0).length / d.length, withinOne: d.filter(x => x <= 1).length / d.length };
}

// ── Promise extraction ────────────────────────────────────────────────────────

/** Two quotes are the same promise when their word-token Jaccard is at least this. */
export const QUOTE_MATCH_THRESHOLD = 0.6;

export interface QuoteMatch<P, E> {
  matched: Array<{ pred: P; exp: E; score: number }>;
  falsePositives: P[];
  falseNegatives: E[];
}

/**
 * One-to-one matching on quote similarity: every (predicted, expected) pair at or
 * above the threshold is considered, highest Jaccard first, and each side is used
 * at most once. Greedy is enough here: items hold a handful of promises.
 */
export function matchQuotes<P extends { verbatimQuote: string }, E extends { quote: string }>(
  predicted: P[], expected: E[], threshold = QUOTE_MATCH_THRESHOLD,
): QuoteMatch<P, E> {
  const pairs: Array<{ i: number; j: number; score: number }> = [];
  predicted.forEach((p, i) => expected.forEach((e, j) => {
    const score = jaccard(p.verbatimQuote, e.quote);
    if (score >= threshold) pairs.push({ i, j, score });
  }));
  pairs.sort((a, b) => b.score - a.score || a.i - b.i || a.j - b.j);
  const usedP = new Set<number>(), usedE = new Set<number>();
  const matched: QuoteMatch<P, E>['matched'] = [];
  for (const { i, j, score } of pairs) {
    if (usedP.has(i) || usedE.has(j)) continue;
    usedP.add(i); usedE.add(j);
    matched.push({ pred: predicted[i], exp: expected[j], score });
  }
  return {
    matched,
    falsePositives: predicted.filter((_, i) => !usedP.has(i)),
    falseNegatives: expected.filter((_, j) => !usedE.has(j)),
  };
}

// ── Promise resolution ────────────────────────────────────────────────────────

export const STATUSES = ['delivered', 'partial', 'missed', 'pending'] as const;
export type Status = typeof STATUSES[number];

/** matrix[truth][predicted] = count. */
export type Confusion = Record<Status, Record<Status, number>>;

export function confusionMatrix(pairs: Array<{ truth: Status; predicted: Status }>): Confusion {
  const m = Object.fromEntries(STATUSES.map(t => [t, Object.fromEntries(STATUSES.map(p => [p, 0]))])) as Confusion;
  for (const { truth, predicted } of pairs) m[truth][predicted]++;
  return m;
}

export function accuracy(m: Confusion): number | null {
  let total = 0, right = 0;
  for (const t of STATUSES) for (const p of STATUSES) { total += m[t][p]; if (t === p) right += m[t][p]; }
  return total ? right / total : null;
}

/**
 * The costly error: "missed" predicted when the truth is anything else. It lowers a
 * management score and is published as a broken promise. Rate is over all items
 * whose truth is not "missed"; null when there are none.
 */
export function falseMissed(m: Confusion): { count: number; of: number; rate: number | null } {
  let count = 0, of = 0;
  for (const t of STATUSES) {
    if (t === 'missed') continue;
    for (const p of STATUSES) of += m[t][p];
    count += m[t].missed;
  }
  return { count, of, rate: of ? count / of : null };
}
