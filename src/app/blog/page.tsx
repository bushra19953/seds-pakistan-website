import type { Metadata } from 'next';
import BlogsPageClient from './page-client';

// The blog listing used to be a bare client component, so it shipped
// with the root layout's generic title ("SEDS Pakistan Digital Hub")
// and the root canonical (the homepage) — Google saw /blog as a
// duplicate of /. This server wrapper gives the listing its own
// title, description and self-canonical; the list itself stays the
// client component in page-client.tsx.
const BLOG_DESCRIPTION =
  'News, insights, and stories from SEDS Pakistan: student space engineering, missions, and programme announcements.';

export const metadata: Metadata = {
  title: 'Blog',
  description: BLOG_DESCRIPTION,
  alternates: {
    canonical: 'https://sedspakistan.live/blog',
  },
  openGraph: {
    title: 'Blog | SEDS Pakistan',
    description: BLOG_DESCRIPTION,
    url: 'https://sedspakistan.live/blog',
    type: 'website',
  },
  twitter: {
    card: 'summary_large_image',
    title: 'Blog | SEDS Pakistan',
    description: BLOG_DESCRIPTION,
  },
};

export default function BlogsPage(props: { className?: string }) {
  return <BlogsPageClient {...props} />;
}
