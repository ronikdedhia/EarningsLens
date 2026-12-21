// 2026-12-21: Premium through Razorpay, built as a DEMO: a one-time payment for PREMIUM_DAYS of
// Premium, no subscriptions or webhooks. With test keys (rzp_test_...) no real money moves; the
// UI says so. Flow: POST /api/billing/order creates a Razorpay order for the signed-in user ->
// the browser opens Razorpay Checkout -> POST /api/billing/verify checks Razorpay's signature
// (HMAC-SHA256 of "order_id|payment_id" with the key secret) and records Premium until a date.
//
// Premium = users.is_premium = 1 (set by hand, never expires) OR a paid billing order whose
// premium_until is in the future. Paid time stacks: paying again extends from the current end.
// The billing table is created on first use as well as in scripts/init-db.ts, so a backend
// deployed before the next db:init still works.
import { createHmac, timingSafeEqual, randomBytes } from 'node:crypto';
import { db, upsertUser } from './turso.service';

export const DEFAULT_PRICE_INR = 499;
export const DEFAULT_PREMIUM_DAYS = 30;
const RAZORPAY_API = 'https://api.razorpay.com/v1';

export interface BillingConfig {
  keyId:     string;
  keySecret: string;
  priceInr:  number;
  days:      number;
}

/** null when the keys aren't set (the panel then says payments aren't configured). */
export function billingConfig(env: Record<string, string | undefined> = process.env): BillingConfig | null {
  const keyId = (env.RAZORPAY_KEY_ID ?? '').trim();
  const keySecret = (env.RAZORPAY_KEY_SECRET ?? '').trim();
  if (!keyId || !keySecret) return null;
  const price = Number(env.PREMIUM_PRICE_INR);
  const days = Number(env.PREMIUM_DAYS);
  return {
    keyId, keySecret,
    priceInr: Number.isFinite(price) && price >= 1 ? Math.round(price) : DEFAULT_PRICE_INR,
    days: Number.isInteger(days) && days >= 1 && days <= 366 ? days : DEFAULT_PREMIUM_DAYS,
  };
}

export const isTestKey = (keyId: string) => keyId.startsWith('rzp_test_');

/** Razorpay's payment signature: hex HMAC-SHA256 of "order_id|payment_id" with the key secret. */
export function expectedSignature(orderId: string, paymentId: string, keySecret: string): string {
  return createHmac('sha256', keySecret).update(`${orderId}|${paymentId}`).digest('hex');
}

export function signatureValid(orderId: string, paymentId: string, signature: string, keySecret: string): boolean {
  const want = Buffer.from(expectedSignature(orderId, paymentId, keySecret), 'utf8');
  const got = Buffer.from(String(signature), 'utf8');
  return want.length === got.length && timingSafeEqual(want, got);
}

/** SQLite datetime('now') format, UTC: "YYYY-MM-DD HH:MM:SS". */
export const sqlTime = (d: Date) => d.toISOString().slice(0, 19).replace('T', ' ');

/** New end of Premium: `days` after the later of now and the current end. */
export function extendPremium(currentUntil: string | null, now: Date, days: number): string {
  const cur = currentUntil ? new Date(`${currentUntil.replace(' ', 'T')}Z`) : null;
  const from = cur && cur > now ? cur : now;
  return sqlTime(new Date(from.getTime() + days * 86_400_000));
}

// ── Storage ──────────────────────────────────────────────────────────────────

export const BILLING_TABLE_SQL = `CREATE TABLE IF NOT EXISTS billing_orders (
    order_id      TEXT PRIMARY KEY,          -- Razorpay order id (order_...)
    clerk_user_id TEXT NOT NULL,
    amount_paise  INTEGER NOT NULL,
    currency      TEXT NOT NULL DEFAULT 'INR',
    days          INTEGER NOT NULL,
    test_mode     INTEGER NOT NULL DEFAULT 1,
    status        TEXT NOT NULL DEFAULT 'created' CHECK (status IN ('created','paid')),
    payment_id    TEXT,
    premium_until TEXT,                      -- UTC, set when paid
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    paid_at       TEXT
  )`;

let tableReady: Promise<void> | null = null;
function ensureTable(): Promise<void> {
  tableReady ??= db().execute(BILLING_TABLE_SQL).then(() => undefined).catch(err => { tableReady = null; throw err; });
  return tableReady;
}

/** Latest end of paid Premium for a user, or null. Never throws (a missing table means none). */
export async function paidPremiumUntil(clerkUserId: string): Promise<string | null> {
  try {
    const { rows } = await db().execute({
      sql: `SELECT MAX(premium_until) AS until FROM billing_orders WHERE clerk_user_id = ? AND status = 'paid'`,
      args: [clerkUserId],
    });
    return (rows[0]?.until as string | null) ?? null;
  } catch {
    return null;
  }
}

export interface BillingStatus {
  configured: boolean;
  testMode:   boolean;
  priceInr:   number;
  days:       number;
  premium:    boolean;
  lifetime:   boolean;          // is_premium set by hand
  premiumUntil: string | null;  // paid Premium end, UTC
}

export async function billingStatus(clerkUserId: string, cfg = billingConfig(), now = new Date()): Promise<BillingStatus> {
  const [{ rows }, until] = await Promise.all([
    db().execute({ sql: 'SELECT is_premium FROM users WHERE clerk_user_id = ?', args: [clerkUserId] }),
    paidPremiumUntil(clerkUserId),
  ]);
  const lifetime = Number(rows[0]?.is_premium ?? 0) === 1;
  const paid = !!until && until > sqlTime(now);
  return {
    configured: !!cfg, testMode: cfg ? isTestKey(cfg.keyId) : true,
    priceInr: cfg?.priceInr ?? DEFAULT_PRICE_INR, days: cfg?.days ?? DEFAULT_PREMIUM_DAYS,
    premium: lifetime || paid, lifetime, premiumUntil: until,
  };
}

// ── Razorpay calls ───────────────────────────────────────────────────────────

export type HttpFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) =>
  Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

export class BillingError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

export interface CreatedOrder { orderId: string; amountPaise: number; currency: 'INR'; keyId: string; testMode: boolean; days: number }

export async function createOrder(clerkUserId: string, cfg: BillingConfig, http: HttpFetch = fetch as unknown as HttpFetch): Promise<CreatedOrder> {
  await ensureTable();
  await upsertUser(clerkUserId);
  const amountPaise = cfg.priceInr * 100;
  const receipt = `el_${randomBytes(8).toString('hex')}`;   // max 40 chars; no user id in it
  const res = await http(`${RAZORPAY_API}/orders`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${cfg.keyId}:${cfg.keySecret}`).toString('base64')}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ amount: amountPaise, currency: 'INR', receipt, notes: { product: `EarningsLens Premium, ${cfg.days} days` } }),
  });
  const body = await res.json().catch(() => ({})) as { id?: string; error?: { description?: string } };
  if (!res.ok || !body.id) {
    throw new BillingError(`Razorpay refused the order (HTTP ${res.status}${body.error?.description ? `: ${body.error.description}` : ''})`, 502);
  }
  await db().execute({
    sql: `INSERT INTO billing_orders (order_id, clerk_user_id, amount_paise, currency, days, test_mode) VALUES (?, ?, ?, 'INR', ?, ?)`,
    args: [body.id, clerkUserId, amountPaise, cfg.days, isTestKey(cfg.keyId) ? 1 : 0],
  });
  return { orderId: body.id, amountPaise, currency: 'INR', keyId: cfg.keyId, testMode: isTestKey(cfg.keyId), days: cfg.days };
}

/**
 * Checks the payment Razorpay Checkout returned and records Premium. The order must be this
 * user's; verifying the same payment twice is harmless (returns the stored end date).
 */
export async function verifyPayment(clerkUserId: string, p: { orderId: string; paymentId: string; signature: string },
                                    cfg: BillingConfig, now = new Date()): Promise<{ premiumUntil: string }> {
  if (!signatureValid(p.orderId, p.paymentId, p.signature, cfg.keySecret)) throw new BillingError('Payment signature did not match', 400);
  await ensureTable();
  const { rows } = await db().execute({
    sql: 'SELECT clerk_user_id, status, days, premium_until FROM billing_orders WHERE order_id = ?',
    args: [p.orderId],
  });
  const order = rows[0];
  if (!order || String(order.clerk_user_id) !== clerkUserId) throw new BillingError('Unknown order', 404);
  if (order.status === 'paid') return { premiumUntil: String(order.premium_until) };
  const until = extendPremium(await paidPremiumUntil(clerkUserId), now, Number(order.days));
  const res = await db().execute({
    sql: `UPDATE billing_orders SET status = 'paid', payment_id = ?, premium_until = ?, paid_at = ?
          WHERE order_id = ? AND status = 'created'`,
    args: [p.paymentId, until, sqlTime(now), p.orderId],
  });
  if (!res.rowsAffected) {   // a parallel verify of the same order won
    const again = await db().execute({ sql: 'SELECT premium_until FROM billing_orders WHERE order_id = ?', args: [p.orderId] });
    return { premiumUntil: String(again.rows[0]?.premium_until) };
  }
  return { premiumUntil: until };
}
