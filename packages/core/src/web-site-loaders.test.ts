import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import type * as SiteModule from "./web-site-loaders.js";
import type { FirecrawlClient, FirecrawlFetch, FirecrawlPage } from "./web-site-loaders.js";
import type { WebPageFetch, WebPageResponse } from "./document-loaders.js";

// Loaded inside each test, so a missing or broken module fails each test by name.
const load = (): Promise<typeof SiteModule> => import("./web-site-loaders.js");

const KEY = "test-key";
const ORIGIN = "https://site.example";
const encoder = new TextEncoder();

function reply(url: string, body: string | Uint8Array, init: { status?: number; type?: string; landed?: string } = {}): WebPageResponse {
  const bytes = typeof body === "string" ? encoder.encode(body) : body;
  return {
    status: init.status ?? 200,
    url: init.landed ?? url,
    headers: { get: (name: string) => (name.toLowerCase() === "content-type" ? init.type ?? "text/html" : null) },
    body: new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(bytes); controller.close(); } })
  };
}

function site(routes: Record<string, string | Uint8Array | ((url: string) => WebPageResponse)>) {
  const calls: string[] = [];
  const fetch: WebPageFetch = async (url) => {
    calls.push(url);
    const route = routes[url];
    if (route === undefined) return reply(url, "missing", { status: 404 });
    if (typeof route === "function") return route(url);
    return reply(url, route, { type: url.endsWith(".xml") || url.endsWith(".gz") ? "application/xml" : url.endsWith("robots.txt") ? "text/plain" : "text/html" });
  };
  return { fetch, calls };
}

const urlset = (...locs: Array<string | [string, string]>) =>
  `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${locs
    .map((l) => (typeof l === "string" ? `<url><loc>${l}</loc></url>` : `<url><loc>${l[0]}</loc><lastmod>${l[1]}</lastmod></url>`)).join("")}</urlset>`;
const index = (...locs: string[]) =>
  `<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${locs.map((l) => `<sitemap><loc>${l}</loc></sitemap>`).join("")}</sitemapindex>`;
const html = (title: string) => `<html><head><title>${title}</title></head><body><main><p>${title} body text.</p></main></body></html>`;

describe("sitemap loader", () => {
  it("loadSitemapUrls reads loc and lastmod from a urlset", async () => {
    const { loadSitemapUrls } = await load();
    const { fetch } = site({ [`${ORIGIN}/sitemap.xml`]: urlset([`${ORIGIN}/a`, "2026-01-02"], ` ${ORIGIN}/b `, "ftp://site.example/c", "/relative", "not a url") });
    expect(await loadSitemapUrls(`${ORIGIN}/sitemap.xml`, { fetch })).toEqual([
      { loc: `${ORIGIN}/a`, lastmod: "2026-01-02", sitemap: `${ORIGIN}/sitemap.xml` },
      { loc: `${ORIGIN}/b`, sitemap: `${ORIGIN}/sitemap.xml` }
    ]);
    const bare = site({ [`${ORIGIN}/s.xml`]: `<urlset><url><loc>${ORIGIN}/x</loc></url></urlset>` });
    expect(await loadSitemapUrls(`${ORIGIN}/s.xml`, { fetch: bare.fetch })).toEqual([{ loc: `${ORIGIN}/x`, sitemap: `${ORIGIN}/s.xml` }]);
  });

  it("an over-long loc or lastmod skips that value and keeps the rest of the sitemap", async () => {
    const { loadSitemapUrls } = await load();
    const longLoc = `${ORIGIN}/${"x".repeat(9000)}`;
    const { fetch } = site({ [`${ORIGIN}/s.xml`]: urlset(`${ORIGIN}/a`, longLoc, [`${ORIGIN}/b`, "2".repeat(9000)], `${ORIGIN}/c`) });
    expect(await loadSitemapUrls(`${ORIGIN}/s.xml`, { fetch })).toEqual([
      { loc: `${ORIGIN}/a`, sitemap: `${ORIGIN}/s.xml` },
      { loc: `${ORIGIN}/b`, sitemap: `${ORIGIN}/s.xml` },
      { loc: `${ORIGIN}/c`, sitemap: `${ORIGIN}/s.xml` }
    ]);
  });

  it("a sitemap index is followed up to maxSitemaps", async () => {
    const { loadSitemapUrls } = await load();
    const routes = {
      [`${ORIGIN}/index.xml`]: index(`${ORIGIN}/one.xml`, `${ORIGIN}/two.xml`, `${ORIGIN}/three.xml`),
      [`${ORIGIN}/one.xml`]: urlset(`${ORIGIN}/1`),
      [`${ORIGIN}/two.xml`]: urlset(`${ORIGIN}/2`),
      [`${ORIGIN}/three.xml`]: urlset(`${ORIGIN}/3`)
    };
    const all = site(routes);
    expect((await loadSitemapUrls(`${ORIGIN}/index.xml`, { fetch: all.fetch })).map((e) => e.loc)).toEqual([`${ORIGIN}/1`, `${ORIGIN}/2`, `${ORIGIN}/3`]);
    const capped = site(routes);
    const entries = await loadSitemapUrls(`${ORIGIN}/index.xml`, { fetch: capped.fetch, maxSitemaps: 2 });
    expect(entries.map((e) => e.loc)).toEqual([`${ORIGIN}/1`]);
    expect(capped.calls).toEqual([`${ORIGIN}/index.xml`, `${ORIGIN}/one.xml`]);
  });

  it("maxUrls caps the entries and sameOrigin drops entries off the sitemap origin", async () => {
    const { loadSitemapUrls } = await load();
    const body = urlset(`${ORIGIN}/a`, "https://other.example/b", `${ORIGIN}/c`, `${ORIGIN}/d`);
    const mixed = site({ [`${ORIGIN}/s.xml`]: body });
    expect((await loadSitemapUrls(`${ORIGIN}/s.xml`, { fetch: mixed.fetch })).map((e) => e.loc)).toEqual([`${ORIGIN}/a`, `${ORIGIN}/c`, `${ORIGIN}/d`]);
    expect((await loadSitemapUrls(`${ORIGIN}/s.xml`, { fetch: mixed.fetch, sameOrigin: false })).map((e) => e.loc)).toHaveLength(4);
    expect((await loadSitemapUrls(`${ORIGIN}/s.xml`, { fetch: mixed.fetch, maxUrls: 2 })).map((e) => e.loc)).toEqual([`${ORIGIN}/a`, `${ORIGIN}/c`]);
    const landed = site({ [`${ORIGIN}/s.xml`]: (url) => reply(url, urlset(`${ORIGIN}/a`, "https://moved.example/z"), { type: "application/xml", landed: "https://moved.example/s.xml" }) });
    expect((await loadSitemapUrls(`${ORIGIN}/s.xml`, { fetch: landed.fetch })).map((e) => e.loc)).toEqual(["https://moved.example/z"]);
    const offIndex = site({ [`${ORIGIN}/i.xml`]: index("https://other.example/c.xml", `${ORIGIN}/ok.xml`), [`${ORIGIN}/ok.xml`]: urlset(`${ORIGIN}/ok`) });
    expect((await loadSitemapUrls(`${ORIGIN}/i.xml`, { fetch: offIndex.fetch })).map((e) => e.loc)).toEqual([`${ORIGIN}/ok`]);
    expect(offIndex.calls).not.toContain("https://other.example/c.xml");
  });

  it("filterUrls keeps only entries that start with a listed prefix", async () => {
    const { loadSitemapUrls } = await load();
    const { fetch } = site({ [`${ORIGIN}/s.xml`]: urlset(`${ORIGIN}/docs/a`, `${ORIGIN}/blog/b`, `${ORIGIN}/docs/c`, `${ORIGIN}/guide/d`) });
    expect((await loadSitemapUrls(`${ORIGIN}/s.xml`, { fetch, filterUrls: [`${ORIGIN}/docs/`, `${ORIGIN}/guide/`] })).map((e) => e.loc))
      .toEqual([`${ORIGIN}/docs/a`, `${ORIGIN}/docs/c`, `${ORIGIN}/guide/d`]);
    await expect(loadSitemapUrls(`${ORIGIN}/s.xml`, { fetch, filterUrls: [""] })).rejects.toMatchObject({ code: "invalid_option" });
  });

  it("a gzip sitemap is read and an over-cap sitemap fails with too_large", async () => {
    const { loadSitemapUrls } = await load();
    const zipped = site({ [`${ORIGIN}/s.xml.gz`]: gzipSync(Buffer.from(urlset(`${ORIGIN}/a`))) });
    expect((await loadSitemapUrls(`${ORIGIN}/s.xml.gz`, { fetch: zipped.fetch })).map((e) => e.loc)).toEqual([`${ORIGIN}/a`]);
    const big = urlset(...Array.from({ length: 200 }, (_v, i) => `${ORIGIN}/page-${i}`));
    const raw = site({ [`${ORIGIN}/s.xml`]: big });
    await expect(loadSitemapUrls(`${ORIGIN}/s.xml`, { fetch: raw.fetch, maxSitemapBytes: 1000 })).rejects.toMatchObject({ code: "too_large", loader: "sitemap" });
    const bomb = site({ [`${ORIGIN}/s.xml.gz`]: gzipSync(Buffer.from(big)) });
    expect(gzipSync(Buffer.from(big)).byteLength).toBeLessThan(1000);
    await expect(loadSitemapUrls(`${ORIGIN}/s.xml.gz`, { fetch: bomb.fetch, maxSitemapBytes: 1000 })).rejects.toMatchObject({ code: "too_large" });
  });

  it("a DTD or malformed sitemap fails with invalid_sitemap and no payload", async () => {
    const { loadSitemapUrls } = await load();
    const bad = [
      `<!DOCTYPE urlset [<!ENTITY x "secret-payload">]><urlset><url><loc>&x;</loc></url></urlset>`,
      `<urlset><url><loc>${ORIGIN}/a</loc>`,
      `<html><body>secret-payload</body></html>`,
      `not xml secret-payload`
    ];
    for (const body of bad) {
      const { fetch } = site({ [`${ORIGIN}/s.xml`]: body });
      const error = await loadSitemapUrls(`${ORIGIN}/s.xml`, { fetch }).catch((e: unknown) => e) as SiteModule.WebSiteLoaderError;
      expect(error).toMatchObject({ name: "WebSiteLoaderError", code: "invalid_sitemap", loader: "sitemap" });
      expect(error.message).not.toContain("secret-payload");
      expect(error.message).not.toContain(ORIGIN);
    }
    const { fetch } = site({});
    await expect(loadSitemapUrls(`${ORIGIN}/missing.xml`, { fetch })).rejects.toMatchObject({ code: "fetch_failed", status: 404 });
    await expect(loadSitemapUrls("ftp://site.example/s.xml", { fetch })).rejects.toMatchObject({ code: "unsupported_url" });
  });

  it("loadSitemap loads each page and skips robots-disallowed and failed pages", async () => {
    const { loadSitemap } = await load();
    const { fetch, calls } = site({
      [`${ORIGIN}/sitemap.xml`]: urlset([`${ORIGIN}/a`, "2026-02-03"], `${ORIGIN}/private/b`, `${ORIGIN}/gone`, `${ORIGIN}/c`),
      [`${ORIGIN}/robots.txt`]: "User-agent: *\nDisallow: /private/\n",
      [`${ORIGIN}/a`]: html("Alpha"),
      [`${ORIGIN}/private/b`]: html("Hidden"),
      [`${ORIGIN}/c`]: html("Gamma")
    });
    const docs = await loadSitemap(`${ORIGIN}/sitemap.xml`, { fetch, delayMs: 0 });
    expect(docs.map((d) => d.metadata.source)).toEqual([`${ORIGIN}/a`, `${ORIGIN}/c`]);
    expect(docs[0]!.metadata).toMatchObject({ lastmod: "2026-02-03", sitemap: `${ORIGIN}/sitemap.xml` });
    expect(docs[1]!.metadata.lastmod).toBeUndefined();
    expect(docs[0]!.pageContent).toContain("Alpha body text.");
    expect(calls).not.toContain(`${ORIGIN}/private/b`);
    expect(calls.filter((url) => url === `${ORIGIN}/robots.txt`)).toHaveLength(1);
    const noRobots = await loadSitemap(`${ORIGIN}/sitemap.xml`, { fetch, delayMs: 0, respectRobots: false });
    expect(noRobots.map((d) => d.metadata.source)).toEqual([`${ORIGIN}/a`, `${ORIGIN}/private/b`, `${ORIGIN}/c`]);
    await expect(loadSitemap(`${ORIGIN}/sitemap.xml`, { fetch, delayMs: 0, continueOnFailure: false })).rejects.toBeDefined();
  });

  it("an aborted signal stops before the next request with aborted", async () => {
    const { loadSitemapUrls, loadSitemap, loadFirecrawl } = await load();
    const { fetch, calls } = site({ [`${ORIGIN}/s.xml`]: urlset(`${ORIGIN}/a`) });
    await expect(loadSitemapUrls(`${ORIGIN}/s.xml`, { fetch, signal: AbortSignal.abort() })).rejects.toMatchObject({ code: "aborted", loader: "sitemap" });
    expect(calls).toHaveLength(0);
    const controller = new AbortController();
    const routes = {
      [`${ORIGIN}/s.xml`]: urlset(`${ORIGIN}/a`, `${ORIGIN}/b`),
      [`${ORIGIN}/a`]: (url: string) => { controller.abort(); return reply(url, html("A")); },
      [`${ORIGIN}/b`]: html("B")
    };
    const mid = site(routes);
    await expect(loadSitemap(`${ORIGIN}/s.xml`, { fetch: mid.fetch, delayMs: 0, respectRobots: false, signal: controller.signal })).rejects.toMatchObject({ code: "aborted" });
    expect(mid.calls).not.toContain(`${ORIGIN}/b`);
    const client = fakeClient();
    await expect(loadFirecrawl(`${ORIGIN}/`, { client, signal: AbortSignal.abort() })).rejects.toMatchObject({ code: "aborted", loader: "firecrawl" });
    expect(client.calls).toHaveLength(0);
  });
});

function fakeClient(over: Partial<FirecrawlClient> = {}): FirecrawlClient & { calls: string[] } {
  const calls: string[] = [];
  const base: FirecrawlClient = {
    scrape: async (url) => ({ markdown: `# Page\nBody of ${url}`, metadata: { sourceURL: url, title: "Page", statusCode: 200 } }),
    startCrawl: async () => ({ id: "crawl-1" }),
    crawlStatus: async () => ({ status: "completed", data: [] }),
    map: async () => ({ links: [] }),
    ...over
  };
  const client: FirecrawlClient = {
    scrape: (url, o) => { calls.push(`scrape ${url}`); return base.scrape(url, o); },
    startCrawl: (url, o) => { calls.push(`startCrawl ${url}`); return base.startCrawl(url, o); },
    crawlStatus: (id, o) => { calls.push(`crawlStatus ${id}`); return base.crawlStatus(id, o); },
    map: (url, o) => { calls.push(`map ${url}`); return base.map(url, o); }
  };
  return Object.assign(client, { calls });
}

const pageOf = (n: number): FirecrawlPage => ({ markdown: `Markdown ${n}`, metadata: { sourceURL: `${ORIGIN}/p${n}`, title: `P${n}` } });

describe("firecrawl loader", () => {
  it("firecrawl scrape returns one markdown document with the source URL", async () => {
    const { loadFirecrawl } = await load();
    const seen: unknown[] = [];
    const client = fakeClient({ scrape: async (url, opts) => { seen.push(opts); return { markdown: "Hello **world**", metadata: { sourceURL: `${url}final`, title: "T", statusCode: 200, description: "ignored" } }; } });
    expect(await loadFirecrawl(`${ORIGIN}/`, { client })).toEqual([{ pageContent: "Hello **world**", metadata: { source: `${ORIGIN}/final`, title: "T", statusCode: 200 } }]);
    expect(seen[0]).toMatchObject({ onlyMainContent: true });
    const bare = fakeClient({ scrape: async () => ({ markdown: "x" }) });
    expect((await loadFirecrawl(`${ORIGIN}/in`, { client: bare, onlyMainContent: false }))[0]!.metadata).toEqual({ source: `${ORIGIN}/in` });
    const empty = fakeClient({ scrape: async () => ({ markdown: "  " }) });
    expect(await loadFirecrawl(`${ORIGIN}/`, { client: empty })).toEqual([]);
    const huge = fakeClient({ scrape: async () => ({ markdown: "x".repeat(50) }) });
    await expect(loadFirecrawl(`${ORIGIN}/`, { client: huge, maxChars: 10 })).rejects.toMatchObject({ code: "too_large", loader: "firecrawl" });
  });

  it("firecrawl crawl polls to completed, follows next and stops at maxPages", async () => {
    const { loadFirecrawl } = await load();
    const started: unknown[] = [];
    let polls = 0;
    const client = fakeClient({
      startCrawl: async (_url, opts) => { started.push(opts); return { id: "crawl-9" }; },
      crawlStatus: async (target) => {
        polls++;
        if (target === "crawl-9") return polls < 3 ? { status: "scraping", data: [pageOf(99)] } : { status: "completed", data: [pageOf(1), pageOf(2)], next: `${ORIGIN}/next-1` };
        if (target === `${ORIGIN}/next-1`) return { status: "completed", data: [pageOf(3), pageOf(4)], next: `${ORIGIN}/next-2` };
        return { status: "completed", data: [pageOf(5)] };
      }
    });
    const docs = await loadFirecrawl(`${ORIGIN}/`, { client, mode: "crawl", pollIntervalMs: 0, maxPages: 3 });
    expect(docs.map((d) => d.pageContent)).toEqual(["Markdown 1", "Markdown 2", "Markdown 3"]);
    expect(client.calls.filter((c) => c.startsWith("crawlStatus"))).toEqual(["crawlStatus crawl-9", "crawlStatus crawl-9", "crawlStatus crawl-9", `crawlStatus ${ORIGIN}/next-1`]);
    expect(started[0]).toMatchObject({ limit: 3, maxDiscoveryDepth: 1, onlyMainContent: true });
    const open = await loadFirecrawl(`${ORIGIN}/`, { client: fakeClient({ crawlStatus: async (t) => (t === "crawl-1" ? { status: "completed", data: [pageOf(1)], next: `${ORIGIN}/n` } : { status: "completed", data: [pageOf(2)] }) }), mode: "crawl", pollIntervalMs: 0 });
    expect(open.map((d) => d.pageContent)).toEqual(["Markdown 1", "Markdown 2"]);
  });

  it("firecrawl crawl ends with timeout at maxPolls and crawl_failed on a failed crawl", async () => {
    const { loadFirecrawl } = await load();
    const slow = fakeClient({ crawlStatus: async () => ({ status: "scraping", data: [] }) });
    await expect(loadFirecrawl(`${ORIGIN}/`, { client: slow, mode: "crawl", pollIntervalMs: 0, maxPolls: 3 })).rejects.toMatchObject({ code: "timeout", loader: "firecrawl" });
    expect(slow.calls.filter((c) => c.startsWith("crawlStatus"))).toHaveLength(3);
    const paged = fakeClient({ crawlStatus: async () => ({ status: "completed", data: [pageOf(1)], next: `${ORIGIN}/next` }) });
    await expect(loadFirecrawl(`${ORIGIN}/`, { client: paged, mode: "crawl", pollIntervalMs: 0, maxPolls: 2, maxPages: 50 })).rejects.toMatchObject({ code: "timeout" });
    for (const status of ["failed", "cancelled"]) {
      const dead = fakeClient({ crawlStatus: async () => ({ status, data: [pageOf(1)] }) });
      await expect(loadFirecrawl(`${ORIGIN}/`, { client: dead, mode: "crawl", pollIntervalMs: 0 })).rejects.toMatchObject({ code: "crawl_failed" });
    }
    await expect(loadFirecrawl(`${ORIGIN}/`, { client: slow, mode: "crawl", pollIntervalMs: 5, maxWaitMs: 1 })).rejects.toMatchObject({ code: "timeout" });
  });

  it("firecrawl map returns one document per link", async () => {
    const { loadFirecrawl } = await load();
    const limits: unknown[] = [];
    const client = fakeClient({ map: async (_url, opts) => { limits.push(opts); return { links: [{ url: `${ORIGIN}/a`, title: "A", description: "About A" }, { url: `${ORIGIN}/b` }] }; } });
    expect(await loadFirecrawl(`${ORIGIN}/`, { client, mode: "map", maxPages: 5 })).toEqual([
      { pageContent: `${ORIGIN}/a`, metadata: { source: `${ORIGIN}/a`, title: "A", description: "About A" } },
      { pageContent: `${ORIGIN}/b`, metadata: { source: `${ORIGIN}/b` } }
    ]);
    expect(limits[0]).toMatchObject({ limit: 5 });
  });
});

function fakeFirecrawlFetch(answer: (url: string, init: Parameters<FirecrawlFetch>[1]) => { status?: number; json?: unknown; text?: string }) {
  const calls: Array<{ url: string; method: string; headers: Record<string, string>; body: unknown; redirect: string }> = [];
  const fetch: FirecrawlFetch = async (url, init) => {
    calls.push({ url, method: init.method, headers: { ...init.headers }, body: init.body === undefined ? undefined : JSON.parse(init.body), redirect: init.redirect });
    const out = answer(url, init);
    const status = out.status ?? 200;
    const text = out.text ?? JSON.stringify(out.json ?? {});
    return { ok: status >= 200 && status < 300, status, json: async () => JSON.parse(text), text: async () => text };
  };
  return { fetch, calls };
}

describe("firecrawl http client", () => {
  it("the http client sends the key only to baseUrl and refuses a next URL on another origin", async () => {
    const { createFirecrawlClient } = await load();
    const base = "https://fc.example/v2";
    const { fetch, calls } = fakeFirecrawlFetch((url) => {
      if (url.endsWith("/scrape")) return { json: { success: true, data: { markdown: "m", metadata: { sourceURL: "https://s.example/", statusCode: 200, extra: "x" } } } };
      if (url.endsWith("/crawl")) return { json: { success: true, id: "job-1", url: `${base}/crawl/job-1` } };
      if (url.endsWith("/map")) return { json: { success: true, links: [{ url: "https://s.example/a", title: "A" }] } };
      return { json: { status: "completed", data: [{ markdown: "m" }], next: `${base}/crawl/job-1?skip=1` } };
    });
    const client = createFirecrawlClient({ apiKey: KEY, baseUrl: `${base}/`, fetch });
    expect(await client.scrape("https://s.example/", { onlyMainContent: true })).toEqual({ markdown: "m", metadata: { sourceURL: "https://s.example/", statusCode: 200 } });
    expect(await client.startCrawl("https://s.example/", { limit: 4, maxDiscoveryDepth: 2, onlyMainContent: false })).toEqual({ id: "job-1" });
    expect((await client.map("https://s.example/", { limit: 7 })).links).toEqual([{ url: "https://s.example/a", title: "A" }]);
    const status = await client.crawlStatus("job-1", {});
    expect(status).toMatchObject({ status: "completed", next: `${base}/crawl/job-1?skip=1` });
    await client.crawlStatus(status.next!, {});
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `POST ${base}/scrape`, `POST ${base}/crawl`, `POST ${base}/map`, `GET ${base}/crawl/job-1`, `GET ${base}/crawl/job-1?skip=1`
    ]);
    expect(calls[0]!.body).toEqual({ url: "https://s.example/", formats: ["markdown"], onlyMainContent: true });
    expect(calls[1]!.body).toEqual({ url: "https://s.example/", limit: 4, maxDiscoveryDepth: 2, scrapeOptions: { formats: ["markdown"], onlyMainContent: false } });
    expect(calls[2]!.body).toEqual({ url: "https://s.example/", limit: 7 });
    for (const call of calls) {
      expect(call.headers.Authorization).toBe(`Bearer ${KEY}`);
      expect(call.redirect).toBe("error");
      expect(call.url.startsWith(`${base}/`)).toBe(true);
    }
    expect(calls[0]!.headers["Content-Type"]).toBe("application/json");

    for (const next of ["https://attacker.example/v2/crawl/job-1", `${base}/scrape`, "https://fc.example/other/crawl/job-1", "http://fc.example/v2/crawl/job-1", "https://fc.example/v2/crawlx/1"]) {
      const probe = fakeFirecrawlFetch(() => ({ json: { status: "completed", data: [] } }));
      const guarded = createFirecrawlClient({ apiKey: KEY, baseUrl: base, fetch: probe.fetch });
      await expect(guarded.crawlStatus(next, {}), next).rejects.toMatchObject({ code: "invalid_response", loader: "firecrawl" });
      expect(probe.calls, next).toHaveLength(0);
    }
    const hostile = fakeFirecrawlFetch(() => ({ json: { status: "completed", data: [], next: "https://attacker.example/v2/crawl/job-1" } }));
    const viaLoader = createFirecrawlClient({ apiKey: KEY, baseUrl: base, fetch: hostile.fetch });
    const first = await viaLoader.crawlStatus("job-1", {});
    await expect(viaLoader.crawlStatus(first.next!, {})).rejects.toMatchObject({ code: "invalid_response" });
    expect(hostile.calls.every((c) => c.url.startsWith(base))).toBe(true);
  });

  it("a non-2xx answer over the byte cap is provider_failed with its status", async () => {
    const { createFirecrawlClient } = await load();
    const { fetch } = fakeFirecrawlFetch(() => ({ status: 500, text: "x".repeat(100) }));
    const client = createFirecrawlClient({ apiKey: KEY, baseUrl: "https://fc.example/v2", fetch, maxResponseBytes: 10 });
    await expect(client.scrape("https://s.example/", { onlyMainContent: true })).rejects.toMatchObject({ code: "provider_failed", status: 500, loader: "firecrawl" });
  });

  it("error messages never contain the key, a URL or response text", async () => {
    const { createFirecrawlClient, loadSitemapUrls, loadFirecrawl, WebSiteLoaderError } = await load();
    const secret = "provider-said-secret-text";
    const cases: Array<{ status?: number; text?: string; json?: unknown }> = [
      { status: 402, json: { success: false, error: secret } },
      { status: 200, json: { success: false, error: secret } },
      { status: 200, text: `<html>${secret}</html>` },
      { status: 500, text: secret }
    ];
    for (const answer of cases) {
      const { fetch } = fakeFirecrawlFetch(() => answer);
      const client = createFirecrawlClient({ apiKey: KEY, baseUrl: "https://fc.example/v2", fetch });
      const error = await client.scrape("https://private.example/page?token=url-secret", { onlyMainContent: true }).catch((e: unknown) => e) as InstanceType<typeof WebSiteLoaderError>;
      expect(error).toBeInstanceOf(WebSiteLoaderError);
      expect(["provider_failed", "invalid_response"]).toContain(error.code);
      for (const leak of [secret, KEY, "private.example", "url-secret", "fc.example"]) expect(error.message).not.toContain(leak);
    }
    const failing = fakeFirecrawlFetch(() => ({ status: 402, json: { error: secret } }));
    const viaLoader = await loadFirecrawl("https://private.example/", { apiKey: KEY, fetch: failing.fetch }).catch((e: unknown) => e) as InstanceType<typeof WebSiteLoaderError>;
    expect(viaLoader).toMatchObject({ code: "provider_failed", status: 402, loader: "firecrawl" });
    expect(viaLoader.message).not.toContain(KEY);
    const throwing = createFirecrawlClient({ apiKey: KEY, fetch: async () => { throw new Error(`boom ${KEY} ${secret}`); } });
    const thrown = await throwing.map("https://private.example/", {}).catch((e: unknown) => e) as InstanceType<typeof WebSiteLoaderError>;
    expect(thrown).toMatchObject({ code: "fetch_failed" });
    expect(thrown.message).not.toContain(KEY);
    expect(thrown.message).not.toContain(secret);
    const sitemapFail = await loadSitemapUrls("https://private.example/s.xml?token=url-secret", { fetch: async () => { throw new Error(secret); } }).catch((e: unknown) => e) as InstanceType<typeof WebSiteLoaderError>;
    expect(sitemapFail).toMatchObject({ code: "fetch_failed" });
    expect(sitemapFail.message).not.toContain("private.example");
    expect(sitemapFail.message).not.toContain(secret);
  });
});

describe("options", () => {
  it("a non-boolean sameOrigin, respectRobots, continueOnFailure or onlyMainContent throws invalid_option", async () => {
    const { loadSitemapUrls, loadSitemap, loadFirecrawl } = await load();
    const { fetch } = site({ [`${ORIGIN}/s.xml`]: urlset(`${ORIGIN}/a`) });
    for (const value of ["false", 0, null, 1]) {
      await expect(loadSitemapUrls(`${ORIGIN}/s.xml`, { fetch, sameOrigin: value as unknown as boolean })).rejects.toMatchObject({ code: "invalid_option", loader: "sitemap" });
      await expect(loadSitemap(`${ORIGIN}/s.xml`, { fetch, respectRobots: value as unknown as boolean })).rejects.toMatchObject({ code: "invalid_option" });
      await expect(loadSitemap(`${ORIGIN}/s.xml`, { fetch, continueOnFailure: value as unknown as boolean })).rejects.toMatchObject({ code: "invalid_option" });
      await expect(loadFirecrawl(`${ORIGIN}/`, { client: fakeClient(), onlyMainContent: value as unknown as boolean })).rejects.toMatchObject({ code: "invalid_option", loader: "firecrawl" });
    }
    for (const bad of [{ maxUrls: 0 }, { maxUrls: 10001 }, { maxSitemaps: 101 }, { maxSitemapBytes: 52428801 }, { delayMs: -1 }, { delayMs: 60001 }, { maxUrls: 1.5 }, { timeoutMs: 0 }]) {
      await expect(loadSitemapUrls(`${ORIGIN}/s.xml`, { fetch, ...bad }), JSON.stringify(bad)).rejects.toMatchObject({ code: "invalid_option" });
    }
    for (const bad of [{ maxPages: 0 }, { maxPages: 1001 }, { maxDepth: 11 }, { maxDepth: -1 }, { pollIntervalMs: 60001 }, { maxPolls: 0 }, { maxWaitMs: 3600001 }, { mode: "everything" }]) {
      await expect(loadFirecrawl(`${ORIGIN}/`, { client: fakeClient(), ...bad } as never), JSON.stringify(bad)).rejects.toMatchObject({ code: "invalid_option" });
    }
    await expect(loadFirecrawl(`${ORIGIN}/`, {} as never)).rejects.toMatchObject({ code: "invalid_option" });
    await expect(loadFirecrawl(`${ORIGIN}/`, { apiKey: KEY, client: fakeClient() })).rejects.toMatchObject({ code: "invalid_option" });
    await expect(loadFirecrawl(`${ORIGIN}/`, { apiKey: "bad key" })).rejects.toMatchObject({ code: "invalid_option" });
    await expect(loadFirecrawl("ftp://site.example/", { client: fakeClient() })).rejects.toMatchObject({ code: "unsupported_url" });
  });

  it("ignores options inherited from an Object.create base", async () => {
    const { loadSitemapUrls, loadFirecrawl } = await load();
    const { fetch } = site({ [`${ORIGIN}/s.xml`]: urlset(`${ORIGIN}/a`, `${ORIGIN}/b`, "https://other.example/c") });
    const inherited = Object.create({ maxUrls: 1, sameOrigin: false, filterUrls: ["https://nothing.example/"], sitemapUrl: "x" }) as object;
    const options = Object.assign(inherited, { fetch });
    expect((await loadSitemapUrls(`${ORIGIN}/s.xml`, options)).map((e) => e.loc)).toEqual([`${ORIGIN}/a`, `${ORIGIN}/b`]);
    const client = fakeClient();
    const base = Object.assign(Object.create({ mode: "map", maxPages: 1, client: fakeClient(), apiKey: KEY }) as object, { client });
    await loadFirecrawl(`${ORIGIN}/`, base as never);
    expect(client.calls).toEqual([`scrape ${ORIGIN}/`]);
    await expect(loadFirecrawl(`${ORIGIN}/`, Object.create({ client: fakeClient() }) as never)).rejects.toMatchObject({ code: "invalid_option" });
  });
});
