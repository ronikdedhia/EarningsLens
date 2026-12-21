import type { MetadataRoute } from 'next';
import { publicPagesOn, SITE_URL, SIGNED_IN_ROUTES } from '@/frontend/public-pages';

// 2026-12-20: with public pages on, crawlers get / and /c/<ticker> and are kept out of the
// signed-in app. Off: allow everything, as before there was a robots.txt.

export default function robots(): MetadataRoute.Robots {
  if (!publicPagesOn()) return { rules: { userAgent: '*', allow: '/' } };
  return {
    rules: { userAgent: '*', allow: ['/', '/c/'], disallow: SIGNED_IN_ROUTES },
    sitemap: `${SITE_URL}/sitemap.xml`,
  };
}
