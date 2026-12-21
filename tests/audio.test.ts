import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isAudioRecordingFiling, extractUrls, joinBrokenUrls, pickAudioLink, audioLinksFromHtml, mediaKindFromContentType,
  isPublicHttpUrl, quarterForCall, lastEndedQuarter, splitPlan, ffmpegSplitArgs, whisperParagraphs, audioTurns,
  transcriptPlan, provisionalCleanupStatements, formatAudioReady, AUDIO_SPEAKER,
} from '../src/backend/utils/audio-call';
import { downloadCapped, resolveAudio, transcribeAudio, uploadName, type AudioDeps } from '../src/backend/services/audio-transcripts.service';
import { escapeHtml } from '../src/backend/services/telegram.service';
import { diff, snapshot, formatStep } from '../src/backend/services/usage.service';

// SYNTHETIC fixtures: written in the usual NSE wording for these announcements (category, subject,
// attachment letter), not copied from real filings. Company names and URLs are made up.
const CAT = 'Analysts/Institutional Investor Meet/Con. Call Updates';
const SUBJECTS = {
  audio:        'Audio recording of Earnings Conference Call for Q2 & H1 FY27',
  audioLink:    'Link of audio recording of the earnings call held on November 10, 2026 is https://www.examplepharma.com/investors/Q2FY27-Earnings-Call.mp3',
  intimation:   'Intimation of audio recording of the Investors Conference Call',
  transcript:   'Transcript of the Earnings Conference Call held on November 10, 2026',
  schedule:     'Schedule of Earnings Call to be held on November 10, 2026; audio recording will be made available',
  agm:          'Audio recording of the 35th Annual General Meeting',
};
const ATTACHMENT_PDF = `EXAMPLE PHARMA LIMITED
Date: November 11, 2026
To, The Listing Department, National Stock Exchange of India Ltd., Mumbai
Sub: Audio recording of the Earnings Call for the quarter and half year ended September 30, 2026
Pursuant to Regulation 30 and 46 of the SEBI (Listing Obligations and Disclosure Requirements) Regulations, 2015,
please find below the link of the audio recording of the Earnings Call held on November 10, 2026:
https://www.examplepharma.com/sites/default/files/investors/earnings-call/2026-27/
Q2FY27-Earnings-Call-Audio.mp3
The same is also available on the website of the Company at www.examplepharma.com/investors.
For any queries please write to investors@examplepharma.com. Exchange copy: https://www.nseindia.com/companies-listing
Thanking you, For Example Pharma Limited, Company Secretary`;

test('isAudioRecordingFiling: recordings of results/investor calls, not transcripts, schedules or AGMs', () => {
  assert.ok(isAudioRecordingFiling(SUBJECTS.audio, CAT));
  assert.ok(isAudioRecordingFiling(SUBJECTS.audioLink, 'Updates'));
  assert.ok(isAudioRecordingFiling(SUBJECTS.intimation, CAT));
  assert.ok(!isAudioRecordingFiling(SUBJECTS.transcript, CAT));
  assert.ok(!isAudioRecordingFiling(SUBJECTS.schedule, CAT));
  assert.ok(!isAudioRecordingFiling(SUBJECTS.agm, 'Shareholders meeting'));
  assert.ok(!isAudioRecordingFiling('Copy of newspaper publication', 'Updates'));
});

test('extractUrls joins a URL pdf-parse broke across lines and keeps ordinary words apart', () => {
  const urls = extractUrls(ATTACHMENT_PDF);
  assert.equal(urls[0], 'https://www.examplepharma.com/sites/default/files/investors/earnings-call/2026-27/Q2FY27-Earnings-Call-Audio.mp3');
  assert.ok(urls.includes('https://www.examplepharma.com/investors'), 'www. link gets a scheme, trailing dot dropped');
  assert.equal(joinBrokenUrls('see https://x.example.com/a.mp3\nThe call'), 'see https://x.example.com/a.mp3\nThe call');
});

test('pickAudioLink prefers a media file, then a recording page; skips exchange links, flags YouTube', () => {
  assert.deepEqual(pickAudioLink(extractUrls(ATTACHMENT_PDF)),
    { url: 'https://www.examplepharma.com/sites/default/files/investors/earnings-call/2026-27/Q2FY27-Earnings-Call-Audio.mp3', kind: 'media' });
  assert.deepEqual(pickAudioLink(['https://www.nseindia.com/x', 'https://www.example.com/', 'https://www.example.com/investors/concall-recordings']),
    { url: 'https://www.example.com/investors/concall-recordings', kind: 'page' });
  const yt = pickAudioLink(['https://www.youtube.com/watch?v=abc']);
  assert.equal(yt?.kind, 'unsupported');
  assert.equal(pickAudioLink(['https://www.bseindia.com/x.pdf', 'https://example.com/']), null);
  assert.equal(pickAudioLink(['http://192.168.1.5/call.mp3', 'http://localhost/call.mp3']), null);
});

test('isPublicHttpUrl rejects other schemes, localhost and private addresses', () => {
  assert.ok(isPublicHttpUrl('https://cdn.example.com/a.mp3'));
  for (const u of ['file:///etc/passwd', 'ftp://example.com/a.mp3', 'http://127.0.0.1/a', 'http://10.0.0.2/a', 'http://169.254.169.254/latest',
    'http://172.20.1.1/a', 'http://[::1]/a', 'http://intranet/a', 'http://user:pw@example.com/a']) {
    assert.ok(!isPublicHttpUrl(u), u);
  }
});

test('audioLinksFromHtml resolves relative links and puts the quarter first', () => {
  const html = `<ul>
    <li><a href="/files/Q1FY27-call.mp3">Q1 FY27</a></li>
    <li><a href="https://cdn.example.com/ir/Q2-FY27_Earnings_Call.m4a">Q2 FY27</a></li>
    <li><audio><source src="../media/annual-day.mp4"></audio></li>
    <li><a href="/files/presentation.pdf">Presentation</a></li></ul>`;
  const links = audioLinksFromHtml(html, 'https://www.example.com/investors/calls/', 'Q2FY27');
  assert.equal(links[0], 'https://cdn.example.com/ir/Q2-FY27_Earnings_Call.m4a');
  assert.ok(links.includes('https://www.example.com/files/Q1FY27-call.mp3'));
  assert.ok(links.includes('https://www.example.com/investors/media/annual-day.mp4'));
  assert.ok(!links.some(l => l.endsWith('.pdf')));
});

test('mediaKindFromContentType', () => {
  assert.equal(mediaKindFromContentType('audio/mpeg', 'https://x.com/a'), 'media');
  assert.equal(mediaKindFromContentType('video/mp4', 'https://x.com/a'), 'media');
  assert.equal(mediaKindFromContentType('application/octet-stream', 'https://x.com/a.mp3'), 'media');
  assert.equal(mediaKindFromContentType('application/octet-stream', 'https://x.com/download'), 'other');
  assert.equal(mediaKindFromContentType('text/html; charset=utf-8', 'https://x.com/a.mp3'), 'page');
  assert.equal(mediaKindFromContentType('application/pdf', 'https://x.com/a.pdf'), 'other');
});

test('quarterForCall: from the text when plausible, else the last quarter ended', () => {
  assert.equal(lastEndedQuarter('2026-11-11'), 'Q2FY27');
  assert.equal(lastEndedQuarter('2027-02-05'), 'Q3FY27');
  assert.equal(lastEndedQuarter('2026-05-20'), 'Q4FY26');
  assert.equal(lastEndedQuarter('2026-08-01'), 'Q1FY27');
  assert.equal(quarterForCall('2026-11-11', SUBJECTS.audio), 'Q2FY27');
  assert.equal(quarterForCall('2026-11-11', ATTACHMENT_PDF), 'Q2FY27');
  assert.equal(quarterForCall('2026-05-20', 'Earnings call for the quarter and year ended March 31, 2026'), 'Q4FY26');
  assert.equal(quarterForCall('2026-05-20', 'Q4FY2026 earnings call audio'), 'Q4FY26');
  // A call in early October on the June quarter (late filer): the text wins over the date
  assert.equal(quarterForCall('2026-10-03', 'Audio of Q1 FY27 earnings call'), 'Q1FY27');
  // A year-ago mention is not this call
  assert.equal(quarterForCall('2026-11-11', 'compared with Q2 FY26'), 'Q2FY27');
  assert.equal(quarterForCall('2026-11-11', 'no quarter named'), 'Q2FY27');
});

test('splitPlan and ffmpeg arguments', () => {
  assert.equal(splitPlan(10 * 1024 * 1024, 24 * 1024 * 1024), 'direct');
  assert.equal(splitPlan(60 * 1024 * 1024, 24 * 1024 * 1024), 'split');
  const args = ffmpegSplitArgs('/tmp/in.mp4', '/tmp/piece-%03d.mp3', 1200);
  assert.deepEqual(args.slice(args.indexOf('-i'), args.indexOf('-i') + 2), ['-i', '/tmp/in.mp4']);
  assert.ok(args.includes('-vn') && args.includes('segment') && args.includes('1200'));
  assert.equal(args[args.length - 1], '/tmp/piece-%03d.mp3');
});

test('whisperParagraphs breaks on pauses; falls back to plain text', () => {
  const text = whisperParagraphs({ segments: [
    { start: 0, end: 4, text: ' Good evening, ladies and gentlemen.' },
    { start: 4.2, end: 8, text: ' Welcome to the call.' },
    { start: 10, end: 14, text: ' Thank you, moderator.' },
  ] });
  assert.equal(text, 'Good evening, ladies and gentlemen. Welcome to the call.\n\nThank you, moderator.');
  assert.equal(whisperParagraphs({ text: '  plain  ' }), 'plain');
});

test('audioTurns: one unidentified speaker, Q&A from the moderator cue', () => {
  const prepared = 'Good evening and welcome to the Q2 FY27 earnings call. '.repeat(10);
  const qa = 'The first question is from the line of A Analyst from B Securities. Please go ahead. What is the margin outlook? We expect margins to improve.';
  const turns = audioTurns(`${prepared}${qa}`);
  assert.equal(turns.length, 2);
  assert.ok(turns.every(t => t.role === 'Other' && t.speaker === AUDIO_SPEAKER));
  assert.equal(turns[0].section, 'prepared');
  assert.equal(turns[1].section, 'qa');
  assert.ok(turns[1].content.startsWith('The first question'));
  assert.equal(audioTurns(prepared).length, 1);
  assert.deepEqual(audioTurns('   '), []);
});

test('transcriptPlan: the written transcript replaces a provisional audio one, never the reverse', () => {
  assert.equal(transcriptPlan(null, 'audio'), 'ingest');
  assert.equal(transcriptPlan(null, 'written'), 'ingest');
  assert.equal(transcriptPlan({ ingested: false, kind: 'audio' }, 'written'), 'ingest');
  assert.equal(transcriptPlan({ ingested: false, kind: 'written' }, 'audio'), 'ingest');
  assert.equal(transcriptPlan({ ingested: true, kind: 'audio' }, 'written'), 'replace');
  assert.equal(transcriptPlan({ ingested: true, kind: 'audio' }, 'audio'), 'skip');
  assert.equal(transcriptPlan({ ingested: true, kind: 'written' }, 'audio'), 'skip');
  assert.equal(transcriptPlan({ ingested: true, kind: 'written' }, 'written'), 'skip');
});

test('provisionalCleanupStatements clears everything derived from the audio for that quarter only', () => {
  const stmts = provisionalCleanupStatements('ACME', 'Q2FY27');
  const sql = stmts.map(s => s.sql.replace(/\s+/g, ' ')).join('\n');
  for (const table of ['sentiment_scores', 'red_flags', 'guidance_promises', 'management_scores', 'company_overviews', 'sector_narratives', 'price_reactions', 'quarter_index']) {
    assert.ok(sql.includes(table), table);
  }
  // price reactions are removed before the red flags they point at
  assert.ok(sql.indexOf('DELETE FROM price_reactions') < sql.indexOf('DELETE FROM red_flags'));
  assert.ok(/UPDATE guidance_promises SET status = 'pending'.*resolved_in_quarter = \?/.test(sql));
  for (const s of stmts) {
    assert.equal((s.sql.match(/\?/g) ?? []).length, s.args.length, s.sql);
    assert.ok(s.args.includes('ACME') && s.args.includes('Q2FY27'));
  }
  assert.ok(!/DELETE FROM quarter_index/.test(sql), 'the quarter row stays; only ingested_at is cleared');
});

test('formatAudioReady says it is provisional and escapes', () => {
  const m = formatAudioReady({ ticker: 'A&B', quarter: 'Q2FY27', audioUrl: 'https://x.com/a.mp3?x=1&y="2"', minutes: 58.6,
    flags: [{ flagType: 'guidance_widening', severity: 'Medium' }, { flagType: 'exceptional_charges', severity: 'High' }], promises: 4 }, escapeHtml);
  assert.ok(m.includes('<b>A&amp;B</b> Q2FY27'));
  assert.ok(m.includes('(59 min)'));
  assert.ok(m.includes('not yet the official transcript'));
  assert.ok(m.indexOf('exceptional charges (High)') < m.indexOf('guidance widening (Medium)'));
  assert.ok(m.includes('Promises: 4'));
  assert.ok(m.includes('href="https://x.com/a.mp3?x=1&amp;y=&quot;2&quot;"'));
});

// ── I/O with injected fakes (no network) ──────────────────────────────────────

function fakeResponse(body: Uint8Array<ArrayBuffer> | string, headers: Record<string, string>, status = 200, url = ''): Response {
  const r = new Response(typeof body === 'string' ? body : new Blob([body]), { status, headers });
  if (url) Object.defineProperty(r, 'url', { value: url });
  return r;
}

test('downloadCapped enforces the cap from Content-Length and while streaming, and HTTP errors', async () => {
  const big = new Uint8Array(2048);
  await assert.rejects(downloadCapped('https://x.example.com/a.mp3', 1000, 5000,
    (async () => fakeResponse(big, { 'content-type': 'audio/mpeg', 'content-length': '2048' })) as typeof fetch), /cap/);
  await assert.rejects(downloadCapped('https://x.example.com/a.mp3', 1000, 5000,
    (async () => fakeResponse(big, { 'content-type': 'audio/mpeg' })) as typeof fetch), /cap/);
  await assert.rejects(downloadCapped('https://x.example.com/a.mp3', 1000, 5000,
    (async () => fakeResponse('no', {}, 404)) as typeof fetch), /HTTP 404/);
  await assert.rejects(downloadCapped('http://127.0.0.1/a.mp3', 1000, 5000, (async () => { throw new Error('must not fetch'); }) as typeof fetch), /refusing/);
  const ok = await downloadCapped('https://x.example.com/a.mp3', 4096, 5000,
    (async () => fakeResponse(big, { 'content-type': 'audio/mpeg' })) as typeof fetch);
  assert.equal(ok.buffer.length, 2048);
  assert.equal(ok.contentType, 'audio/mpeg');
});

test('resolveAudio follows a company page to the recording', async () => {
  const seen: string[] = [];
  const fetcher = (async (input: string | URL | Request) => {
    const url = String(input);
    seen.push(url);
    if (url.endsWith('/investors/calls')) return fakeResponse('<a href="/media/Q2FY27-call.mp3">Q2</a>', { 'content-type': 'text/html' });
    if (url.endsWith('/media/Q2FY27-call.mp3')) return fakeResponse(new Uint8Array(10), { 'content-type': 'audio/mpeg' });
    return fakeResponse('x', {}, 404);
  }) as typeof fetch;
  const deps: AudioDeps = { fetcher, exec: async () => { throw new Error('no'); }, pdfText: async () => '' };
  const a = await resolveAudio({ url: 'https://www.example.com/investors/calls', kind: 'page' }, 'Q2FY27', deps);
  assert.equal(a.buffer.length, 10);
  assert.deepEqual(seen, ['https://www.example.com/investors/calls', 'https://www.example.com/media/Q2FY27-call.mp3']);
  await assert.rejects(resolveAudio({ url: 'https://www.example.com/other', kind: 'page' }, 'Q2FY27',
    { ...deps, fetcher: (async () => fakeResponse('<p>nothing</p>', { 'content-type': 'text/html' })) as typeof fetch }), /no audio file linked/);
});

test('transcribeAudio: one Whisper request when small; clear failure when large and ffmpeg is missing', async () => {
  const prevKey = process.env.GROQ_API_KEY, prevModel = process.env.GROQ_WHISPER_MODEL;
  process.env.GROQ_API_KEY = 'test-key-not-real';
  delete process.env.GROQ_WHISPER_MODEL;
  try {
    const requests: Array<{ url: string; model: string | null; file: string | null }> = [];
    const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
      const form = init?.body as FormData;
      requests.push({ url: String(input), model: form.get('model') as string, file: (form.get('file') as File | null)?.name ?? null });
      return fakeResponse(JSON.stringify({ text: 'hello', duration: 3600, segments: [{ start: 0, end: 2, text: ' Hello.' }] }), { 'content-type': 'application/json' });
    }) as typeof fetch;
    const before = snapshot();
    const r = await transcribeAudio({ buffer: Buffer.alloc(1000), contentType: 'audio/mpeg', url: 'https://x.example.com/Q2-call.mp3' }, 'prompt',
      { fetcher, exec: async () => { throw new Error('ffmpeg must not run'); }, pdfText: async () => '' });
    assert.deepEqual(r, { text: 'Hello.', seconds: 3600, pieces: 1 });
    assert.deepEqual(requests, [{ url: 'https://api.groq.com/openai/v1/audio/transcriptions', model: 'whisper-large-v3-turbo', file: 'Q2-call.mp3' }]);
    const used = diff(before);
    assert.equal(used.audioSeconds, 3600);
    assert.ok(formatStep({ step: 'audio', seconds: 30, usage: used }).includes('audio 60min'));

    await assert.rejects(transcribeAudio({ buffer: Buffer.alloc(30 * 1024 * 1024), contentType: 'video/mp4', url: 'https://x.example.com/v' }, '',
      { fetcher, exec: async () => { throw new Error('ENOENT'); }, pdfText: async () => '' }), /over Groq's 25 MB limit, and ffmpeg isn't installed/);
  } finally {
    if (prevKey === undefined) delete process.env.GROQ_API_KEY; else process.env.GROQ_API_KEY = prevKey;
    if (prevModel !== undefined) process.env.GROQ_WHISPER_MODEL = prevModel;
  }
});

test('transcribeAudio splits a large file with ffmpeg and joins the pieces in order', async () => {
  const { writeFile } = await import('fs/promises');
  const prevKey = process.env.GROQ_API_KEY;
  process.env.GROQ_API_KEY = 'test-key-not-real';
  try {
    const exec = async (file: string, args: string[]) => {
      assert.equal(file, 'ffmpeg');
      if (args[0] === '-version') return {};
      const pattern = args[args.length - 1];
      for (const i of [1, 0, 2]) await writeFile(pattern.replace('%03d', String(i).padStart(3, '0')), `piece${i}`);
      return {};
    };
    const fetcher = (async (_input: string | URL | Request, init?: RequestInit) => {
      const file = (init?.body as FormData).get('file') as File;
      const body = Buffer.from(await file.arrayBuffer()).toString();
      return fakeResponse(JSON.stringify({ text: `text of ${body}`, duration: 1200 }), { 'content-type': 'application/json' });
    }) as typeof fetch;
    const r = await transcribeAudio({ buffer: Buffer.alloc(30 * 1024 * 1024), contentType: 'audio/mpeg', url: 'https://x.example.com/call.mp3' }, '',
      { fetcher, exec, pdfText: async () => '' });
    assert.equal(r.pieces, 3);
    assert.equal(r.seconds, 3600);
    assert.equal(r.text, 'text of piece0\n\ntext of piece1\n\ntext of piece2');
  } finally {
    if (prevKey === undefined) delete process.env.GROQ_API_KEY; else process.env.GROQ_API_KEY = prevKey;
  }
});

test('uploadName keeps a media file name, else derives one from the content type', () => {
  assert.equal(uploadName('https://x.com/a/Q2-call.m4a?sig=1', 'audio/mp4'), 'Q2-call.m4a');
  assert.equal(uploadName('https://x.com/download?id=7', 'audio/x-wav'), 'audio.wav');
  assert.equal(uploadName('https://x.com/download', 'application/octet-stream'), 'audio.mp3');
});
