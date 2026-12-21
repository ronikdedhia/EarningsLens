// 2026-12-21: same-day call analysis from the audio recording. SEBI LODR makes listed companies
// publish the audio of an earnings call within 24 hours (the written transcript follows days later),
// usually as an NSE announcement "Audio recording of the Earnings Call" with the link in the
// attachment or the announcement text. Pure helpers only; I/O is in services/audio-transcripts.service.ts.
import type { ParsedTurn } from './speaker-parser';
import { quarterToInt } from './transcript';

// ── Detection ─────────────────────────────────────────────────────────────────

const AUDIO_WORDS   = /\baudio\b|\b(audio|video|call) recording\b|\brecording of\b|\bwebcast\b/i;
const CALL_CONTEXT  = /earnings|con\.? ?call|concall|conference call|investors?\b|analysts?\b|results?\b/i;
// Written transcripts, shareholder meetings and "the call will be held on …" notices are not recordings
const NOT_RECORDING = /\btranscript\b|\b(agm|egm)\b|annual general meeting|extra-?ordinary general meeting|postal ballot|\bschedul|will be held|to be held|proposed to be held/i;

/** An NSE/BSE announcement that discloses the audio (or video) recording of an earnings/investor call. */
export function isAudioRecordingFiling(title: string, exchangeCategory = ''): boolean {
  const text = `${exchangeCategory} ${title}`;
  return AUDIO_WORDS.test(text) && CALL_CONTEXT.test(text) && !NOT_RECORDING.test(text);
}

// ── Links ─────────────────────────────────────────────────────────────────────

const MEDIA_EXT = /\.(mp3|m4a|wav|mp4|aac|ogg|oga|webm|mpeg|mpga|flac)$/i;
const EXCHANGE_HOSTS = /(^|\.)(nseindia\.(com|in)|bseindia\.com|sebi\.gov\.in)$/i;
const UNSUPPORTED_HOSTS = /(^|\.)(youtube\.com|youtu\.be|vimeo\.com|zoom\.us|webex\.com|teams\.microsoft\.com)$/i;

/**
 * Links come from company filings, so only public http(s) hosts are fetched: no other schemes,
 * localhost, or private/link-local IP literals (the job runner's own network).
 */
export function isPublicHttpUrl(url: string): boolean {
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password) return false;
  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || !h.includes('.') && !h.includes(':')) return false;
  if (/^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)) return false;
  if (h.includes(':') && /^(::1?$|f[cd]|fe80)/.test(h)) return false;
  return true;
}

export function isMediaUrl(url: string): boolean {
  try { return MEDIA_EXT.test(new URL(url).pathname); } catch { return false; }
}

/**
 * pdf-parse breaks long URLs across lines ("https://x.com/investors/\naudio/q2.mp3"). A line break
 * right after a URL is joined when the URL clearly continues: it ends in / - _ = ? & . or the next
 * token has a path character or a media extension. Ordinary words after a URL are left alone.
 */
export function joinBrokenUrls(text: string): string {
  let out = text;
  for (let i = 0; i < 3; i++) {
    const next = out.replace(/(https?:\/\/[^\s]+)\r?\n[ \t]*([^\s]+)/gi, (all, url: string, cont: string) =>
      /[/\-_=?&.]$/.test(url) || /[/=&]/.test(cont) || MEDIA_EXT.test(cont.replace(/[.,;)]+$/, '')) ? url + cont : all);
    if (next === out) break;
    out = next;
  }
  return out;
}

/** Every http(s)/www link in announcement or PDF text, cleaned and de-duplicated, in order. */
export function extractUrls(text: string): string[] {
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const m of joinBrokenUrls(text).matchAll(/\b(?:https?:\/\/|www\.)[^\s<>"'()[\]{}]+/gi)) {
    let u = m[0].replace(/[.,;:!?'"]+$/, '');
    if (/^www\./i.test(u)) u = `https://${u}`;
    try { u = new URL(u).toString(); } catch { continue; }
    if (!seen.has(u)) { seen.add(u); urls.push(u); }
  }
  return urls;
}

export type AudioLink =
  | { url: string; kind: 'media' | 'page' }
  | { url: string; kind: 'unsupported'; reason: string };

const PAGE_HINT = /audio|recording|webcast|con-?call|earnings|call|investor|analyst|result/i;

/**
 * The link to try: a direct media file first, then a company page that probably lists it, else a
 * video-platform link (reported as unsupported: no downloader for those). Exchange links (the
 * filing itself) and bare home pages are ignored.
 */
export function pickAudioLink(urls: string[]): AudioLink | null {
  let best: { url: string; score: number } | null = null;
  let unsupported: string | null = null;
  for (const url of urls) {
    let u: URL;
    try { u = new URL(url); } catch { continue; }
    if (!isPublicHttpUrl(url) || EXCHANGE_HOSTS.test(u.hostname)) continue;
    if (UNSUPPORTED_HOSTS.test(u.hostname)) { unsupported ??= url; continue; }
    const score = MEDIA_EXT.test(u.pathname) ? 3 : PAGE_HINT.test(u.pathname + u.search) ? 2 : u.pathname.length > 1 ? 1 : 0;
    if (score > 0 && (!best || score > best.score)) best = { url, score };
  }
  if (best) return { url: best.url, kind: best.score === 3 ? 'media' : 'page' };
  return unsupported ? { url: unsupported, kind: 'unsupported', reason: 'video-platform link (YouTube/Zoom/…), not a downloadable file' } : null;
}

/** "Q2FY27" → strings an investor page might use in a file name: q2fy27, q2-fy27, q2_fy27, q2fy2027. */
function quarterTokens(quarter: string): string[] {
  const m = quarter.match(/^Q([1-4])FY(\d{2})$/);
  if (!m) return [];
  const [, q, yy] = m;
  return [`q${q}fy${yy}`, `q${q}-fy${yy}`, `q${q}_fy${yy}`, `q${q} fy${yy}`, `q${q}fy20${yy}`, `q${q}-fy20${yy}`];
}

/**
 * Media links on a company page (href/src/content attributes), resolved against the page URL.
 * Links naming the quarter come first, then ones that look like call recordings; otherwise page order
 * (investor pages usually list the latest recording first).
 */
export function audioLinksFromHtml(html: string, pageUrl: string, quarter = ''): string[] {
  const found: string[] = [];
  for (const m of html.matchAll(/\b(?:href|src|data-src|content)\s*=\s*["']([^"']+)["']/gi)) {
    let u: string;
    try { u = new URL(m[1].replace(/&amp;/g, '&').trim(), pageUrl).toString(); } catch { continue; }
    if (isMediaUrl(u) && isPublicHttpUrl(u) && !found.includes(u)) found.push(u);
  }
  const tokens = quarterTokens(quarter);
  const score = (u: string) => {
    const s = decodeURIComponent(u).toLowerCase();
    return (tokens.some(t => s.includes(t)) ? 2 : 0) + (/audio|call|earnings|concall|recording/.test(s) ? 1 : 0);
  };
  return found.map((u, i) => ({ u, i, s: score(u) })).sort((a, b) => b.s - a.s || a.i - b.i).map(x => x.u);
}

/** What a download returned: an audio/video file, an HTML page (look inside it for the file), or neither. */
export function mediaKindFromContentType(contentType: string | null | undefined, url: string): 'media' | 'page' | 'other' {
  const ct = (contentType ?? '').toLowerCase();
  if (/^(audio|video)\//.test(ct)) return 'media';
  if (/text\/html|application\/xhtml/.test(ct)) return 'page';
  if ((!ct || /octet-stream|binary|application\/(mp4|ogg)/.test(ct)) && isMediaUrl(url)) return 'media';
  return 'other';
}

// ── Quarter ───────────────────────────────────────────────────────────────────

const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

function quarterFromPeriodEnd(month: number, year: number): string | null {
  const q = ({ 6: 1, 9: 2, 12: 3, 3: 4 } as Record<number, number>)[month];
  if (!q) return null;
  const fy = q === 4 ? year : year + 1;
  return `Q${q}FY${String(fy).slice(-2)}`;
}

/** The last quarter that ended before `date` (YYYY-MM-DD): calls follow results by days to weeks. */
export function lastEndedQuarter(date: string): string {
  const [y, m] = date.split('-').map(Number);
  if (m <= 3) return `Q3FY${String(y).slice(-2)}`;
  if (m <= 6) return `Q4FY${String(y).slice(-2)}`;
  if (m <= 9) return `Q1FY${String(y + 1).slice(-2)}`;
  return `Q2FY${String(y + 1).slice(-2)}`;
}

/**
 * Which quarter's call this is. The announcement text wins when it names the quarter ("Q2 FY27",
 * "Q2 & H1 FY2027", "quarter ended September 30, 2026") and that quarter is the last one ended or the
 * one before (a later mention can be a year-ago comparison); otherwise the last quarter ended.
 */
export function quarterForCall(filingDate: string, text: string): string {
  const fallback = lastEndedQuarter(filingDate);
  const candidates: string[] = [];
  const q = text.match(/\bQ([1-4])\s*(?:[&/-]\s*(?:H[12]|9M)\s*)?(?:FY|F\.Y\.)\s*'?(\d{4}|\d{2})\b/i);
  if (q) candidates.push(`Q${q[1]}FY${q[2].slice(-2)}`);
  const ended = text.match(/(?:quarter|period|months|year)[a-z ]{0,30}?ended(?: on)?\s+(?:(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]{3})[a-z]*,?\s+(\d{4})|([a-z]{3})[a-z]*\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4}))/i);
  if (ended) {
    const mon = MONTHS[(ended[2] ?? ended[4]).toLowerCase()];
    const year = Number(ended[3] ?? ended[6]);
    const fromEnd = mon ? quarterFromPeriodEnd(mon, year) : null;
    if (fromEnd) candidates.push(fromEnd);
  }
  const limit = quarterToInt(fallback);
  return candidates.find(c => { const n = quarterToInt(c); return n <= limit && n >= limit - 1; }) ?? fallback;
}

// ── Transcription ─────────────────────────────────────────────────────────────

/** 'direct' when one request can take the file, else 'split' (needs ffmpeg). */
export function splitPlan(sizeBytes: number, maxBytes: number): 'direct' | 'split' {
  return sizeBytes <= maxBytes ? 'direct' : 'split';
}

/**
 * ffmpeg: audio only, mono 16 kHz (what Whisper resamples to anyway), 64 kbit/s MP3, cut into
 * `segmentSeconds` pieces (20 min ≈ 9.6 MB, well under Groq's 25 MB per request).
 */
export function ffmpegSplitArgs(input: string, outPattern: string, segmentSeconds = 1200): string[] {
  return ['-hide_banner', '-loglevel', 'error', '-y', '-i', input, '-vn', '-ac', '1', '-ar', '16000',
    '-c:a', 'libmp3lame', '-b:a', '64k', '-f', 'segment', '-segment_time', String(segmentSeconds),
    '-reset_timestamps', '1', outPattern];
}

export interface WhisperSegment { start: number; end: number; text: string }
export interface WhisperResponse { text?: string; duration?: number; segments?: WhisperSegment[] }

/** Whisper's segments as paragraphs (a new one after a pause of over a second), else its plain text. */
export function whisperParagraphs(r: WhisperResponse, pauseSeconds = 1): string {
  const segs = r.segments ?? [];
  if (!segs.length) return (r.text ?? '').trim();
  const paras: string[] = [];
  let cur = '';
  let prevEnd = segs[0].start;
  for (const s of segs) {
    const t = s.text.trim();
    if (!t) continue;
    if (cur && s.start - prevEnd > pauseSeconds) { paras.push(cur); cur = t; } else cur = cur ? `${cur} ${t}` : t;
    prevEnd = s.end;
  }
  if (cur) paras.push(cur);
  return paras.join('\n\n');
}

// ── Speakers ──────────────────────────────────────────────────────────────────

const QA_CUE = /\b(?:first question|question[- ]and[- ]answer session|open the (?:floor|line|call) for (?:questions|q ?& ?a)|begin the (?:q ?& ?a|question))/i;
export const AUDIO_SPEAKER = 'Call audio (speaker not identified)';

/**
 * Speaker turns for an audio transcript. Whisper gives text without speakers, so nobody is CEO, CFO or
 * Analyst: everything is role "Other" (promise extraction reads CEO, CFO and Other, so it still runs;
 * management scoring and Sector Pulse, which read only CEO/CFO, find nothing until the official
 * transcript arrives). The text is split once, at the moderator's first Q&A cue ("the first question
 * is from…"), so chunks carry the prepared/Q&A section like written transcripts do. Analyst questions
 * inside Q&A are not separated from management's answers.
 */
export function audioTurns(text: string): ParsedTurn[] {
  const body = text.trim();
  if (!body) return [];
  const m = QA_CUE.exec(body);
  const turn = (content: string, section: 'prepared' | 'qa'): ParsedTurn =>
    ({ speaker: AUDIO_SPEAKER, role: 'Other', topic: 'general', content: content.trim(), section });
  if (!m || m.index < 200) return [turn(body, m ? 'qa' : 'prepared')];
  // Start Q&A at the beginning of the sentence holding the cue
  const start = Math.max(body.lastIndexOf('. ', m.index) + 1, body.lastIndexOf('\n', m.index) + 1, 0);
  return [turn(body.slice(0, start), 'prepared'), turn(body.slice(start), 'qa')].filter(t => t.content);
}

// ── Provisional → official ───────────────────────────────────────────────────

export type TranscriptKind = 'written' | 'audio';

/**
 * What ingestion does with an incoming transcript, given what's stored for that ticker + quarter.
 * The official written transcript replaces a provisional audio one; nothing replaces a written one,
 * and an audio transcript never overwrites another ingested transcript.
 */
export function transcriptPlan(existing: { ingested: boolean; kind: TranscriptKind } | null, incoming: TranscriptKind): 'ingest' | 'replace' | 'skip' {
  if (!existing?.ingested) return 'ingest';
  if (existing.kind === 'audio' && incoming === 'written') return 'replace';
  return 'skip';
}

/**
 * Turso statements that remove everything derived from a provisional transcript before the official
 * one is ingested (the ingest graph deletes the quarter's Qdrant chunks itself). Sentiment rows are
 * appended per ingest, so they must go; red flags (and their price reactions), promises made in the
 * quarter, management score and the sector narrative are re-derived; promises from earlier quarters
 * that were resolved against the audio go back to pending and are resolved again. The overview's
 * quarter is blanked so the daily job rebuilds it (the old page is still fed back as "previous").
 * ingested_at is cleared, so a failed official ingest shows as pending and is retried.
 */
export function provisionalCleanupStatements(ticker: string, quarter: string): Array<{ sql: string; args: string[] }> {
  const tq = [ticker, quarter];
  return [
    { sql: 'DELETE FROM sentiment_scores WHERE ticker = ? AND quarter = ?', args: tq },
    { sql: `DELETE FROM price_reactions WHERE event_type = 'red_flag'
              AND event_id IN (SELECT id FROM red_flags WHERE ticker = ? AND quarter = ?)`, args: tq },
    { sql: 'DELETE FROM red_flags WHERE ticker = ? AND quarter = ?', args: tq },
    { sql: `UPDATE guidance_promises SET status = 'pending', resolution_note = '', resolved_in_quarter = ''
              WHERE ticker = ? AND resolved_in_quarter = ?`, args: tq },
    { sql: 'DELETE FROM guidance_promises WHERE ticker = ? AND quarter_promised = ?', args: tq },
    { sql: 'DELETE FROM management_scores WHERE ticker = ? AND quarter = ?', args: tq },
    { sql: `UPDATE company_overviews SET quarter = '' WHERE ticker = ? AND quarter = ?`, args: tq },
    { sql: 'DELETE FROM sector_narratives WHERE quarter = ? AND sector = (SELECT sector FROM companies WHERE ticker = ?)', args: [quarter, ticker] },
    { sql: `UPDATE quarter_index SET ingested_at = '' WHERE ticker = ? AND quarter = ?`, args: tq },
  ];
}

// ── Telegram ──────────────────────────────────────────────────────────────────

/** Note for a watched company when the call has been analysed from its audio. `esc` = escapeHtml. */
export function formatAudioReady(
  p: { ticker: string; quarter: string; audioUrl: string; minutes?: number; flags: Array<{ flagType: string; severity: string }>; promises: number },
  esc: (s: string) => string,
): string {
  const rank: Record<string, number> = { High: 3, Medium: 2, Low: 1 };
  const flags = [...p.flags].sort((a, b) => (rank[b.severity] ?? 0) - (rank[a.severity] ?? 0));
  const flagLine = flags.length
    ? `Red flags: ${flags.length} — ${flags.slice(0, 4).map(f => `${esc(f.flagType.replace(/_/g, ' '))} (${esc(f.severity)})`).join(', ')}${flags.length > 4 ? ', …' : ''}`
    : 'Red flags: none found';
  return [
    `🎙 <b>${esc(p.ticker)}</b> ${esc(p.quarter)} call analysed from the audio recording${p.minutes ? ` (${Math.round(p.minutes)} min)` : ''}`,
    '<i>From the audio, not yet the official transcript; replaced when the transcript is filed.</i>',
    `  ${flagLine}`,
    `  Promises: ${p.promises}`,
    `  <a href="${esc(p.audioUrl).replace(/"/g, '&quot;')}">Recording</a>`,
  ].join('\n');
}
