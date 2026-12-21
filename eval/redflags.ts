/**
 * 2026-12-21: red-flag scanner eval. Runs the production scan (scanRedFlags: same
 * prompt, model and settings) on labelled transcript excerpts and scores it.
 * Read-only: it may read chunks from Qdrant and calls the LLM; it never writes to
 * Qdrant or Turso.
 *
 *   npm run eval:redflags                      # every item in eval/redflags.jsonl
 *   npm run eval:redflags -- --limit 5         # first 5 only
 *   npm run eval:redflags -- --no-synthetic    # real labelled items only
 *   npm run eval:redflags -- --file path.jsonl # another set in the same format
 *
 * Writes eval/results/redflags-latest.json.
 */
import { argValue, limitArg, installTokenMeter, meter, llmCostInr, loadJsonl, requireFields, loadChunkBlocks, USD_TO_INR, type Bucket, type ChunkRange } from './common';
import * as fs from 'fs';
import * as path from 'path';
import { scanRedFlags } from '../src/backend/services/groq.service';
import { RED_FLAG_TYPES } from '../src/backend/schemas';
import { packWindows } from '../src/backend/utils/transcript';
import {
  matchFlags, flagCountsByType, severityAgreement, isGrounded, prf, addCounts,
  type Flag, type Counts, type PRF,
} from './scoring';

installTokenMeter();

// ── Labelled set ──────────────────────────────────────────────────────────────

interface RedFlagItem {
  id:         string;
  synthetic?: boolean;
  ticker:     string;
  quarter:    string;
  excerpt?:   string;      // transcript text; wins over `chunks` when both are given
  chunks?:    ChunkRange;  // or a pointer: chunkIndex range of ticker + quarter in Qdrant
  expected:   Flag[];      // [] = the excerpt has no red flags
  notes?:     string;
}

const SEVERITIES = ['Low', 'Medium', 'High'];

function check(item: RedFlagItem, where: string): void {
  requireFields(item, ['id', 'ticker', 'quarter'], where);
  if (!item.excerpt && !item.chunks) throw new Error(`${where}: needs "excerpt" or "chunks"`);
  if (!Array.isArray(item.expected)) throw new Error(`${where}: "expected" is not labelled yet (use [] for no flags)`);
  const seen = new Set<string>();
  for (const f of item.expected) {
    if (!(RED_FLAG_TYPES as readonly string[]).includes(f.flagType)) throw new Error(`${where}: unknown flagType "${f.flagType}"`);
    if (!SEVERITIES.includes(f.severity)) throw new Error(`${where}: severity must be Low, Medium or High`);
    if (seen.has(f.flagType)) throw new Error(`${where}: one expected flag per flagType (production keeps one per type)`);
    seen.add(f.flagType);
    if (!f.evidence) throw new Error(`${where}: ${f.flagType} has no evidence quote`);
    if (item.excerpt && !isGrounded(f.evidence, item.excerpt)) throw new Error(`${where}: ${f.flagType} evidence is not a verbatim quote from the excerpt`);
  }
}

// ── Run ───────────────────────────────────────────────────────────────────────

interface Row {
  id: string; ticker: string; quarter: string; synthetic: boolean;
  expected: Flag[];
  predicted: Array<Flag & { grounded: boolean }>;
  matched: Array<{ flagType: string; expected: string; predicted: string }>;
  false_positives: string[]; false_negatives: string[];
  tokens: Bucket; cost_inr: number; error?: string;
}

async function main() {
  const file = argValue('--file') ?? path.join(__dirname, 'redflags.jsonl');
  const items = loadJsonl<RedFlagItem>(file, check)
    .filter(i => !(process.argv.includes('--no-synthetic') && i.synthetic))
    .slice(0, limitArg());
  if (!items.length) {
    console.error(`${file} has no items. See eval/README.md for the format.`);
    process.exit(1);
  }

  const rows: Row[] = [];
  for (const [n, item] of items.entries()) {
    process.stdout.write(`[${n + 1}/${items.length}] ${item.id} … `);
    try {
      const blocks = item.excerpt ? [item.excerpt] : await loadChunkBlocks(item.ticker, item.quarter, item.chunks!);
      const source = blocks.join('\n\n');
      if (!item.excerpt) {
        for (const f of item.expected) {
          if (!isGrounded(f.evidence, source)) console.warn(`\n  [warn] ${item.id}: ${f.flagType} evidence not found in the stored chunks`);
        }
      }
      // Same windowing as the graph, so a long excerpt is split exactly as a transcript would be.
      const stop = meter();
      const flags = await scanRedFlags(item.ticker, item.quarter, packWindows(blocks));
      const tokens = stop();
      const m = matchFlags(flags, item.expected);
      const predicted = flags.map(f => ({ ...f, grounded: isGrounded(f.evidence, source) }));
      const cost = llmCostInr(tokens);
      rows.push({
        id: item.id, ticker: item.ticker, quarter: item.quarter, synthetic: !!item.synthetic,
        expected: item.expected, predicted,
        matched: m.matched.map(p => ({ flagType: p.exp.flagType, expected: p.exp.severity, predicted: p.pred.severity })),
        false_positives: m.falsePositives.map(f => f.flagType),
        false_negatives: m.falseNegatives.map(f => f.flagType),
        tokens, cost_inr: cost,
      });
      console.log(`tp=${m.matched.length} fp=${m.falsePositives.length} fn=${m.falseNegatives.length}  ₹${cost.toFixed(3)}`);
    } catch (err) {
      console.log(`error: ${String(err).slice(0, 160)}`);
      rows.push({
        id: item.id, ticker: item.ticker, quarter: item.quarter, synthetic: !!item.synthetic,
        expected: item.expected, predicted: [], matched: [], false_positives: [], false_negatives: [],
        tokens: {}, cost_inr: 0, error: String(err),
      });
    }
  }

  const summary = summarise(rows);
  const outDir = path.join(__dirname, 'results');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'redflags-latest.json'), JSON.stringify({ summary, rows }, null, 2));
  print(summary);
  console.log(`\nWrote eval/results/redflags-latest.json`);
}

function summarise(rows: Row[]) {
  const ok = rows.filter(r => !r.error);
  const byType: Record<string, Counts> = Object.fromEntries(RED_FLAG_TYPES.map(t => [t, { tp: 0, fp: 0, fn: 0 }]));
  for (const r of ok) {
    const m = matchFlags(r.predicted, r.expected);
    for (const [t, c] of Object.entries(flagCountsByType(m))) byType[t] = addCounts(byType[t] ?? { tp: 0, fp: 0, fn: 0 }, c);
  }
  const perCategory: Record<string, PRF> = Object.fromEntries(Object.entries(byType).map(([t, c]) => [t, prf(c)]));
  const overall = prf(Object.values(byType).reduce(addCounts, { tp: 0, fp: 0, fn: 0 }));
  const pairs = ok.flatMap(r => matchFlags(r.predicted, r.expected).matched);
  const clean = ok.filter(r => !r.expected.length);
  const predicted = ok.flatMap(r => r.predicted);
  const totalCost = ok.reduce((s, r) => s + r.cost_inr, 0);
  return {
    run_at:            new Date().toISOString(),
    items:             rows.length,
    errors:            rows.length - ok.length,
    synthetic_items:   rows.filter(r => r.synthetic).length,
    overall_micro:     overall,
    per_category:      perCategory,
    clean_items:       { n: clean.length, with_any_flag: clean.filter(r => r.predicted.length).length,
                         rate: clean.length ? clean.filter(r => r.predicted.length).length / clean.length : null },
    severity:          severityAgreement(pairs),
    evidence_grounded: { n: predicted.length, grounded: predicted.filter(p => p.grounded).length,
                         rate: predicted.length ? predicted.filter(p => p.grounded).length / predicted.length : null },
    cost_inr_per_item: ok.length ? totalCost / ok.length : 0,
    cost_inr_total:    totalCost,
    usd_to_inr:        USD_TO_INR,
    models:            { main: process.env.GROQ_MODEL, fast: process.env.GROQ_FAST_MODEL },
  };
}

function print(s: ReturnType<typeof summarise>): void {
  const pct = (x: number | null) => (x == null ? '  n/a' : `${(x * 100).toFixed(1)}%`.padStart(6));
  console.log('\n── Summary ──');
  console.log(`Items:                ${s.items} (${s.errors} errors, ${s.synthetic_items} synthetic)`);
  console.log(`Overall (micro):      P ${pct(s.overall_micro.precision)}  R ${pct(s.overall_micro.recall)}  F1 ${pct(s.overall_micro.f1)}  (tp ${s.overall_micro.tp}, fp ${s.overall_micro.fp}, fn ${s.overall_micro.fn})`);
  console.log(`Clean items flagged:  ${s.clean_items.with_any_flag}/${s.clean_items.n} ${pct(s.clean_items.rate)}`);
  console.log(`Severity agreement:   exact ${pct(s.severity.exact)}  within one level ${pct(s.severity.withinOne)}  (${s.severity.n} matched flags)`);
  console.log(`Evidence grounded:    ${s.evidence_grounded.grounded}/${s.evidence_grounded.n} ${pct(s.evidence_grounded.rate)}`);
  console.log(`Cost per item:        ₹${s.cost_inr_per_item.toFixed(3)} (₹${s.cost_inr_total.toFixed(2)} total)`);
  console.log('\nPer category                     P       R      F1    tp  fp  fn');
  for (const [t, c] of Object.entries(s.per_category)) {
    console.log(`  ${t.padEnd(30)} ${pct(c.precision)}  ${pct(c.recall)}  ${pct(c.f1)}  ${String(c.tp).padStart(3)} ${String(c.fp).padStart(3)} ${String(c.fn).padStart(3)}`);
  }
}

main().catch(err => { console.error(err); process.exit(1); });
