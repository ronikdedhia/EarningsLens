import { Router, Request, Response, NextFunction } from 'express';
import { publicPagesEnabled, getPublicCompanyPage, listPublicTickers, takeToken, clientKey, type Bucket } from '../services/public.service';

// 2026-12-20: unauthenticated, read-only data for the public company pages (/c/<ticker>).
// Listed in PUBLIC_GET (middleware/auth.ts). 404 for everything unless PUBLIC_PAGES=1.
// The response is an explicit allowlist (public.service.ts): no exchange prices or
// anything computed from them.

const router = Router();
const buckets = new Map<string, Bucket>();
const CACHE = 'public, s-maxage=3600, stale-while-revalidate=86400';

const safe = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response) =>
  fn(req, res).catch(err => {
    console.error(`[public] ${req.method} ${req.path}:`, String(err).slice(0, 200));
    if (!res.headersSent) res.status(500).json({ error: 'failed to load' });
  });

router.use((req: Request, res: Response, next: NextFunction) => {
  if (!publicPagesEnabled()) return res.status(404).json({ error: 'not found' });
  if (!takeToken(buckets, clientKey(req.headers['x-forwarded-for'], req.socket.remoteAddress), Date.now())) {
    res.setHeader('Retry-After', '5');
    return res.status(429).json({ error: 'too many requests' });
  }
  return next();
});

// GET /api/public/companies — tickers that have a public page (the sitemap)
router.get('/companies', safe(async (_req: Request, res: Response) => {
  const tickers = await listPublicTickers();
  res.setHeader('Cache-Control', CACHE);
  return res.json({ tickers });
}));

// GET /api/public/company/:ticker — the public page's data; 404 unless deep tier with an analysed call
router.get('/company/:ticker', safe(async (req: Request, res: Response) => {
  const t = String(req.params.ticker ?? '').trim().toUpperCase();
  if (!/^[A-Z0-9&_-]{1,20}$/.test(t)) return res.status(404).json({ error: 'not found' });
  const page = await getPublicCompanyPage(t);
  if (!page) return res.status(404).json({ error: 'not found' });
  res.setHeader('Cache-Control', CACHE);
  return res.json(page);
}));

export { router as publicRouter };
