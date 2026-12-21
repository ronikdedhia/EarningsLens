// 2026-12-20: transcript-level events for the price-reaction table, so the signal check
// (signal-check.service.ts) can test the README's main claims: a change in management's tone, and
// promises from earlier calls that the next call shows were missed. Each event is dated at the NSE
// filing time of the transcript it comes from, like red flags. Pure functions; the SQL is in
// market-store.service.ts.
//
// Rules, fixed before looking at any result:
//   tone      signed tone of a call = mean over its chunks of +score (positive), -score (negative),
//             0 (neutral). Event = the change from the same company's previous scored call:
//             "fell" at <= -TONE_STEP, "rose" at >= +TONE_STEP, else "flat". A company's first scored
//             call has nothing to compare with, so it is no event.
//   promises  every promise resolved by a call (resolved_in_quarter), grouped per company and call:
//             "mostly missed" when at least half were missed, "none missed" when none were, else
//             "some missed". Partial counts as not missed.

export const TONE_STEP = 0.10;

/** Stable positive 31-bit id for a company-quarter event (price_reactions.event_id is an integer). */
export function eventId(ticker: string, quarter: string): number {
  let h = 0x811c9dc5;
  for (const c of `${ticker}|${quarter}`) {
    h ^= c.codePointAt(0)!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h & 0x7fffffff;
}

/** Sort key for "Q2FY25" with its fiscal year: FY first, then the quarter number. */
export function quarterOrder(quarter: string, fiscalYear: number): number {
  const q = Number(quarter.match(/^Q(\d)/i)?.[1] ?? 0);
  return fiscalYear * 10 + q;
}

export interface ToneInput {
  ticker:     string;
  quarter:    string;
  fiscalYear: number;
  filedAt:    string;   // transcript NSE filing time, 'YYYY-MM-DD HH:MM...' or ISO
  label:      'positive' | 'negative' | 'neutral';
  sumScore:   number;   // SUM(sentiment_score) for this label
  n:          number;   // chunks with this label
}

export interface TranscriptEvent {
  ticker:   string;
  quarter:  string;
  id:       number;
  filedAt:  string;
  label:    string;
  category: string;
}

export function toneEvents(rows: ToneInput[], step = TONE_STEP): TranscriptEvent[] {
  const calls = new Map<string, { ticker: string; quarter: string; order: number; filedAt: string; signed: number; n: number }>();
  for (const r of rows) {
    const k = `${r.ticker}|${r.quarter}`;
    const c = calls.get(k) ?? calls.set(k, {
      ticker: r.ticker, quarter: r.quarter, order: quarterOrder(r.quarter, r.fiscalYear), filedAt: r.filedAt, signed: 0, n: 0,
    }).get(k)!;
    c.signed += r.label === 'positive' ? r.sumScore : r.label === 'negative' ? -r.sumScore : 0;
    c.n += r.n;
  }
  const byTicker = new Map<string, Array<{ quarter: string; order: number; filedAt: string; tone: number }>>();
  for (const c of calls.values()) {
    if (!c.n) continue;
    (byTicker.get(c.ticker) ?? byTicker.set(c.ticker, []).get(c.ticker)!)
      .push({ quarter: c.quarter, order: c.order, filedAt: c.filedAt, tone: c.signed / c.n });
  }
  const out: TranscriptEvent[] = [];
  for (const [ticker, qs] of byTicker) {
    qs.sort((a, b) => a.order - b.order);
    for (let i = 1; i < qs.length; i++) {
      const delta = qs[i].tone - qs[i - 1].tone;
      const label = delta <= -step ? 'fell' : delta >= step ? 'rose' : 'flat';
      out.push({
        ticker, quarter: qs[i].quarter, id: eventId(ticker, qs[i].quarter), filedAt: qs[i].filedAt, label,
        category: `${delta >= 0 ? '+' : ''}${delta.toFixed(2)} vs ${qs[i - 1].quarter}`,
      });
    }
  }
  return out;
}

export interface PromiseInput {
  ticker:  string;
  quarter: string;     // resolved_in_quarter
  filedAt: string;     // that call's transcript filing time
  status:  'delivered' | 'partial' | 'missed';
}

export function promiseEvents(rows: PromiseInput[]): TranscriptEvent[] {
  const calls = new Map<string, { ticker: string; quarter: string; filedAt: string; missed: number; total: number }>();
  for (const r of rows) {
    const k = `${r.ticker}|${r.quarter}`;
    const c = calls.get(k) ?? calls.set(k, { ticker: r.ticker, quarter: r.quarter, filedAt: r.filedAt, missed: 0, total: 0 }).get(k)!;
    c.total++;
    if (r.status === 'missed') c.missed++;
  }
  return [...calls.values()].map(c => ({
    ticker: c.ticker, quarter: c.quarter, id: eventId(c.ticker, c.quarter), filedAt: c.filedAt,
    label: c.missed === 0 ? 'none missed' : c.missed * 2 >= c.total ? 'mostly missed' : 'some missed',
    category: `${c.missed}/${c.total} missed`,
  }));
}
