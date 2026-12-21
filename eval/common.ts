/**
 * 2026-12-21: shared by the eval runners. Prices, Groq token metering, CLI flags,
 * JSONL loading and read-only transcript lookup in Qdrant.
 */
import * as dotenv from 'dotenv';
import * as fs from 'fs';
import * as path from 'path';
dotenv.config({ path: path.resolve(process.cwd(), '.env.local'), quiet: true });
import { ChatGroq } from '@langchain/groq';
import { scrollChunks, type ChunkPayload } from '../src/backend/services/qdrant.service';
import { chunkBlocks, orderChunks } from '../src/backend/utils/transcript';

// ── Prices ────────────────────────────────────────────────────────────────────

// USD per 1M tokens. Check these against https://groq.com/pricing before quoting a number.
export const LLM_PRICES: Record<string, { input: number; output: number }> = {
  'openai/gpt-oss-120b': { input: 0.15, output: 0.60 },
  'openai/gpt-oss-20b':  { input: 0.075, output: 0.30 },
};
export const USD_TO_INR = Number(process.env.EVAL_USD_TO_INR) || 88;

// ── Token metering ────────────────────────────────────────────────────────────

// The pipeline's output parsers drop usage metadata, so wrap ChatGroq.invoke in
// this process only. The app's own code is untouched.
export type Bucket = Record<string, { input: number; output: number }>;
let bucket: Bucket = {};
let installed = false;

export function installTokenMeter(): void {
  if (installed) return;
  installed = true;
  const proto = ChatGroq.prototype as unknown as { invoke: (...a: unknown[]) => Promise<unknown>; model: string };
  const originalInvoke = proto.invoke;
  proto.invoke = async function (this: { model: string }, ...args: unknown[]) {
    const res = await originalInvoke.apply(this, args) as { usage_metadata?: { input_tokens?: number; output_tokens?: number } };
    const u = res?.usage_metadata;
    if (u) {
      const b = (bucket[this.model] ??= { input: 0, output: 0 });
      b.input  += u.input_tokens ?? 0;
      b.output += u.output_tokens ?? 0;
    }
    return res;
  };
}

/** Starts a new count; the returned function ends it and gives the tokens used since. */
export function meter(): () => Bucket {
  bucket = {};
  return () => { const b = bucket; bucket = {}; return b; };
}

export function llmCostUsd(b: Bucket): number {
  return Object.entries(b).reduce((sum, [model, t]) => {
    const p = LLM_PRICES[model];
    if (!p) { console.warn(`[eval] no price for ${model}, counted as 0`); return sum; }
    return sum + (t.input * p.input + t.output * p.output) / 1e6;
  }, 0);
}

export const llmCostInr = (b: Bucket) => llmCostUsd(b) * USD_TO_INR;

// ── CLI ───────────────────────────────────────────────────────────────────────

export function argValue(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i > -1 ? process.argv[i + 1] : undefined;
}

export function limitArg(): number {
  const v = argValue('--limit');
  return v ? Number(v) : Infinity;
}

// ── Labelled sets ─────────────────────────────────────────────────────────────

/** One JSON object per line; blank lines and lines starting with // are skipped. */
export function loadJsonl<T>(file: string, check: (item: T, where: string) => void): T[] {
  if (!fs.existsSync(file)) return [];
  const name = file.split(/[\\/]/).pop();
  return fs.readFileSync(file, 'utf8')
    .split('\n')
    .map((l, i) => ({ l: l.trim(), n: i + 1 }))
    .filter(({ l }) => l && !l.startsWith('//'))
    .map(({ l, n }) => {
      const item = JSON.parse(l) as T;
      check(item, `${name} line ${n}`);
      return item;
    });
}

export function requireFields<T extends object>(item: T, keys: Array<keyof T>, where: string): void {
  for (const k of keys) {
    if (item[k] == null || item[k] === '') throw new Error(`${where}: missing "${String(k)}"`);
  }
}

// ── Transcript text ───────────────────────────────────────────────────────────

/** Inclusive range of chunkIndex values within one ticker + quarter. */
export interface ChunkRange { from: number; to: number }

/**
 * Read-only: the chunks of one quarter with chunkIndex in [from, to], in transcript
 * order, as the speaker-labelled blocks the production graphs feed the model.
 * `roles` keeps only those speakers (the promise graph reads management only).
 */
export async function loadChunkBlocks(
  ticker: string, quarter: string, range: ChunkRange, roles?: Set<ChunkPayload['speakerRole']>,
): Promise<string[]> {
  const chunks = (await scrollChunks({ ticker, quarters: [quarter] }, 2000))
    .filter(c => typeof c.chunkIndex === 'number' && c.chunkIndex >= range.from && c.chunkIndex <= range.to)
    .filter(c => !roles || roles.has(c.speakerRole));
  if (!chunks.length) throw new Error(`no chunks for ${ticker} ${quarter} [${range.from}..${range.to}] in Qdrant`);
  return chunkBlocks(orderChunks(chunks));
}

/** Chunks of one quarter, in transcript order (chunks without chunkIndex are dropped). */
export async function quarterChunks(ticker: string, quarter: string): Promise<ChunkPayload[]> {
  return orderChunks((await scrollChunks({ ticker, quarters: [quarter] }, 2000)).filter(c => typeof c.chunkIndex === 'number'));
}
