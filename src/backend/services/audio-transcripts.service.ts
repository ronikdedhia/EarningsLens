// 2026-12-21: same-day call analysis from the audio recording (README "Call audio"). The daily job
// finds "audio recording of the earnings call" announcements in daily_filings for deep companies,
// downloads the recording, transcribes it with Groq Whisper and ingests it as a PROVISIONAL
// transcript (quarter_index.transcript_kind = 'audio'). The written transcript, when filed, replaces
// it (ingest graph). Pure parsing is in utils/audio-call.ts; HTTP, ffmpeg and PDF access are passed
// in (AudioDeps) so tests never touch the network.
import { execFile } from 'child_process';
import { promisify } from 'util';
import { mkdtemp, writeFile, readFile, readdir, rm } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import {
  db, getCompany, getTranscriptStatus, registerAudioQuarter, registerQuarter, watchedTickers, getRedFlags, getPromises,
} from './turso.service';
import { runIngestion } from './ingestion.service';
import { withLlmSlot, DailyLimitError } from './llm';
import { countAudio } from './usage.service';
import { escapeHtml } from './telegram.service';
import { istDate, addDays } from './nse.service';
import { isNseTranscript } from './concall-discovery.service';
import { fetchPdfText } from '../utils/pdf';
import {
  isAudioRecordingFiling, extractUrls, pickAudioLink, audioLinksFromHtml, mediaKindFromContentType, isMediaUrl,
  isPublicHttpUrl, quarterForCall, splitPlan, ffmpegSplitArgs, whisperParagraphs, formatAudioReady,
  type AudioLink, type WhisperResponse,
} from '../utils/audio-call';

export const DEFAULT_WHISPER_MODEL = 'whisper-large-v3-turbo';
const GROQ_TRANSCRIBE_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';
// Groq: 25 MB per uploaded file (https://console.groq.com/docs/speech-to-text). Leave room for the
// multipart envelope.
const GROQ_MAX_UPLOAD = 24 * 1024 * 1024;
const PAGE_MAX_BYTES = 3 * 1024 * 1024;
// Recordings are disclosed within 24 h; three days covers a missed or late daily run.
const LOOKBACK_DAYS = 3;
const MAX_TRIES = 3;
// A one-hour call is ~50k characters; anything this short is a failed or partial transcription.
const MIN_TRANSCRIPT_CHARS = 2000;
const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

export function whisperModel(): string {
  return process.env.GROQ_WHISPER_MODEL || DEFAULT_WHISPER_MODEL;
}
function maxDownloadBytes(): number {
  const mb = Number(process.env.AUDIO_MAX_MB);
  return (Number.isFinite(mb) && mb > 0 ? mb : 300) * 1024 * 1024;
}
function downloadTimeoutMs(): number {
  const s = Number(process.env.AUDIO_DOWNLOAD_TIMEOUT_SECONDS);
  return (Number.isFinite(s) && s > 0 ? s : 300) * 1000;
}
const mb = (n: number) => (n / 1024 / 1024).toFixed(1);

// ── I/O seams ─────────────────────────────────────────────────────────────────

export interface AudioDeps {
  fetcher: typeof fetch;
  /** Runs a program (ffmpeg); rejects when it can't be started or exits non-zero. */
  exec:    (file: string, args: string[]) => Promise<unknown>;
  pdfText: (url: string) => Promise<string>;
}
const execFileAsync = promisify(execFile);
export const defaultDeps: AudioDeps = {
  fetcher: (...a) => fetch(...a),
  exec:    (file, args) => execFileAsync(file, args, { maxBuffer: 10 * 1024 * 1024, timeout: 15 * 60_000 }),
  pdfText: fetchPdfText,
};

// ── Download ──────────────────────────────────────────────────────────────────

export interface Downloaded { buffer: Buffer; contentType: string; url: string }

/** GET with a byte cap (checked on Content-Length and while streaming) and a timeout. */
export async function downloadCapped(url: string, maxBytes: number, timeoutMs: number, fetcher: typeof fetch): Promise<Downloaded> {
  if (!isPublicHttpUrl(url)) throw new Error(`refusing to fetch ${url}`);
  const res = await fetcher(url, {
    headers: { 'User-Agent': BROWSER_UA, Accept: '*/*' },
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
  });
  const host = (() => { try { return new URL(url).hostname; } catch { return url; } })();
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${host}`);
  const finalUrl = res.url || url;
  if (!isPublicHttpUrl(finalUrl)) throw new Error(`redirected to ${finalUrl}`);
  const declared = Number(res.headers.get('content-length'));
  if (declared > maxBytes) throw new Error(`${mb(declared)} MB at ${host}, over the ${mb(maxBytes)} MB cap (AUDIO_MAX_MB)`);
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = res.body?.getReader();
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`over the ${mb(maxBytes)} MB cap (AUDIO_MAX_MB) at ${host}`);
      }
      chunks.push(value);
    }
  }
  return { buffer: Buffer.concat(chunks), contentType: res.headers.get('content-type') ?? '', url: finalUrl };
}

/**
 * The recording behind a link: downloaded directly, or found on the company page the link points to
 * (one level deep; up to two candidate files tried).
 */
export async function resolveAudio(link: Exclude<AudioLink, { kind: 'unsupported' }>, quarter: string, deps: AudioDeps): Promise<Downloaded> {
  const max = maxDownloadBytes(), timeout = downloadTimeoutMs();
  const first = await downloadCapped(link.url, link.kind === 'media' ? max : Math.max(max, PAGE_MAX_BYTES), timeout, deps.fetcher);
  const kind = mediaKindFromContentType(first.contentType, first.url);
  if (kind === 'media') return first;
  if (kind !== 'page') throw new Error(`${first.url} is ${first.contentType || 'an unknown type'}, not audio or a web page`);
  const candidates = audioLinksFromHtml(first.buffer.toString('utf8'), first.url, quarter);
  if (!candidates.length) throw new Error(`no audio file linked on ${first.url}`);
  let lastErr: unknown = null;
  for (const url of candidates.slice(0, 2)) {
    try {
      const d = await downloadCapped(url, max, timeout, deps.fetcher);
      if (mediaKindFromContentType(d.contentType, d.url) === 'media') return d;
      lastErr = new Error(`${url} returned ${d.contentType || 'no content type'}`);
    } catch (err) { lastErr = err; }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

// ── Transcription ─────────────────────────────────────────────────────────────

const EXT_BY_TYPE: Record<string, string> = {
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/m4a': 'm4a', 'audio/aac': 'm4a',
  'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav', 'audio/ogg': 'ogg', 'audio/webm': 'webm', 'audio/flac': 'flac', 'video/mp4': 'mp4', 'video/webm': 'webm',
};
/** File name for the upload; Groq reads the format from its extension. */
export function uploadName(url: string, contentType: string): string {
  if (isMediaUrl(url)) return path.basename(new URL(url).pathname);
  return `audio.${EXT_BY_TYPE[contentType.split(';')[0].trim().toLowerCase()] ?? 'mp3'}`;
}

/** One Groq Whisper request (OpenAI-compatible). 429s are waited out / become DailyLimitError in withLlmSlot. */
export async function whisperRequest(file: Buffer, filename: string, prompt: string, fetcher: typeof fetch): Promise<WhisperResponse> {
  const key = process.env.GROQ_API_KEY;
  if (!key) throw new Error('GROQ_API_KEY is not set');
  return withLlmSlot(async () => {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(file)]), filename);
    form.append('model', whisperModel());
    form.append('response_format', 'verbose_json');
    // Indian listed companies hold their calls in English; naming it improves accuracy and speed
    form.append('language', 'en');
    form.append('temperature', '0');
    if (prompt) form.append('prompt', prompt);
    const res = await fetcher(GROQ_TRANSCRIBE_URL, {
      method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: form, signal: AbortSignal.timeout(10 * 60_000),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const msg = (() => { try { return JSON.parse(body)?.error?.message ?? body; } catch { return body; } })();
      throw Object.assign(new Error(`Groq Whisper HTTP ${res.status}: ${String(msg).slice(0, 300)}`), { status: res.status });
    }
    return await res.json() as WhisperResponse;
  });
}

export async function hasFfmpeg(deps: AudioDeps): Promise<boolean> {
  try { await deps.exec('ffmpeg', ['-version']); return true; } catch { return false; }
}

/**
 * Text and length of a recording. Files over Groq's upload limit are cut into 20-minute mono MP3
 * pieces with ffmpeg (present on GitHub's ubuntu runners); without ffmpeg they fail with a clear
 * message. Pieces are joined in order; a word cut at a boundary may be garbled.
 */
export async function transcribeAudio(audio: Downloaded, prompt: string, deps: AudioDeps): Promise<{ text: string; seconds: number; pieces: number }> {
  if (splitPlan(audio.buffer.length, GROQ_MAX_UPLOAD) === 'direct') {
    const r = await whisperRequest(audio.buffer, uploadName(audio.url, audio.contentType), prompt, deps.fetcher);
    countAudio(r.duration ?? 0);
    return { text: whisperParagraphs(r), seconds: r.duration ?? 0, pieces: 1 };
  }
  if (!(await hasFfmpeg(deps))) {
    throw new Error(`recording is ${mb(audio.buffer.length)} MB, over Groq's 25 MB limit, and ffmpeg isn't installed to split it`);
  }
  const dir = await mkdtemp(path.join(tmpdir(), 'el-audio-'));
  try {
    const input = path.join(dir, uploadName(audio.url, audio.contentType).replace(/[^\w.-]/g, '_'));
    await writeFile(input, audio.buffer);
    await deps.exec('ffmpeg', ffmpegSplitArgs(input, path.join(dir, 'piece-%03d.mp3')));
    const pieces = (await readdir(dir)).filter(f => /^piece-\d+\.mp3$/.test(f)).sort();
    if (!pieces.length) throw new Error('ffmpeg produced no audio pieces');
    const texts: string[] = [];
    let seconds = 0;
    for (const p of pieces) {
      // Each piece is sent with the previous text's end as the prompt, so names stay spelled the same
      const r = await whisperRequest(await readFile(path.join(dir, p)), p, texts.length ? texts[texts.length - 1].slice(-600) : prompt, deps.fetcher);
      countAudio(r.duration ?? 0);
      seconds += r.duration ?? 0;
      texts.push(whisperParagraphs(r));
    }
    return { text: texts.join('\n\n'), seconds, pieces: pieces.length };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// ── Job step ──────────────────────────────────────────────────────────────────

interface Candidate {
  ticker: string; filingDate: string; title: string; category: string; pdfUrl: string; textContent: string;
  transcript: string | null; audioUrl: string; audioSeconds: number | null; tries: number;
}

/** Deep-company announcements from the last few days that look like call recordings and aren't done. */
async function audioCandidates(today: string): Promise<Candidate[]> {
  const { rows } = await db().execute({
    sql: `SELECT f.ticker, f.filing_date, f.title, f.category, f.pdf_url, f.text_content,
                 a.transcript, a.audio_url, a.audio_seconds, a.tries
          FROM daily_filings f
          JOIN companies c ON c.ticker = f.ticker AND c.tier = 'deep'
          LEFT JOIN audio_calls a ON a.filing_url = f.pdf_url
          WHERE f.filing_date >= ?
            AND (f.title LIKE '%audio%' OR f.title LIKE '%recording%' OR f.title LIKE '%webcast%')
            AND (a.filing_url IS NULL OR (a.status = 'failed' AND a.tries < ?))
          ORDER BY c.watch DESC, f.filing_date DESC, f.ticker`,
    args: [addDays(today, -LOOKBACK_DAYS), MAX_TRIES],
  });
  return rows.map(r => ({
    ticker: String(r.ticker), filingDate: String(r.filing_date), title: String(r.title ?? ''), category: String(r.category ?? ''),
    pdfUrl: String(r.pdf_url), textContent: String(r.text_content ?? ''), transcript: (r.transcript as string) || null,
    audioUrl: String(r.audio_url ?? ''), audioSeconds: r.audio_seconds == null ? null : Number(r.audio_seconds), tries: Number(r.tries ?? 0),
  })).filter(c => isAudioRecordingFiling(c.title, c.category));
}

async function attemptsToday(today: string): Promise<number> {
  const { rows } = await db().execute({ sql: 'SELECT COUNT(*) AS n FROM audio_calls WHERE attempted_on = ?', args: [today] });
  return Number(rows[0]?.n ?? 0);
}

async function record(c: Pick<Candidate, 'pdfUrl' | 'ticker' | 'filingDate'>, f: {
  quarter: string; status: 'done' | 'failed' | 'skipped'; detail: string; audioUrl?: string; audioSeconds?: number | null;
  transcript?: string | null; attemptedOn?: string; countTry?: boolean;
}): Promise<void> {
  await db().execute({
    sql: `INSERT INTO audio_calls (filing_url, ticker, quarter, filing_date, audio_url, status, detail, tries, audio_seconds, transcript, attempted_on)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (filing_url) DO UPDATE SET
            quarter = excluded.quarter, status = excluded.status, detail = excluded.detail,
            audio_url = CASE WHEN excluded.audio_url != '' THEN excluded.audio_url ELSE audio_calls.audio_url END,
            tries = audio_calls.tries + excluded.tries,
            audio_seconds = COALESCE(excluded.audio_seconds, audio_calls.audio_seconds),
            transcript = COALESCE(excluded.transcript, audio_calls.transcript),
            attempted_on = COALESCE(excluded.attempted_on, audio_calls.attempted_on),
            updated_at = datetime('now')`,
    args: [c.pdfUrl, c.ticker, f.quarter, c.filingDate, f.audioUrl ?? '', f.status, f.detail.slice(0, 500),
      f.countTry ? 1 : 0, f.audioSeconds ?? null, f.transcript ?? null, f.attemptedOn ?? null],
  });
}

/** The audio link from the announcement text, else the attachment itself, else the attachment PDF's text. */
async function findLink(c: Candidate, deps: AudioDeps): Promise<AudioLink | null> {
  if (c.audioUrl) return { url: c.audioUrl, kind: isMediaUrl(c.audioUrl) ? 'media' : 'page' };
  const inText = pickAudioLink(extractUrls(`${c.title}\n${c.textContent}`));
  if (inText && inText.kind !== 'unsupported') return inText;
  if (isMediaUrl(c.pdfUrl)) return { url: c.pdfUrl, kind: 'media' };
  const pdf = await deps.pdfText(c.pdfUrl).catch(() => '');
  return pickAudioLink(extractUrls(pdf)) ?? inText;
}

/**
 * Provisional quarters whose written transcript has since appeared in daily_filings: ingest it now
 * (the ingest graph replaces the audio version) instead of waiting for Friday's refresh.
 */
export async function replaceProvisional(deps: AudioDeps): Promise<{ replaced: string[]; failures: string[] }> {
  const { waitForBackgroundAnalysis } = await import('../graphs/ingest.graph');
  const { rows } = await db().execute(`SELECT ticker, quarter, fiscal_year, published_at FROM quarter_index
    WHERE transcript_kind = 'audio' AND ingested_at IS NOT NULL AND ingested_at != ''`);
  const replaced: string[] = [], failures: string[] = [];
  for (const r of rows) {
    const ticker = String(r.ticker), quarter = String(r.quarter), since = String(r.published_at || '').slice(0, 10);
    const { rows: filings } = await db().execute({
      sql: `SELECT title, category, pdf_url, filed_at, filing_date FROM daily_filings
            WHERE ticker = ? AND filing_date >= ? ORDER BY COALESCE(filed_at, filing_date)`,
      args: [ticker, since],
    });
    const hit = filings.find(f => isNseTranscript({ category: String(f.category ?? ''), text: String(f.title ?? '') })
      && !isAudioRecordingFiling(String(f.title ?? ''), String(f.category ?? '')));
    if (!hit) continue;
    const pdfUrl = String(hit.pdf_url);
    try {
      const text = await deps.pdfText(pdfUrl);
      if (text.trim().length < 200) throw new Error('transcript PDF too short');
      await registerQuarter({ ticker, quarter, fiscalYear: Number(r.fiscal_year), publishedAt: since, pdfUrl,
        transcriptFiledAt: (hit.filed_at as string) || undefined });
      const res = await runIngestion({ ticker, quarter, fiscalYear: Number(r.fiscal_year), publishedAt: String(hit.filing_date),
        source: pdfUrl, transcript: text, kind: 'written' });
      await waitForBackgroundAnalysis();
      if (!res.skipped) replaced.push(`${ticker} ${quarter}`);
    } catch (err) {
      if (err instanceof DailyLimitError) throw err;
      failures.push(`${ticker} ${quarter}: ${String((err as Error).message ?? err).slice(0, 120)}`);
    }
  }
  return { replaced, failures };
}

export interface AudioRunResult {
  done:      string[];
  replaced:  string[];
  messages:  string[];   // Telegram, watched companies only
  failures:  string[];
  stoppedByQuota: boolean;
}

/**
 * The daily step (jobs.service.ts, AUDIO_TRANSCRIBE=1): first swap provisional quarters for written
 * transcripts that have been filed, then transcribe and ingest up to `perDay` recordings
 * (attempts counted per IST day across runs, in audio_calls.attempted_on). Watched companies first.
 */
export async function runAudioTranscripts(perDay = 2, deps: AudioDeps = defaultDeps): Promise<AudioRunResult> {
  const { waitForBackgroundAnalysis } = await import('../graphs/ingest.graph');
  const today = istDate(new Date());
  const out: AudioRunResult = { done: [], replaced: [], messages: [], failures: [], stoppedByQuota: false };
  try {
    const r = await replaceProvisional(deps);
    out.replaced = r.replaced;
    out.failures.push(...r.failures);
  } catch (err) {
    if (err instanceof DailyLimitError) return { ...out, stoppedByQuota: true };
    out.failures.push(`replacing provisional transcripts: ${String((err as Error).message ?? err).slice(0, 120)}`);
  }
  let budget = perDay - await attemptsToday(today);
  const watched = await watchedTickers();
  for (const c of await audioCandidates(today)) {
    const quarter = quarterForCall(c.filingDate, `${c.title}\n${c.textContent}`);
    const label = `${c.ticker} ${quarter}`;
    const stored = await getTranscriptStatus(c.ticker, quarter);
    if (stored?.ingested) {
      await record(c, { quarter, status: 'skipped', detail: stored.kind === 'written' ? 'official transcript already ingested' : 'already transcribed from another announcement' });
      continue;
    }
    let transcript = c.transcript;
    let audioUrl = c.audioUrl;
    let seconds = c.audioSeconds;
    try {
      if (!transcript) {
        const link = await findLink(c, deps);
        if (!link) { await record(c, { quarter, status: 'failed', detail: 'no audio link in the announcement or its attachment', countTry: true }); out.failures.push(`${label}: no audio link`); continue; }
        if (link.kind === 'unsupported') { await record(c, { quarter, status: 'skipped', detail: `${link.reason}: ${link.url}`, audioUrl: link.url }); continue; }
        if (budget <= 0) break;   // the rest wait for tomorrow (AUDIO_PER_DAY)
        budget--;
        await record(c, { quarter, status: 'failed', detail: 'transcribing', audioUrl: link.url, attemptedOn: today, countTry: true });
        const audio = await resolveAudio(link, quarter, deps);
        audioUrl = audio.url;
        const name = (await getCompany(c.ticker))?.name ?? c.ticker;
        const t = await transcribeAudio(audio, `Earnings conference call of ${name} (${c.ticker}), ${quarter}. Indian company; amounts in crore and lakh.`, deps);
        transcript = t.text;
        seconds = t.seconds;
        // Kept before ingestion: if that fails (Groq's daily cap), tomorrow retries without Whisper
        await record(c, { quarter, status: 'failed', detail: `transcribed (${t.pieces} piece${t.pieces > 1 ? 's' : ''}), not yet ingested`, audioUrl, audioSeconds: seconds, transcript });
      } else {
        if (budget <= 0) break;
        budget--;
        await record(c, { quarter, status: 'failed', detail: 'ingesting saved transcript', attemptedOn: today, countTry: true });
      }
      if (transcript.length < MIN_TRANSCRIPT_CHARS) throw new Error(`transcript only ${transcript.length} characters`);
      const fiscalYear = 2000 + Number(quarter.slice(-2));
      await registerAudioQuarter({ ticker: c.ticker, quarter, fiscalYear, publishedAt: c.filingDate, audioUrl });
      const ing = await runIngestion({ ticker: c.ticker, quarter, fiscalYear, publishedAt: c.filingDate, source: audioUrl, transcript, kind: 'audio' });
      await waitForBackgroundAnalysis();
      if (ing.skipped) { await record(c, { quarter, status: 'skipped', detail: ing.message }); continue; }
      await record(c, { quarter, status: 'done', detail: ing.message, audioUrl });
      out.done.push(label);
      if (watched.has(c.ticker)) {
        const [flags, promises] = await Promise.all([getRedFlags(c.ticker, quarter), getPromises(c.ticker, quarter)]);
        out.messages.push(formatAudioReady({ ticker: c.ticker, quarter, audioUrl, minutes: seconds ? seconds / 60 : undefined,
          flags, promises: promises.length }, escapeHtml));
      }
    } catch (err) {
      const msg = String((err as Error).message ?? err).slice(0, 300);
      await record(c, { quarter, status: 'failed', detail: msg, audioUrl }).catch(() => {});
      if (err instanceof DailyLimitError) { out.stoppedByQuota = true; break; }
      out.failures.push(`${label}: ${msg.slice(0, 120)}`);
    }
  }
  return out;
}
