import { randomBytes } from 'node:crypto';
import { createClerkClient } from '@clerk/backend';
import { db } from './turso.service';
import { listFinancials } from './market-store.service';
import { buildQuarterViews, preferredViews, summaryLines } from './financials.service';
import { compareHoldings, listShareholding } from './shareholding.service';
import { sendEmailTo } from './email.service';
import {
  buildDigest, dueBefore, sinceFor, sqlTime, FREQUENCIES,
  type AlertEvent, type AlertFrequency,
} from './user-alerts-digest';

// 2026-12-20: per-user alert emails. A user's companies are their user_companies rows (the
// Coverage free-tier list: "companies this user tracks"), so the watchlist and the 2-company limit
// are the same thing. Off unless USER_ALERTS=1, and only to users who switched email on.

export interface AlertPrefs {
  emailEnabled: boolean;
  frequency:    AlertFrequency;
  email:        string;
  lastSentAt:   string | null;
}

const DEFAULT_PREFS: AlertPrefs = { emailEnabled: false, frequency: 'daily', email: '', lastSentAt: null };

export async function getAlertPrefs(userId: string): Promise<AlertPrefs> {
  const { rows } = await db().execute({
    sql: 'SELECT email, email_enabled, frequency, last_sent_at FROM user_alert_prefs WHERE clerk_user_id = ?',
    args: [userId],
  });
  const r = rows[0];
  if (!r) return { ...DEFAULT_PREFS };
  return {
    emailEnabled: Number(r.email_enabled) === 1,
    frequency:    FREQUENCIES.includes(r.frequency as AlertFrequency) ? (r.frequency as AlertFrequency) : 'daily',
    email:        String(r.email ?? ''),
    lastSentAt:   r.last_sent_at == null ? null : String(r.last_sent_at),
  };
}

/** The user's verified primary email from Clerk, or null. Injected in tests. */
export type EmailLookup = (userId: string) => Promise<string | null>;

export const clerkEmailLookup: EmailLookup = async userId => {
  const secretKey = process.env.CLERK_SECRET_KEY;
  if (!secretKey) return null;
  const user = await createClerkClient({ secretKey }).users.getUser(userId);
  const primary = user.emailAddresses.find(a => a.id === user.primaryEmailAddressId);
  return primary && primary.verification?.status === 'verified' ? primary.emailAddress : null;
};

export class PrefsError extends Error {}

/**
 * Saves the user's choices. Turning email on reads the address from Clerk (never from the
 * request), so alerts only go to the signed-in user's own verified address.
 */
export async function saveAlertPrefs(
  userId: string,
  change: { emailEnabled?: boolean; frequency?: AlertFrequency },
  lookupEmail: EmailLookup = clerkEmailLookup,
): Promise<AlertPrefs> {
  const cur = await getAlertPrefs(userId);
  const next: AlertPrefs = {
    ...cur,
    emailEnabled: change.emailEnabled ?? cur.emailEnabled,
    frequency:    change.frequency ?? cur.frequency,
  };
  if (change.emailEnabled) {
    const email = await lookupEmail(userId);
    if (!email) throw new PrefsError('No verified email address on your account');
    next.email = email;
  } else if (!next.emailEnabled) {
    next.email = '';   // not kept while alerts are off
  }
  await db().execute({
    sql: `INSERT INTO user_alert_prefs (clerk_user_id, email, email_enabled, frequency, unsubscribe_token)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT (clerk_user_id) DO UPDATE SET email = excluded.email, email_enabled = excluded.email_enabled,
            frequency = excluded.frequency, updated_at = datetime('now')`,
    args: [userId, next.email, next.emailEnabled ? 1 : 0, next.frequency, randomBytes(32).toString('hex')],
  });
  return next;
}

export const TOKEN_RE = /^[a-f0-9]{64}$/;

/** Turns email off for the token's user. Says nothing about whether the token matched. */
export async function unsubscribeByToken(token: string): Promise<void> {
  if (!TOKEN_RE.test(token)) return;
  await db().execute({
    sql: `UPDATE user_alert_prefs SET email_enabled = 0, email = '', updated_at = datetime('now') WHERE unsubscribe_token = ?`,
    args: [token],
  });
}

// ── What's new ────────────────────────────────────────────────────────────────

const inList = (xs: unknown[]) => xs.map(() => '?').join(',');

/**
 * Everything stored after `since` for these companies. Results, filings and holdings must also
 * be recent by their own date, so loading a new company's history doesn't read as news.
 */
export async function gatherAlertEvents(tickers: string[], since: string): Promise<{ events: AlertEvent[]; names: Map<string, string> }> {
  const events: AlertEvent[] = [];
  const names = new Map<string, string>();
  if (!tickers.length) return { events, names };
  const sinceDate = since.slice(0, 10);
  const recent = (days: number) => sqlTime(new Date(Date.parse(`${sinceDate}T00:00:00Z`) - days * 86400_000)).slice(0, 10);
  const q = async (sql: string, args: Array<string | number>) => (await db().execute({ sql, args })).rows;

  for (const r of await q(`SELECT ticker, name FROM companies WHERE ticker IN (${inList(tickers)})`, tickers)) {
    names.set(String(r.ticker), String(r.name));
  }

  // Results: the same lines as the Telegram results message (revenue, EBITDA, PAT with YoY/QoQ)
  const newResults = await q(
    `SELECT ticker, period_end, basis, created_at FROM quarterly_financials
     WHERE ticker IN (${inList(tickers)}) AND created_at > ? AND filed_at >= ?`,
    [...tickers, since, recent(14)]);
  for (const ticker of new Set(newResults.map(r => String(r.ticker)))) {
    const fresh = new Map(newResults.filter(r => String(r.ticker) === ticker).map(r => [`${r.basis}|${r.period_end}`, String(r.created_at)]));
    for (const v of preferredViews(buildQuarterViews(await listFinancials(ticker)))) {
      const at = fresh.get(`${v.row.basis}|${v.row.periodEnd}`);
      if (at) events.push({ ticker, at, kind: 'result', quarter: v.row.quarter, basis: v.row.basis, lines: summaryLines(v) });
    }
  }

  for (const r of await q(
    `SELECT ticker, quarter, flag_type, severity, evidence, detected_at FROM red_flags
     WHERE ticker IN (${inList(tickers)}) AND detected_at > ? AND severity IN ('Medium','High')`, [...tickers, since])) {
    events.push({ ticker: String(r.ticker), at: String(r.detected_at), kind: 'red_flag', quarter: String(r.quarter),
      flagType: String(r.flag_type), severity: String(r.severity), evidence: String(r.evidence ?? '') });
  }

  for (const r of await q(
    `SELECT ticker, check_id, severity, detail, first_seen FROM forensic_flags
     WHERE ticker IN (${inList(tickers)}) AND first_seen > ? AND severity IN ('Medium','High')`, [...tickers, since])) {
    events.push({ ticker: String(r.ticker), at: String(r.first_seen), kind: 'forensic', checkId: String(r.check_id),
      severity: String(r.severity), detail: String(r.detail ?? '') });
  }

  for (const r of await q(
    `SELECT ticker, filing_date, title, filing_cat, importance, insights, created_at FROM daily_filings
     WHERE ticker IN (${inList(tickers)}) AND created_at > ? AND importance >= 4 AND filing_date >= ?`,
    [...tickers, since, recent(7)])) {
    let insights: { summary?: string; unverified?: string[] } | null = null;
    try { insights = JSON.parse(String(r.insights ?? 'null')); } catch { /* stored before insights existed */ }
    events.push({ ticker: String(r.ticker), at: String(r.created_at), kind: 'filing', date: String(r.filing_date),
      title: String(r.title), filingCat: String(r.filing_cat ?? ''), importance: Number(r.importance),
      summary: insights?.summary ?? '', unverified: insights?.unverified ?? [] });
  }

  // Holdings: a quarter first stored since, compared with the quarter before it
  const newHoldings = await q(
    `SELECT ticker, period_end, created_at FROM shareholding
     WHERE ticker IN (${inList(tickers)}) AND created_at > ? AND filed_at >= ?`, [...tickers, since, recent(14)]);
  for (const ticker of new Set(newHoldings.map(r => String(r.ticker)))) {
    const list = await listShareholding(ticker);
    for (const h of newHoldings.filter(r => String(r.ticker) === ticker)) {
      const i = list.findIndex(x => x.periodEnd === String(h.period_end));
      if (i < 1) continue;   // the first quarter on record has nothing to compare with
      events.push({ ticker, at: String(h.created_at), kind: 'holdings', periodEnd: list[i].periodEnd,
        alerts: compareHoldings(list[i - 1], list[i]).alerts });
    }
  }

  for (const r of await q(
    `SELECT ticker, quarter_promised, resolved_in_quarter, verbatim_quote, resolution_note, resolved_at FROM guidance_promises
     WHERE ticker IN (${inList(tickers)}) AND status = 'missed' AND resolved_at > ?`, [...tickers, since])) {
    events.push({ ticker: String(r.ticker), at: String(r.resolved_at), kind: 'promise', quarterPromised: String(r.quarter_promised),
      resolvedInQuarter: String(r.resolved_in_quarter ?? ''), quote: String(r.verbatim_quote), note: String(r.resolution_note ?? '') });
  }
  return { events, names };
}

// ── Sending ───────────────────────────────────────────────────────────────────

export type AlertSender = (to: string, subject: string, html: string, headers: Record<string, string>) => Promise<void>;

export interface Recipient {
  userId:     string;
  email:      string;
  frequency:  AlertFrequency;
  lastSentAt: string | null;
  token:      string;
  tickers:    string[];
}

/** Users with email on, a company on their list, and no email yet this period; longest-waiting first. */
export async function listDueRecipients(now: Date): Promise<Recipient[]> {
  const { rows } = await db().execute({
    sql: `SELECT p.clerk_user_id, p.email, p.frequency, p.last_sent_at, p.unsubscribe_token, uc.ticker
          FROM user_alert_prefs p JOIN user_companies uc ON uc.clerk_user_id = p.clerk_user_id
          WHERE p.email_enabled = 1 AND p.email <> ''
            AND (p.last_sent_at IS NULL
              OR (p.frequency = 'weekly' AND p.last_sent_at <= ?)
              OR (p.frequency <> 'weekly' AND p.last_sent_at <= ?))
          ORDER BY COALESCE(p.last_sent_at, ''), p.clerk_user_id, uc.added_at`,
    args: [dueBefore('weekly', now), dueBefore('daily', now)],
  });
  const byUser = new Map<string, Recipient>();
  for (const r of rows) {
    const id = String(r.clerk_user_id);
    let rec = byUser.get(id);
    if (!rec) {
      rec = { userId: id, email: String(r.email), frequency: r.frequency === 'weekly' ? 'weekly' : 'daily',
        lastSentAt: r.last_sent_at == null ? null : String(r.last_sent_at), token: String(r.unsubscribe_token), tickers: [] };
      byUser.set(id, rec);
    }
    rec.tickers.push(String(r.ticker));
  }
  return [...byUser.values()];
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/**
 * The daily job's user-alerts step. At most `limit` emails (USER_ALERTS_PER_RUN, 200), one at a
 * time with a pause between them (Brevo rate limits). last_sent_at moves only after Brevo accepts
 * the email, and to the time this run started reading, so nothing stored meanwhile is skipped.
 */
export async function sendUserAlerts(opts: {
  now?: Date; limit?: number; delayMs?: number; send?: AlertSender;
  recipients?: Recipient[];
  gather?: typeof gatherAlertEvents;
  markSent?: (userId: string, at: string) => Promise<void>;
} = {}): Promise<{ sent: number; skipped: number; failures: string[] }> {
  const now = opts.now ?? new Date();
  const limit = opts.limit ?? (Number(process.env.USER_ALERTS_PER_RUN) || 200);
  const delayMs = opts.delayMs ?? 500;
  const send = opts.send ?? sendEmailTo;
  const gather = opts.gather ?? gatherAlertEvents;
  const markSent = opts.markSent ?? (async (userId: string, at: string) => {
    await db().execute({ sql: 'UPDATE user_alert_prefs SET last_sent_at = ? WHERE clerk_user_id = ?', args: [at, userId] });
  });
  // The unsubscribe link must work, so no email without a public backend URL.
  const api = (process.env.BACKEND_PUBLIC_URL ?? '').replace(/\/+$/, '');
  if (!/^https?:\/\//.test(api)) return { sent: 0, skipped: 0, failures: ['BACKEND_PUBLIC_URL not set: no unsubscribe link, nothing sent'] };
  const site = (process.env.FRONTEND_URL ?? '').replace(/\/+$/, '');
  const manageUrl = /^https?:\/\//.test(site) ? `${site}/pipeline` : null;

  const startedAt = sqlTime(now);
  const recipients = opts.recipients ?? await listDueRecipients(now);
  if (!recipients.length) return { sent: 0, skipped: 0, failures: [] };
  const sinceOf = (r: Recipient) => sinceFor(r, now);
  const earliest = recipients.map(sinceOf).sort()[0];
  const { events, names } = await gather([...new Set(recipients.flatMap(r => r.tickers))], earliest);

  let sent = 0, skipped = 0;
  const failures: string[] = [];
  for (const r of recipients) {
    if (sent >= limit) break;
    const unsubscribeUrl = `${api}/api/alerts/unsubscribe?token=${encodeURIComponent(r.token)}`;
    const digest = buildDigest({ tickers: r.tickers, names, events, since: sinceOf(r), frequency: r.frequency, unsubscribeUrl, manageUrl });
    if (!digest) { skipped++; continue; }
    if (sent > 0 && delayMs > 0) await sleep(delayMs);
    try {
      await send(r.email, digest.subject, digest.html, { 'List-Unsubscribe': `<${unsubscribeUrl}>` });
    } catch (err) {
      // the user id, not the address: this list goes to the owner's Telegram
      failures.push(`${r.userId.slice(0, 16)}: ${String((err as Error).message ?? err).slice(0, 100)}`);
      continue;
    }
    sent++;
    await markSent(r.userId, startedAt).catch(err => failures.push(`${r.userId.slice(0, 16)}: sent, but last_sent_at not saved (${String(err).slice(0, 60)})`));
  }
  return { sent, skipped, failures };
}
