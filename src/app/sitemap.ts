import type { MetadataRoute } from 'next';
import { fetchPublicTickers, publicPagesOn, SITE_URL } from '@/frontend/public-pages';

// 2026-12-20: / plus /c/<ticker> for every company with a public page. Only / when
// NEXT_PUBLIC_PUBLIC_PAGES is off or the backend can't be reached.
export const revalidate = 3600;   // a literal: Next reads segment config statically

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const home = { url: `${SITE_URL}/` };
  if (!publicPagesOn()) return [home];
  const tickers = await fetchPublicTickers();
  return [home, ...tickers.map(t => ({ url: `${SITE_URL}/c/${encodeURIComponent(t)}`, changeFrequency: 'weekly' as const }))];
}
