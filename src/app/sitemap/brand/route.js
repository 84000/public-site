import { PROXY_USER_AGENT } from '../../../lib/proxy-request';

const BRAND_SITEMAP_URL = 'https://brand.84000.co/sitemap.xml';
const REVALIDATE_SECONDS = 3600;

export async function GET() {
  const res = await fetch(BRAND_SITEMAP_URL, {
    headers: { 'user-agent': PROXY_USER_AGENT },
    next: { revalidate: REVALIDATE_SECONDS },
  });

  if (!res.ok) {
    return new Response('Sitemap unavailable', { status: res.status });
  }

  const webflowXml = await res.text();
  const rewritten = webflowXml.replaceAll('brand.84000.co', '84000.co');

  // Always XML: Webflow labels its sitemap application/rss+xml, which sitemap readers don't expect.
  const headers = new Headers();
  headers.set('Content-Type', 'application/xml; charset=utf-8');

  return new Response(rewritten, { headers });
}
