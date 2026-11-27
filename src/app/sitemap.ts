import type { MetadataRoute } from 'next';
import { getPublishedBlogSitemapEntries } from '@/lib/server/blog-server';

const BASE = 'https://sedspakistan.live';

// ISR, regenerated at most once an hour at runtime: a build-time-only
// sitemap (revalidate = false) shipped with zero blog entries when the
// build sandbox could not reach the blog store, and a post published
// after a deploy would wait for the next deploy to be listed. Hourly
// regeneration keeps crawler hits served from cache while the blog
// lookup runs where the data actually lives.
export const revalidate = 3600;

// Static public routes worth indexing.
const STATIC_ROUTES = [
  '',
  '/about',
  '/apply',
  '/induction',
  '/events',
  '/blog',
  '/announcements',
  '/gallery',
  '/contact',
  '/donate',
  '/community',
  '/competitions',
  '/store',
  '/store/returns',
];

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  // One generation instant for the static entries: the sitemap is
  // produced in a single pass, so every static lastModified is the
  // same moment by construction. Blog entries carry their own
  // updated/published dates.
  const generatedAt = new Date();
  const staticEntries: MetadataRoute.Sitemap = STATIC_ROUTES.map((route) => ({
    url: `${BASE}${route}`,
    lastModified: generatedAt,
    changeFrequency: route === '' ? 'daily' : 'weekly',
    priority: route === '' ? 1 : 0.7,
  }));

  // Published blog posts. The lookup never throws; on any failure the
  // sitemap degrades to the static routes alone rather than breaking.
  let blogEntries: MetadataRoute.Sitemap = [];
  try {
    const posts = await getPublishedBlogSitemapEntries();
    blogEntries = posts.map((post) => ({
      url: `${BASE}/blog/${post.slug}`,
      lastModified: post.lastModified ? new Date(post.lastModified) : generatedAt,
      changeFrequency: 'weekly' as const,
      priority: 0.6,
    }));
  } catch (e: any) {
    console.error('[sitemap] blog entries failed, static routes only:', e?.message || e);
  }

  return [...staticEntries, ...blogEntries];
}
