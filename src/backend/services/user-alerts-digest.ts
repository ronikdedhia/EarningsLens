import { escapeHtml } from './telegram.service';
import { base } from './email.service';
import { tagPrefix, truncateTitle } from './filings-digest';
import { FORENSIC_CHECKS } from './forensic.service';

// 2026-12-20: per-user alert emails, the pure part (user-alerts.service.ts does the I/O).
// Only what the companies filed and EarningsLens's own analysis of it: results, red flags,
// forensic flags, important filings, holdings changes, missed promises. No prices, valuations
// or price reactions: those are exchange data, and showing them to third parties is an open
// licensing question.

export type AlertFrequency = 'daily' | 'weekly';
export const FREQUENCIES: AlertFrequency[] = ['daily', 'weekly'];

/** One new thing about one company. `at` is when EarningsLens stored it (datetime('now'), UTC). */
export type AlertEvent = { ticker: string; at: string } & (
  | { kind: 'result'; quarter: string; basis: string; lines: string[] }   // financials.service summaryLines
  | { kind: 'red_flag'; quarter: string; flagType: string; severity: string; evidence: string }
  | { kind: 'forensic'; checkId: string; severity: string; detail: string }
  | { kind: 'filing'; date: string; title: string; filingCat: string; importance: number; summary: string; unverified: string[] }
  | { kind: 'holdings'; periodEnd: string; alerts: string[] }
  | { kind: 'promise'; quarterPromised: string; resolvedInQuarter: string; quote: string; note: string }
);

/** "2026-12-20 10:30:00", the format SQLite's datetime('now') stores. */
export function sqlTime(d: Date): string {
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

const HOUR = 3600_000;
// A little short of a full period, so GitHub starting the daily job late doesn't skip a day.
const PERIOD_MS: Record<AlertFrequency, number> = { daily: 20 * HOUR, weekly: (7 * 24 - 4) * HOUR };
const FIRST_WINDOW_MS: Record<AlertFrequency, number> = { daily: 24 * HOUR, weekly: 7 * 24 * HOUR };

/** Users whose last email was sent at or before this time are due again (one email per period). */
export function dueBefore(frequency: AlertFrequency, now: Date): string {
  return sqlTime(new Date(now.getTime() - PERIOD_MS[frequency]));
}

/** What counts as new: since the last email, or one period back for the first one. */
export function sinceFor(p: { frequency: AlertFrequency; lastSentAt: string | null }, now: Date): string {
  return p.lastSentAt ?? sqlTime(new Date(now.getTime() - FIRST_WINDOW_MS[p.frequency]));
}

export interface DigestInput {
  tickers:        string[];               // the user's companies
  names:          Map<string, string>;    // ticker → company name
  events:         AlertEvent[];           // may include other companies and older items; filtered here
  since:          string;                 // sqlTime; events stored after it are new
  frequency:      AlertFrequency;
  unsubscribeUrl: string;                 // absolute
  manageUrl:      string | null;          // absolute, the Coverage page
}

const MAX_PER_KIND = 5;   // per company, so a backfilled company doesn't fill the email
const KIND_ORDER: AlertEvent['kind'][] = ['result', 'red_flag', 'forensic', 'promise', 'holdings', 'filing'];
const KIND_LABEL: Record<AlertEvent['kind'], string> = {
  result: 'Results', red_flag: 'Red flags (earnings call)', forensic: 'Forensic flags (filed numbers)',
  promise: 'Promises missed', holdings: 'Shareholding', filing: 'Important filings',
};
const e = escapeHtml;
const attr = (s: string) => escapeHtml(s).replace(/"/g, '&quot;');
const MEDIUM_HIGH = new Set(['Medium', 'High']);

/** Keeps the events that belong in this user's email (their companies, new, and above the bar). */
export function selectEvents(d: Pick<DigestInput, 'tickers' | 'events' | 'since'>): AlertEvent[] {
  const mine = new Set(d.tickers);
  return d.events.filter(ev => {
    if (!mine.has(ev.ticker) || !(ev.at > d.since)) return false;
    if (ev.kind === 'red_flag' || ev.kind === 'forensic') return MEDIUM_HIGH.has(ev.severity);
    if (ev.kind === 'filing') return ev.importance >= 4;
    if (ev.kind === 'holdings') return ev.alerts.length > 0;
    return true;
  });
}

function itemHtml(ev: AlertEvent): string {
  const sev = (s: string) => (s === 'High' ? '🔴 High' : '🟠 Medium');
  switch (ev.kind) {
    case 'result':
      return `<b>${e(ev.quarter)}</b> (${e(ev.basis)})<br>${ev.lines.map(e).join('<br>')}`;
    case 'red_flag':
      return `${sev(ev.severity)} · ${e(ev.flagType.replace(/_/g, ' '))} (${e(ev.quarter)})` +
        (ev.evidence ? `<br><i>"${e(ev.evidence.slice(0, 200))}"</i>` : '');
    case 'forensic':
      return `${sev(ev.severity)} · ${e(FORENSIC_CHECKS[ev.checkId]?.label ?? ev.checkId)}: ${e(ev.detail.slice(0, 200))}`;
    case 'promise':
      return `<i>"${e(ev.quote.slice(0, 200))}"</i> (${e(ev.quarterPromised)}, judged missed in ${e(ev.resolvedInQuarter || 'a later quarter')})` +
        (ev.note ? `<br>${e(ev.note.slice(0, 200))}` : '');
    case 'holdings':
      return `Quarter ended ${e(ev.periodEnd)}: ${ev.alerts.slice(0, 4).map(e).join('; ')}`;
    case 'filing': {
      const warn = ev.unverified.length ? `<br>⚠ Figures not found in the filing: ${ev.unverified.slice(0, 3).map(e).join(', ')}` : '';
      return `${e(ev.date)} · ${e(tagPrefix(ev.filingCat) + truncateTitle(ev.title))}` +
        (ev.summary ? `<br><i>${e(ev.summary.slice(0, 300))}</i>` : '') + warn;
    }
  }
}

/** The email, or null when nothing is new (no email is sent then). */
export function buildDigest(d: DigestInput): { subject: string; html: string; count: number } | null {
  const picked = selectEvents(d);
  if (!picked.length) return null;
  const byTicker = new Map<string, AlertEvent[]>();
  for (const ev of picked) (byTicker.get(ev.ticker) ?? byTicker.set(ev.ticker, []).get(ev.ticker)!).push(ev);
  const tickers = d.tickers.filter(t => byTicker.has(t));

  const sections = tickers.map(t => {
    const evs = byTicker.get(t)!;
    const groups = KIND_ORDER.flatMap(kind => {
      const items = evs.filter(ev => ev.kind === kind).sort((a, b) => b.at.localeCompare(a.at));
      if (!items.length) return [];
      const more = items.length > MAX_PER_KIND ? `<li style="color:#64748b;">and ${items.length - MAX_PER_KIND} more</li>` : '';
      return [`<p style="color:#94a3b8;font-size:12px;margin:10px 0 4px;text-transform:uppercase;letter-spacing:.06em;">${KIND_LABEL[kind]}</p>
        <ul style="margin:0;padding-left:18px;color:#e2e8f0;font-size:13px;line-height:1.6;">
          ${items.slice(0, MAX_PER_KIND).map(ev => `<li style="margin-bottom:6px;">${itemHtml(ev)}</li>`).join('')}${more}
        </ul>`];
    });
    const name = d.names.get(t);
    return `<div style="margin-bottom:22px;padding:12px 16px;background:#1e293b;border-radius:8px;border-left:3px solid #f59e0b;">
      <p style="margin:0;font-size:15px;font-weight:700;color:#f59e0b;">${e(t)}${name && name !== t ? ` <span style="color:#94a3b8;font-weight:400;font-size:13px;">${e(name)}</span>` : ''}</p>
      ${groups.join('')}
    </div>`;
  });

  const period = d.frequency === 'weekly' ? 'weekly' : 'daily';
  const footer = `<p style="color:#64748b;font-size:12px;line-height:1.6;margin-top:24px;">
      You get this ${period} email because you turned on email alerts for your companies on EarningsLens.
      It lists what the companies filed and EarningsLens's analysis of it; it is not investment advice.<br>
      ${d.manageUrl ? `<a href="${attr(d.manageUrl)}" style="color:#f59e0b;">Change your companies or alert settings</a> · ` : ''}<a href="${attr(d.unsubscribeUrl)}" style="color:#f59e0b;">Unsubscribe</a>
    </p>`;
  const shown = tickers.slice(0, 3).join(', ') + (tickers.length > 3 ? ` +${tickers.length - 3}` : '');
  return {
    subject: `[EarningsLens] ${picked.length} update${picked.length === 1 ? '' : 's'} on your companies: ${shown}`,
    html: base(`<p style="color:#94a3b8;margin:0 0 16px;font-size:14px;">New since ${e(d.since.slice(0, 16))} UTC</p>
      ${sections.join('')}${footer}`),
    count: picked.length,
  };
}
