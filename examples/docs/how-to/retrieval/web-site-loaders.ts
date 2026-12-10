import { createFirecrawlClient, loadFirecrawl, loadSitemap, type FirecrawlClient, type LoadedDocument, type WebPageFetch } from "@omega/core";

/** Load the pages a sitemap lists under /docs/, at most 20, with robots.txt honoured. */
export async function loadDocsSite(sitemapUrl: string, fetch: WebPageFetch = globalThis.fetch): Promise<LoadedDocument[]> {
  return loadSitemap(sitemapUrl, {
    fetch,
    maxUrls: 20, // (1)
    filterUrls: [new URL("/docs/", sitemapUrl).href] // (2)
  });
}

/** Crawl a site through Firecrawl: at most 5 pages, one link deep. Each page costs credits. */
export async function crawlWithFirecrawl(url: string, client: FirecrawlClient): Promise<LoadedDocument[]> {
  return loadFirecrawl(url, { client, mode: "crawl", maxPages: 5, maxDepth: 1 }); // (3)
}

/** Print each document's source and first line. */
export async function main(sitemapUrl: string, fetch: WebPageFetch, client: FirecrawlClient) {
  const docs = [...await loadDocsSite(sitemapUrl, fetch), ...await crawlWithFirecrawl(new URL("/", sitemapUrl).href, client)];
  for (const doc of docs) console.log(`${String(doc.metadata.source)}: ${doc.pageContent.split("\n")[0]}`);
  return docs;
}

if (process.argv[1] === import.meta.filename) {
  const sitemap = process.argv[2];
  if (sitemap === undefined) throw new Error("Pass the sitemap URL.");
  const key = process.env.FIRECRAWL_API_KEY;
  if (key === undefined) throw new Error("Set FIRECRAWL_API_KEY.");
  await main(sitemap, globalThis.fetch, createFirecrawlClient({ apiKey: key }));
}
