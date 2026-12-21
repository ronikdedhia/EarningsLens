import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { currentUserId } from '../middleware/auth';
import { companyLimitError, getCompany, listUserCompanies, trackUserCompany, untrackUserCompany, FREE_COMPANY_LIMIT, isUserPremium } from '../services/turso.service';
import { getAlertPrefs, saveAlertPrefs, unsubscribeByToken, clerkEmailLookup, PrefsError, type EmailLookup } from '../services/user-alerts.service';

// 2026-12-20: per-user alert settings and companies. Everything here needs sign-in except
// GET /unsubscribe (the link in each email; see PUBLIC_GET in middleware/auth.ts).

const PrefsBody = z.object({
  emailEnabled: z.boolean().optional(),
  frequency:    z.enum(['daily', 'weekly']).optional(),
}).strict();

const TICKER_RE = /^[A-Z0-9&-]{1,20}$/;

const UNSUBSCRIBED_PAGE = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Unsubscribed · EarningsLens</title></head>
<body style="font-family:system-ui,sans-serif;background:#0f1117;color:#e2e8f0;display:flex;justify-content:center;padding:64px 16px;">
<div style="max-width:420px;"><h1 style="color:#f59e0b;font-size:18px;">EarningsLens</h1>
<p>If this link was valid, alert emails for it are now off. You can turn them back on from the Coverage page when signed in.</p></div>
</body></html>`;

export function createAlertsRouter(deps: { lookupEmail: EmailLookup } = { lookupEmail: clerkEmailLookup }): Router {
  const router = Router();

  /** The signed-in user, or a 401. Alerts need a real user id (none in the local no-Clerk bypass). */
  const userOr401 = (res: Response): string | null => {
    const id = currentUserId(res);
    if (!id) res.status(401).json({ error: 'Sign in required' });
    return id ?? null;
  };
  const fail = (res: Response, err: unknown) => {
    console.error('[alerts]', err);
    res.status(500).json({ error: 'Something went wrong' });
  };

  // GET /api/alerts/unsubscribe?token= — public. Same answer whether or not the token matched.
  router.get('/unsubscribe', async (req: Request, res: Response) => {
    try {
      await unsubscribeByToken(String(req.query.token ?? ''));
    } catch (err) {
      console.error('[alerts] unsubscribe failed:', err);
      return res.status(500).type('text/plain').send('Could not update your settings. Please try the link again later.');
    }
    res.set('Cache-Control', 'no-store').set('Referrer-Policy', 'no-referrer').type('html').send(UNSUBSCRIBED_PAGE);
  });

  // GET /api/alerts/prefs
  router.get('/prefs', async (_req: Request, res: Response) => {
    const userId = userOr401(res);
    if (!userId) return;
    try {
      const p = await getAlertPrefs(userId);
      res.json({ emailEnabled: p.emailEnabled, frequency: p.frequency, email: p.email || null, lastSentAt: p.lastSentAt });
    } catch (err) { fail(res, err); }
  });

  // PUT /api/alerts/prefs { emailEnabled?, frequency? }
  router.put('/prefs', async (req: Request, res: Response) => {
    const userId = userOr401(res);
    if (!userId) return;
    const body = PrefsBody.safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: 'Expected { emailEnabled?: boolean, frequency?: "daily" | "weekly" }' });
    try {
      const p = await saveAlertPrefs(userId, body.data, deps.lookupEmail);
      res.json({ emailEnabled: p.emailEnabled, frequency: p.frequency, email: p.email || null, lastSentAt: p.lastSentAt });
    } catch (err) {
      if (err instanceof PrefsError) return res.status(400).json({ error: err.message });
      fail(res, err);
    }
  });

  // GET /api/alerts/watchlist — the user's companies (user_companies) and the free-tier limit
  router.get('/watchlist', async (_req: Request, res: Response) => {
    const userId = userOr401(res);
    if (!userId) return;
    try {
      const [companies, premium] = await Promise.all([listUserCompanies(userId), isUserPremium(userId)]);
      res.json({ companies, limit: premium ? null : FREE_COMPANY_LIMIT });
    } catch (err) { fail(res, err); }
  });

  // POST /api/alerts/watchlist { ticker } — a company already in coverage; new ones go through Coverage
  router.post('/watchlist', async (req: Request, res: Response) => {
    const userId = userOr401(res);
    if (!userId) return;
    const t = String((req.body as { ticker?: unknown })?.ticker ?? '').trim().toUpperCase();
    if (!TICKER_RE.test(t)) return res.status(400).json({ error: 'Invalid ticker format' });
    try {
      if (!(await getCompany(t))) return res.status(404).json({ error: `${t} isn't in coverage yet. Add it above first.` });
      const mine = await listUserCompanies(userId);
      if (!mine.some(c => c.ticker === t)) {
        const limit = await companyLimitError(userId);
        if (limit) return res.status(402).json(limit);
        await trackUserCompany(userId, t);
      }
      res.json({ companies: await listUserCompanies(userId) });
    } catch (err) { fail(res, err); }
  });

  // DELETE /api/alerts/watchlist/:ticker (or ?ticker=). Frees a free-tier slot.
  router.delete(['/watchlist', '/watchlist/:ticker'], async (req: Request, res: Response) => {
    const userId = userOr401(res);
    if (!userId) return;
    const t = String(req.params.ticker ?? req.query.ticker ?? '').trim().toUpperCase();
    if (!TICKER_RE.test(t)) return res.status(400).json({ error: 'Invalid ticker format' });
    try {
      await untrackUserCompany(userId, t);
      res.json({ companies: await listUserCompanies(userId) });
    } catch (err) { fail(res, err); }
  });

  return router;
}

export const alertsRouter = createAlertsRouter();
