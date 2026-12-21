// 2026-12-15 (coverage plan, phase 0): what each step of a job costs. Process-wide counters:
// NSE API calls, NSE archive downloads (XBRL/XML/CSV), and Groq calls and tokens by model tier.
// jobs.service.ts snapshots them around each step and writes the per-step costs into job_runs, so
// "how many companies fit" is measured instead of guessed.

export interface Usage {
  nseApi:      number;
  nseArchive:  number;
  llmCalls:    { main: number; fast: number };
  llmTokens:   { main: number; fast: number };
  audioSeconds?: number;   // 2026-12-21: seconds of call audio sent to Groq Whisper
}

const counters: Usage = { nseApi: 0, nseArchive: 0, llmCalls: { main: 0, fast: 0 }, llmTokens: { main: 0, fast: 0 }, audioSeconds: 0 };

export function countNse(kind: 'api' | 'archive'): void {
  if (kind === 'api') counters.nseApi++;
  else counters.nseArchive++;
}

export function countLlm(tier: 'main' | 'fast', tokens: number): void {
  counters.llmCalls[tier]++;
  counters.llmTokens[tier] += Math.max(0, Math.round(tokens || 0));
}

/** Groq bills Whisper by audio length (and its free tier caps audio seconds per hour and day). */
export function countAudio(seconds: number): void {
  counters.audioSeconds = (counters.audioSeconds ?? 0) + Math.max(0, seconds || 0);
}

export function snapshot(): Usage {
  return JSON.parse(JSON.stringify(counters));
}

export function diff(before: Usage, after: Usage = snapshot()): Usage {
  return {
    nseApi:     after.nseApi - before.nseApi,
    nseArchive: after.nseArchive - before.nseArchive,
    llmCalls:   { main: after.llmCalls.main - before.llmCalls.main, fast: after.llmCalls.fast - before.llmCalls.fast },
    llmTokens:  { main: after.llmTokens.main - before.llmTokens.main, fast: after.llmTokens.fast - before.llmTokens.fast },
    ...((after.audioSeconds ?? 0) - (before.audioSeconds ?? 0) ? { audioSeconds: (after.audioSeconds ?? 0) - (before.audioSeconds ?? 0) } : {}),
  };
}

/** Tokens from a LangChain LLMResult (handleLLMEnd): llmOutput.tokenUsage, else the message's usage_metadata. */
export function tokensFromResult(output: unknown): number {
  const o = output as {
    llmOutput?: { tokenUsage?: { totalTokens?: number }; usage?: { total_tokens?: number } };
    generations?: Array<Array<{ message?: { usage_metadata?: { total_tokens?: number } } }>>;
  };
  const fromOutput = o?.llmOutput?.tokenUsage?.totalTokens ?? o?.llmOutput?.usage?.total_tokens;
  if (typeof fromOutput === 'number') return fromOutput;
  const meta = o?.generations?.[0]?.[0]?.message?.usage_metadata?.total_tokens;
  return typeof meta === 'number' ? meta : 0;
}

export interface StepCost { step: string; seconds: number; usage: Usage; companies?: number }

/** "filings 42s nse 12+30 llm 31/9.8k" — compact, for job_runs.summary. */
export function formatStep(s: StepCost): string {
  const u = s.usage;
  const tok = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
  const llm = u.llmCalls.main + u.llmCalls.fast;
  return `${s.step} ${Math.round(s.seconds)}s` +
    (u.nseApi || u.nseArchive ? ` nse ${u.nseApi}+${u.nseArchive}` : '') +
    (llm ? ` llm ${llm}/${tok(u.llmTokens.main + u.llmTokens.fast)}` : '') +
    (u.audioSeconds ? ` audio ${Math.round(u.audioSeconds / 60)}min` : '') +
    (s.companies != null ? ` (${s.companies} co)` : '');
}
