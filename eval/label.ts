/**
 * 2026-12-21: samples real stored output into "to label" files, so the red-flag and
 * promise sets can grow past the synthetic seed items. Read-only: SELECTs from Turso,
 * scrolls/searches Qdrant, and (promise resolution only) embeds the promise quote the
 * way production does. It never writes to Turso or Qdrant and never calls Groq.
 *
 *   npm run eval:label -- --task redflags --n 30
 *   npm run eval:label -- --task promises --n 30   # 30 extraction + 30 resolution items
 *
 * Writes eval/results/to-label-<set>.jsonl (expected fields left null) and a .md copy
 * that is easier to read. See eval/README.md for the labelling workflow.
 */
import { argValue, quarterChunks } from './common';
import * as fs from 'fs';
import * as path from 'path';
import { db } from '../src/backend/services/turso.service';
import { searchChunks, type ChunkPayload } from '../src/backend/services/qdrant.service';
import { embedText } from '../src/backend/services/embedding.service';
import { financialsEvidence } from '../src/backend/services/financials.service';
import { MGMT_ROLES } from '../src/backend/graphs/promises.graph';
import { chunkBlocks, quarterToInt } from '../src/backend/utils/transcript';
import { isGrounded, jaccard } from './scoring';

const CONTEXT_CHUNKS = 3;   // chunks either side of the one holding the stored quote
const RANDOM_SPAN    = 7;   // chunks in a randomly placed excerpt

/** SELECT only, so this script cannot change the database even by mistake. */
async function select<T>(sql: string, args: Array<string | number> = []): Promise<T[]> {
  if (!/^\s*select\b/i.test(sql)) throw new Error('label.ts runs SELECT statements only');
  const { rows } = await db().execute({ sql, args });
  return rows as unknown as T[];
}

// ── Excerpts ──────────────────────────────────────────────────────────────────

interface Excerpt { from: number; to: number; text: string; located: 'exact' | 'approximate' | 'random' }

/** Chunks around the one that holds `quote`, or null when the transcript has no such chunk. */
function excerptAround(chunks: ChunkPayload[], quote: string, roles?: Set<ChunkPayload['speakerRole']>): Excerpt | null {
  // In one chunk, else across a chunk boundary, else the most similar chunk.
  let at = chunks.findIndex(c => isGrounded(quote, c.text));
  if (at < 0) at = chunks.findIndex((c, i) => isGrounded(quote, `${c.text} ${chunks[i + 1]?.text ?? ''}`));
  let located: Excerpt['located'] = 'exact';
  if (at < 0) {
    const scored = chunks.map((c, i) => ({ i, s: jaccard(quote, c.text) })).sort((a, b) => b.s - a.s);
    if (!scored.length || scored[0].s < 0.3) return null;
    at = scored[0].i;
    located = 'approximate';
  }
  return toExcerpt(chunks.slice(Math.max(0, at - CONTEXT_CHUNKS), at + CONTEXT_CHUNKS + 1), located, roles);
}

function randomExcerpt(chunks: ChunkPayload[], roles?: Set<ChunkPayload['speakerRole']>): Excerpt | null {
  if (chunks.length < RANDOM_SPAN) return null;
  const start = Math.floor(Math.random() * (chunks.length - RANDOM_SPAN + 1));
  return toExcerpt(chunks.slice(start, start + RANDOM_SPAN), 'random', roles);
}

function toExcerpt(span: ChunkPayload[], located: Excerpt['located'], roles?: Set<ChunkPayload['speakerRole']>): Excerpt | null {
  const kept = roles ? span.filter(c => roles.has(c.speakerRole)) : span;
  if (!kept.length) return null;
  return { from: span[0].chunkIndex!, to: span[span.length - 1].chunkIndex!, text: chunkBlocks(kept).join('\n\n'), located };
}

const ingestedQuarters = (n: number) =>
  select<{ ticker: string; quarter: string }>(
    `SELECT ticker, quarter FROM quarter_index WHERE ingested_at IS NOT NULL ORDER BY RANDOM() LIMIT ?`, [n]);

/** Excerpts placed at random in random ingested quarters: unbiased by what the model flagged. */
async function randomItems(n: number, roles?: Set<ChunkPayload['speakerRole']>) {
  const out: Array<{ ticker: string; quarter: string; ex: Excerpt }> = [];
  for (const q of await ingestedQuarters(n * 3)) {
    if (out.length >= n) break;
    const ex = randomExcerpt(await quarterChunks(q.ticker, q.quarter), roles);
    if (ex) out.push({ ticker: q.ticker, quarter: q.quarter, ex });
  }
  return out;
}

// ── Red flags ─────────────────────────────────────────────────────────────────

async function labelRedFlags(n: number) {
  // Two thirds around stored flags (checks precision on what was published), one
  // third at random (finds what the scanner misses and flags on clean text).
  const nStored = Math.ceil((n * 2) / 3);
  const stored = await select<{ id: number; ticker: string; quarter: string; evidence: string }>(
    `SELECT id, ticker, quarter, evidence FROM red_flags ORDER BY RANDOM() LIMIT ?`, [nStored]);
  const items: object[] = [];
  for (const f of stored) {
    const ex = excerptAround(await quarterChunks(f.ticker, f.quarter), f.evidence);
    if (!ex) { console.warn(`[label] red flag ${f.id}: quote not found in ${f.ticker} ${f.quarter} chunks, skipped`); continue; }
    items.push(redFlagItem(f.ticker, f.quarter, ex, { red_flag_id: f.id }));
  }
  for (const r of await randomItems(n - items.length)) items.push(redFlagItem(r.ticker, r.quarter, r.ex, {}));
  write('redflags', items);
}

const redFlagItem = (ticker: string, quarter: string, ex: Excerpt, source: object) => ({
  id: `rf-${ticker}-${quarter}-${ex.from}`, synthetic: false, ticker, quarter,
  chunks: { from: ex.from, to: ex.to }, excerpt: ex.text,
  expected: null,
  source: { ...source, located: ex.located },
});

// ── Promises ──────────────────────────────────────────────────────────────────

interface PromiseRow {
  id: number; ticker: string; quarter_promised: string; category: string;
  verbatim_quote: string; timeframe: string; status: string; resolved_in_quarter: string;
}

async function labelPromiseExtraction(n: number) {
  const nStored = Math.ceil((n * 2) / 3);
  // One promise per (ticker, quarter) keeps a single verbose call from filling the sample.
  const sample = await select<PromiseRow>(
    `SELECT id, ticker, quarter_promised, verbatim_quote FROM guidance_promises ORDER BY RANDOM() LIMIT ?`, [nStored * 5]);
  const seen = new Set<string>();
  const stored = sample.filter(p => !seen.has(`${p.ticker}|${p.quarter_promised}`) && seen.add(`${p.ticker}|${p.quarter_promised}`)).slice(0, nStored);
  const items: object[] = [];
  for (const p of stored) {
    const ex = excerptAround(await quarterChunks(p.ticker, p.quarter_promised), p.verbatim_quote, MGMT_ROLES);
    if (!ex) { console.warn(`[label] promise ${p.id}: quote not found in ${p.ticker} ${p.quarter_promised} chunks, skipped`); continue; }
    items.push(extractItem(p.ticker, p.quarter_promised, ex, { promise_id: p.id }));
  }
  for (const r of await randomItems(n - items.length, MGMT_ROLES)) items.push(extractItem(r.ticker, r.quarter, r.ex, {}));
  write('promises-extract', items);
}

const extractItem = (ticker: string, quarter: string, ex: Excerpt, source: object) => ({
  id: `pe-${ticker}-${quarter}-${ex.from}`, synthetic: false, ticker, quarter,
  chunks: { from: ex.from, to: ex.to }, excerpt: ex.text,
  expected: null,
  source: { ...source, located: ex.located },
});

async function labelPromiseResolution(n: number) {
  // Half already resolved (what the site shows as delivered/partial/missed), half still pending.
  const half = Math.ceil(n / 2);
  const cols = `id, ticker, quarter_promised, category, verbatim_quote, timeframe, status, resolved_in_quarter`;
  const rows = [
    ...await select<PromiseRow>(`SELECT ${cols} FROM guidance_promises WHERE status != 'pending' ORDER BY RANDOM() LIMIT ?`, [half]),
    ...await select<PromiseRow>(`SELECT ${cols} FROM guidance_promises WHERE status = 'pending' ORDER BY RANDOM() LIMIT ?`, [n]),
  ].slice(0, n);
  const items: object[] = [];
  for (const p of rows) {
    const later = p.resolved_in_quarter || await latestQuarterAfter(p.ticker, p.quarter_promised);
    if (!later) { console.warn(`[label] promise ${p.id}: no later quarter ingested, skipped`); continue; }
    const evidence = await resolutionEvidence(p.ticker, later, p.verbatim_quote);
    if (!evidence) { console.warn(`[label] promise ${p.id}: no evidence in ${later}, skipped`); continue; }
    items.push({
      id: `pr-${p.id}-${later}`, synthetic: false, ticker: p.ticker,
      promise: { quote: p.verbatim_quote, category: p.category, timeframe: p.timeframe, quarter_promised: p.quarter_promised },
      later_quarter: later, later_excerpt: evidence,
      expected_status: null,
      source: { promise_id: p.id },
    });
  }
  write('promises-resolve', items);
}

async function latestQuarterAfter(ticker: string, quarter: string): Promise<string | null> {
  const qs = await select<{ quarter: string }>(`SELECT quarter FROM quarter_index WHERE ticker = ? AND ingested_at IS NOT NULL`, [ticker]);
  const after = qs.map(q => q.quarter).filter(q => quarterToInt(q) > quarterToInt(quarter));
  return after.sort((a, b) => quarterToInt(b) - quarterToInt(a))[0] ?? null;
}

/** The same evidence resolveNode in promises.graph.ts gives the model: reported figures + top 10 chunks. */
async function resolutionEvidence(ticker: string, quarter: string, quote: string): Promise<string> {
  const reported = await financialsEvidence(ticker, quarter).catch(() => '');
  const hits = await searchChunks(await embedText(quote), { ticker, quarters: [quarter] }, 10);
  const transcript = hits
    .map(h => h.payload as unknown as ChunkPayload)
    .map(c => `[${c.speakerRole} ${c.speakerName ?? ''}] ${c.text}`)
    .join('\n\n');
  return [reported, transcript].filter(s => s.trim()).join('\n\n');
}

// ── Output ────────────────────────────────────────────────────────────────────

function write(set: string, items: object[]): void {
  // A random excerpt can land on one already sampled; keep the first.
  const ids = new Set<string>();
  items = items.filter(i => { const id = (i as { id: string }).id; return !ids.has(id) && !!ids.add(id); });
  const outDir = path.join(__dirname, 'results');
  fs.mkdirSync(outDir, { recursive: true });
  const base = path.join(outDir, `to-label-${set}`);
  fs.writeFileSync(`${base}.jsonl`, items.map(i => JSON.stringify(i)).join('\n') + (items.length ? '\n' : ''));
  const md = items.map(i => {
    const it = i as { id: string; excerpt?: string; later_excerpt?: string; promise?: { quote: string; timeframe: string } };
    const head = it.promise ? `Promise: "${it.promise.quote}" (${it.promise.timeframe})\n\n` : '';
    return `## ${it.id}\n\n${head}${it.excerpt ?? it.later_excerpt ?? ''}\n`;
  }).join('\n');
  fs.writeFileSync(`${base}.md`, `# To label: ${set}\n\n${md}`);
  console.log(`Wrote ${items.length} items to eval/results/to-label-${set}.jsonl (and .md)`);
}

async function main() {
  const task = argValue('--task');
  const n = Number(argValue('--n') ?? 30);
  if (!Number.isInteger(n) || n < 1) throw new Error('--n must be a positive integer');
  if (task === 'redflags') await labelRedFlags(n);
  else if (task === 'promises') { await labelPromiseExtraction(n); await labelPromiseResolution(n); }
  else throw new Error('--task must be redflags or promises');
}

main().catch(err => { console.error(err); process.exit(1); });
