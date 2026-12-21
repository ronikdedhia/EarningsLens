// 2026-12-20: public company pages (/c/<ticker>), sitemap and robots. Server-side only.
// Off unless NEXT_PUBLIC_PUBLIC_PAGES=1 (and PUBLIC_PAGES=1 on the backend). The data comes from
// GET /api/public/company/:ticker, which returns an allowlist: no exchange prices or anything
// computed from them (see the backend's public.service.ts).

const API = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001';
export const REVALIDATE_SECONDS = 3600;

/** App pages behind sign-in (AuthGate): kept out of search engines when public pages are on. */
export const SIGNED_IN_ROUTES = [
  '/research', '/sentiment', '/keywords', '/pipeline', '/management', '/promises', '/diff', '/redflags',
  '/sector', '/daily-feed', '/scorecard', '/company', '/scans', '/results', '/market', '/relative',
  '/sign-in', '/sign-up', '/version',
];

export const publicPagesOn = () => process.env.NEXT_PUBLIC_PUBLIC_PAGES === '1';

/** Canonical origin: Vercel's production domain when set, else the live site. */
export const SITE_URL = process.env.VERCEL_PROJECT_PRODUCTION_URL
  ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
  : 'https://earnings-lens.vercel.app';

// Same shape as the backend's PublicCompanyPage
export interface PublicCompanyPage {
  ticker: string;
  name:   string;
  sector: string;
  overview: {
    quarter: string; business: string;
    segments: Array<{ name: string; detail: string }>;
    catalysts: Array<{ title: string; detail: string; quote: string; status: string }>;
    risks: string[]; unverifiedFigures: string[]; generatedAt: string;
  } | null;
  redFlags: { quarter: string; flags: Array<{ type: string; severity: string; quote: string }> } | null;
  promises: Array<{ quarter: string; category: string; quote: string; status: string }>;
  management: Array<{ quarter: string; composite: number }>;
  financials: Array<{
    quarter: string; periodEnd: string; basis: string; filedAt: string;
    revenue: number | null; ebitda: number | null; pat: number | null; eps: number | null;
  }>;
  shareholding: Array<{
    quarter: string; periodEnd: string;
    promoter: number | null; fii: number | null; dii: number | null; mf: number | null; publicPct: number | null;
  }>;
  sources: Array<{ label: string; url: string }>;
}

/** The page data, or null when the backend says 404 (not eligible, or the feature is off there). */
export async function fetchPublicCompany(ticker: string): Promise<PublicCompanyPage | null> {
  const r = await fetch(`${API}/api/public/company/${encodeURIComponent(ticker.toUpperCase())}`,
    { next: { revalidate: REVALIDATE_SECONDS } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`public company ${ticker}: HTTP ${r.status}`);
  return r.json();
}

/** Tickers with a public page; empty when the backend is unreachable (the sitemap then lists only /). */
export async function fetchPublicTickers(): Promise<string[]> {
  try {
    const r = await fetch(`${API}/api/public/companies`, { next: { revalidate: REVALIDATE_SECONDS } });
    if (!r.ok) return [];
    const d = await r.json() as { tickers?: unknown };
    return Array.isArray(d.tickers) ? d.tickers.filter((t): t is string => typeof t === 'string') : [];
  } catch {
    return [];
  }
}

/** First sentence(s) of the overview, cut to ~155 characters for the meta description. */
export function metaDescription(p: Pick<PublicCompanyPage, 'name' | 'ticker' | 'overview'>): string {
  const fallback = `${p.name} (${p.ticker}): quarterly results, shareholding and an analysis of the latest earnings call.`;
  const text = (p.overview?.business ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return fallback;
  if (text.length <= 155) return text;
  const cut = text.slice(0, 154);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), 100)).trimEnd()}…`;
}
