/**
 * 2026-12-21: promise tracker eval, in two parts.
 *  - extract: production extractGuidancePromises on a labelled excerpt; precision and
 *    recall with a fuzzy quote match, and category accuracy.
 *  - resolve: production resolvePromise on (promise, later excerpt); accuracy,
 *    confusion matrix, and how often "missed" is predicted when it is not.
 * Read-only: it may read chunks from Qdrant and calls the LLM; it never writes to
 * Qdrant or Turso.
 *
 *   npm run eval:promises                          # both parts
 *   npm run eval:promises -- --part extract        # or: --part resolve
 *   npm run eval:promises -- --limit 5 --no-synthetic
 *   npm run eval:promises -- --extract-file a.jsonl --resolve-file b.jsonl
 *
 * Writes eval/results/promises-latest.json.
 */
import { argValue, limitArg, installTokenMeter, meter, llmCostInr, loadJsonl, requireFields, loadChunkBlocks, USD_TO_INR, type Bucket, type ChunkRange } from './common';
import * as fs from 'fs';
import * as path from 'path';
import { extractGuidancePromises, resolvePromise } from '../src/backend/services/groq.service';
import { MGMT_ROLES } from '../src/backend/graphs/promises.graph';
import { PROMISE_CATEGORIES } from '../src/backend/schemas';
import { packWindows } from '../src/backend/utils/transcript';
import {
  matchQuotes, prf, isGrounded, confusionMatrix, accuracy, falseMissed,
  QUOTE_MATCH_THRESHOLD, STATUSES, type Status, type Confusion,
} from './scoring';

installTokenMeter();

// ── Labelled sets ─────────────────────────────────────────────────────────────

interface ExpectedPromise { quote: string; category: string; timeframe: string }

interface ExtractItem {
  id:         string;
  synthetic?: boolean;
  ticker:     string;
  quarter:    string;
  excerpt?:   string;      // management remarks; wins over `chunks`
  chunks?:    ChunkRange;  // or a chunkIndex range in Qdrant (management speakers only, as in production)
  expected:   ExpectedPromise[];  // [] = no measurable commitments in the excerpt
  notes?:     string;
}

interface ResolveItem {
  id:              string;
  synthetic?:      boolean;
  ticker:          string;
  promise:         { quote: string; category: string; timeframe: string; quarter_promised: string };
  later_quarter:   string;
  later_excerpt:   string;  // what the resolver sees: reported figures and/or transcript text from later_quarter
  expected_status: Status;
  notes?:          string;
}

function checkExtract(item: ExtractItem, where: string): void {
  requireFields(item, ['id', 'ticker', 'quarter'], where);
  if (!item.excerpt && !item.chunks) throw new Error(`${where}: needs "excerpt" or "chunks"`);
  if (!Array.isArray(item.expected)) throw new Error(`${where}: "expected" is not labelled yet (use [] for no promises)`);
  for (const p of item.expected) {
    requireFields(p, ['quote', 'category'], where);
    if (!(PROMISE_CATEGORIES as readonly string[]).includes(p.category)) throw new Error(`${where}: category must be one of ${PROMISE_CATEGORIES.join(', ')}`);
    if (item.excerpt && !isGrounded(p.quote, item.excerpt)) throw new Error(`${where}: quote is not verbatim from the excerpt: "${p.quote.slice(0, 60)}"`);
  }
}

function checkResolve(item: ResolveItem, where: string): void {
  requireFields(item, ['id', 'ticker', 'promise', 'later_quarter', 'later_excerpt'], where);
  requireFields(item.promise, ['quote', 'quarter_promised'], where);
  if (!STATUSES.includes(item.expected_status)) throw new Error(`${where}: "expected_status" must be one of ${STATUSES.join(', ')} (not labelled yet?)`);
}

function loadSet<T extends { synthetic?: boolean }>(file: string, check: (i: T, w: string) => void): T[] {
  return loadJsonl<T>(file, check)
    .filter(i => !(process.argv.includes('--no-synthetic') && i.synthetic))
    .slice(0, limitArg());
}

// ── Extraction ────────────────────────────────────────────────────────────────

interface ExtractRow {
  id: string; synthetic: boolean;
  expected: ExpectedPromise[];
  predicted: Array<{ quote: string; category: string; timeframe: string; grounded: boolean }>;
  matched: Array<{ expected: string; predicted: string; jaccard: number; expected_category: string; predicted_category: string;
                   expected_timeframe: string; predicted_timeframe: string }>;
  false_positives: string[]; false_negatives: string[];
  tokens: Bucket; cost_inr: number; error?: string;
}

async function runExtract(items: ExtractItem[]): Promise<ExtractRow[]> {
  const rows: ExtractRow[] = [];
  for (const [n, item] of items.entries()) {
    process.stdout.write(`[extract ${n + 1}/${items.length}] ${item.id} … `);
    try {
      const blocks = item.excerpt ? [item.excerpt] : await loadChunkBlocks(item.ticker, item.quarter, item.chunks!, MGMT_ROLES);
      const source = blocks.join('\n\n');
      const stop = meter();
      const got = await extractGuidancePromises(item.ticker, item.quarter, packWindows(blocks));
      const tokens = stop();
      const m = matchQuotes(got, item.expected);
      const cost = llmCostInr(tokens);
      rows.push({
        id: item.id, synthetic: !!item.synthetic, expected: item.expected,
        predicted: got.map(p => ({ quote: p.verbatimQuote, category: p.category, timeframe: p.timeframe, grounded: isGrounded(p.verbatimQuote, source) })),
        matched: m.matched.map(x => ({
          expected: x.exp.quote, predicted: x.pred.verbatimQuote, jaccard: +x.score.toFixed(3),
          expected_category: x.exp.category, predicted_category: x.pred.category,
          expected_timeframe: x.exp.timeframe ?? '', predicted_timeframe: x.pred.timeframe,
        })),
        false_positives: m.falsePositives.map(p => p.verbatimQuote),
        false_negatives: m.falseNegatives.map(e => e.quote),
        tokens, cost_inr: cost,
      });
      console.log(`tp=${m.matched.length} fp=${m.falsePositives.length} fn=${m.falseNegatives.length}  ₹${cost.toFixed(3)}`);
    } catch (err) {
      console.log(`error: ${String(err).slice(0, 160)}`);
      rows.push({ id: item.id, synthetic: !!item.synthetic, expected: item.expected, predicted: [], matched: [],
                  false_positives: [], false_negatives: [], tokens: {}, cost_inr: 0, error: String(err) });
    }
  }
  return rows;
}

function summariseExtract(rows: ExtractRow[]) {
  const ok = rows.filter(r => !r.error);
  const counts = ok.reduce((c, r) => ({ tp: c.tp + r.matched.length, fp: c.fp + r.false_positives.length, fn: c.fn + r.false_negatives.length }), { tp: 0, fp: 0, fn: 0 });
  const matched = ok.flatMap(r => r.matched);
  const predicted = ok.flatMap(r => r.predicted);
  const cost = ok.reduce((s, r) => s + r.cost_inr, 0);
  return {
    items: rows.length, errors: rows.length - ok.length, synthetic_items: rows.filter(r => r.synthetic).length,
    quote_match: `token Jaccard >= ${QUOTE_MATCH_THRESHOLD}, one-to-one, best pairs first`,
    ...prf(counts),
    category_accuracy: matched.length ? matched.filter(m => m.expected_category === m.predicted_category).length / matched.length : null,
    category_n: matched.length,
    quotes_grounded: { n: predicted.length, grounded: predicted.filter(p => p.grounded).length,
                       rate: predicted.length ? predicted.filter(p => p.grounded).length / predicted.length : null },
    cost_inr_per_item: ok.length ? cost / ok.length : 0,
    cost_inr_total: cost,
  };
}

// ── Resolution ────────────────────────────────────────────────────────────────

interface ResolveRow {
  id: string; synthetic: boolean; expected: Status; predicted: Status | null; note: string;
  tokens: Bucket; cost_inr: number; error?: string;
}

async function runResolve(items: ResolveItem[]): Promise<ResolveRow[]> {
  const rows: ResolveRow[] = [];
  for (const [n, item] of items.entries()) {
    process.stdout.write(`[resolve ${n + 1}/${items.length}] ${item.id} … `);
    try {
      const stop = meter();
      const r = await resolvePromise(
        { verbatimQuote: item.promise.quote, timeframe: item.promise.timeframe ?? '', category: item.promise.category ?? 'Other' },
        item.later_excerpt, item.later_quarter,
      );
      const tokens = stop();
      const cost = llmCostInr(tokens);
      rows.push({ id: item.id, synthetic: !!item.synthetic, expected: item.expected_status, predicted: r.status, note: r.resolutionNote, tokens, cost_inr: cost });
      console.log(`${r.status}${r.status === item.expected_status ? '' : ` (expected ${item.expected_status})`}  ₹${cost.toFixed(3)}`);
    } catch (err) {
      console.log(`error: ${String(err).slice(0, 160)}`);
      rows.push({ id: item.id, synthetic: !!item.synthetic, expected: item.expected_status, predicted: null, note: '', tokens: {}, cost_inr: 0, error: String(err) });
    }
  }
  return rows;
}

function summariseResolve(rows: ResolveRow[]) {
  const ok = rows.filter(r => !r.error && r.predicted);
  const m = confusionMatrix(ok.map(r => ({ truth: r.expected, predicted: r.predicted! })));
  const cost = ok.reduce((s, r) => s + r.cost_inr, 0);
  return {
    items: rows.length, errors: rows.length - ok.length, synthetic_items: rows.filter(r => r.synthetic).length,
    accuracy: accuracy(m),
    false_missed: falseMissed(m),
    confusion_truth_by_predicted: m,
    cost_inr_per_item: ok.length ? cost / ok.length : 0,
    cost_inr_total: cost,
  };
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  const part = argValue('--part') ?? 'both';
  if (!['extract', 'resolve', 'both'].includes(part)) throw new Error('--part must be extract, resolve or both');
  const extractFile = argValue('--extract-file') ?? path.join(__dirname, 'promises-extract.jsonl');
  const resolveFile = argValue('--resolve-file') ?? path.join(__dirname, 'promises-resolve.jsonl');
  const extractItems = part === 'resolve' ? [] : loadSet(extractFile, checkExtract);
  const resolveItems = part === 'extract' ? [] : loadSet(resolveFile, checkResolve);
  if (!extractItems.length && !resolveItems.length) {
    console.error('No items to run. See eval/README.md for the format.');
    process.exit(1);
  }

  const extractRows = await runExtract(extractItems);
  const resolveRows = await runResolve(resolveItems);
  const summary = {
    run_at:     new Date().toISOString(),
    extraction: extractRows.length ? summariseExtract(extractRows) : null,
    resolution: resolveRows.length ? summariseResolve(resolveRows) : null,
    usd_to_inr: USD_TO_INR,
    models:     { main: process.env.GROQ_MODEL, fast: process.env.GROQ_FAST_MODEL },
  };
  const outDir = path.join(__dirname, 'results');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'promises-latest.json'), JSON.stringify({ summary, extract: extractRows, resolve: resolveRows }, null, 2));

  const pct = (x: number | null) => (x == null ? 'n/a' : `${(x * 100).toFixed(1)}%`);
  console.log('\n── Summary ──');
  const e = summary.extraction;
  if (e) {
    console.log(`Extraction:  ${e.items} items (${e.errors} errors, ${e.synthetic_items} synthetic)`);
    console.log(`  Precision ${pct(e.precision)}  Recall ${pct(e.recall)}  F1 ${pct(e.f1)}  (tp ${e.tp}, fp ${e.fp}, fn ${e.fn}; ${e.quote_match})`);
    console.log(`  Category accuracy ${pct(e.category_accuracy)} over ${e.category_n} matched   Quotes grounded ${pct(e.quotes_grounded.rate)}`);
    console.log(`  Cost per item ₹${e.cost_inr_per_item.toFixed(3)}`);
  }
  const r = summary.resolution;
  if (r) {
    console.log(`Resolution:  ${r.items} items (${r.errors} errors, ${r.synthetic_items} synthetic)`);
    console.log(`  Accuracy ${pct(r.accuracy)}   "missed" when not missed: ${r.false_missed.count}/${r.false_missed.of} ${pct(r.false_missed.rate)}`);
    console.log(`  Cost per item ₹${r.cost_inr_per_item.toFixed(3)}`);
    printConfusion(r.confusion_truth_by_predicted);
  }
  console.log(`\nWrote eval/results/promises-latest.json`);
}

function printConfusion(m: Confusion): void {
  console.log(`\n  truth \\ predicted ${STATUSES.map(s => s.padStart(10)).join('')}`);
  for (const t of STATUSES) console.log(`  ${t.padEnd(17)} ${STATUSES.map(p => String(m[t][p]).padStart(10)).join('')}`);
}

main().catch(err => { console.error(err); process.exit(1); });
