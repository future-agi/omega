// Loads a fake site from its sitemap through an injected fetch and crawls it through a stand-in Firecrawl
// client: no network, no key.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { FirecrawlClient, WebPageFetch } from "@omega/core";
import { crawlWithFirecrawl, loadDocsSite, main } from "./web-site-loaders.ts";

const SITE = "https://docs.example.com";
const PAGES: Record<string, string> = {
  [`${SITE}/sitemap.xml`]: `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
    <url><loc>${SITE}/docs/start</loc><lastmod>2026-03-01</lastmod></url>
    <url><loc>${SITE}/docs/private/keys</loc></url>
    <url><loc>${SITE}/blog/news</loc></url>
    <url><loc>https://other.example.org/docs/x</loc></url>
  </urlset>`,
  [`${SITE}/robots.txt`]: "User-agent: *\nDisallow: /docs/private/\n",
  [`${SITE}/docs/start`]: "<html><head><title>Start</title></head><body><main><h1>Getting started</h1><p>Install the package.</p></main></body></html>"
};

function fakeFetch(requests: string[] = []): WebPageFetch {
  return async (url) => {
    requests.push(url);
    const body = PAGES[url];
    const type = url.endsWith(".xml") ? "application/xml" : url.endsWith("robots.txt") ? "text/plain" : "text/html";
    return {
      status: body === undefined ? 404 : 200,
      url,
      headers: { get: (name: string) => (name.toLowerCase() === "content-type" ? type : null) },
      body: new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode(body ?? "")); controller.close(); } })
    };
  };
}

function fakeClient(): FirecrawlClient {
  const pages = [1, 2].map((n) => ({ markdown: `# Firecrawl page ${n}\nBody ${n}`, metadata: { sourceURL: `${SITE}/fc/${n}`, title: `Page ${n}` } }));
  return {
    scrape: async () => pages[0]!,
    startCrawl: async () => ({ id: "job-1" }),
    crawlStatus: async () => ({ status: "completed", data: pages }),
    map: async () => ({ links: [] })
  };
}

if (process.argv.includes("--example")) {
  await main(`${SITE}/sitemap.xml`, fakeFetch(), fakeClient());
} else {
  test("the sitemap loader keeps /docs/ pages that robots.txt allows", async () => {
    const requests: string[] = [];
    const docs = await loadDocsSite(`${SITE}/sitemap.xml`, fakeFetch(requests));
    assert.deepEqual(docs.map((d) => d.metadata.source), [`${SITE}/docs/start`]);
    assert.equal(docs[0]!.metadata.lastmod, "2026-03-01");
    assert.equal(docs[0]!.metadata.sitemap, `${SITE}/sitemap.xml`);
    assert.ok(!requests.includes(`${SITE}/docs/private/keys`), "robots.txt disallows it");
    assert.ok(!requests.includes(`${SITE}/blog/news`), "outside the filter");
    assert.ok(!requests.includes("https://other.example.org/docs/x"), "another origin");
  });

  test("the Firecrawl crawl returns one document per page", async () => {
    const docs = await crawlWithFirecrawl(`${SITE}/`, fakeClient());
    assert.deepEqual(docs.map((d) => d.metadata), [
      { source: `${SITE}/fc/1`, title: "Page 1" }, { source: `${SITE}/fc/2`, title: "Page 2" }
    ]);
  });

  test("the Firecrawl crawl waits the default poll interval between status calls", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const base = fakeClient();
    let polls = 0;
    const client: FirecrawlClient = {
      ...base,
      crawlStatus: async (id, options) => (++polls < 2 ? { status: "scraping", data: [] } : base.crawlStatus(id, options))
    };
    const pending = crawlWithFirecrawl(`${SITE}/`, client);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(polls, 1, "the second poll waits for the interval");
    t.mock.timers.tick(2000);
    assert.equal((await pending).length, 2);
    assert.equal(polls, 2);
  });

  test("main prints each source and first line", async (t) => {
    const log = t.mock.method(console, "log", () => {});
    await main(`${SITE}/sitemap.xml`, fakeFetch(), fakeClient());
    assert.deepEqual(log.mock.calls.map((c) => c.arguments[0]), [
      `${SITE}/docs/start: Getting started`,
      `${SITE}/fc/1: # Firecrawl page 1`,
      `${SITE}/fc/2: # Firecrawl page 2`
    ]);
  });
}
