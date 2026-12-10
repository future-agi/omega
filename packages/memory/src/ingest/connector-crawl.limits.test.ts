import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { crawlSite, httpCrawlFetch, type MemoryCrawlFetch } from "./connector-crawl.js";

/** Crawl limits: pages, depth, scope, robots, redirects/loops, failing transports, and a body that never ends. */
const html = (links: string[], text = "content"): string => `<html><body><p>${text}</p>${links.map((l) => `<a href="${l}">l</a>`).join("")}</body></html>`;
const noSleep = async (): Promise<void> => undefined;

function siteFetch(pages: Record<string, string | number>, log: string[] = []): MemoryCrawlFetch {
  return async (url) => {
    log.push(url);
    const path = new URL(url).pathname;
    const page = pages[path];
    if (page === undefined) return { url, status: 404, body: "" };
    if (typeof page === "number") return { url, status: page, body: "" };
    return { url, status: 200, contentType: "text/html", body: page };
  };
}

describe("crawlSite limits", () => {
  it("never fetches more than maxPages, however many links exist", async () => {
    const pages: Record<string, string> = { "/": html(Array.from({ length: 40 }, (_, i) => `/p${i}`)) };
    for (let i = 0; i < 40; i += 1) pages[`/p${i}`] = html([], `page ${i}`);
    const log: string[] = [];
    const out = await crawlSite({ seeds: ["https://a.test/"], fetch: siteFetch(pages, log), maxPages: 5, respectRobots: false, sleep: noSleep });
    expect(out.pages.length).toBeLessThanOrEqual(5);
    expect(log.filter((u) => !u.endsWith("robots.txt")).length).toBeLessThanOrEqual(5);
  });

  it("maxDepth 0 crawls only the seeds; maxDepth 1 reaches one link away and no further", async () => {
    const pages = { "/": html(["/a"]), "/a": html(["/b"]), "/b": html([], "deep") };
    const depth0 = await crawlSite({ seeds: ["https://a.test/"], fetch: siteFetch(pages), maxDepth: 0, respectRobots: false, sleep: noSleep });
    expect(depth0.pages.map((p) => new URL(p.url).pathname)).toEqual(["/"]);
    const depth1 = await crawlSite({ seeds: ["https://a.test/"], fetch: siteFetch(pages), maxDepth: 1, respectRobots: false, sleep: noSleep });
    expect(depth1.pages.map((p) => new URL(p.url).pathname).sort()).toEqual(["/", "/a"]);
  });

  it("a link cycle terminates and fetches each page once", async () => {
    const pages = { "/": html(["/a"]), "/a": html(["/", "/a", "/b"]), "/b": html(["/", "/a"]) };
    const log: string[] = [];
    const out = await crawlSite({ seeds: ["https://a.test/"], fetch: siteFetch(pages, log), maxDepth: 50, respectRobots: false, sleep: noSleep });
    const fetched = log.filter((u) => !u.endsWith("robots.txt"));
    expect(new Set(fetched).size).toBe(fetched.length);
    expect(out.pages).toHaveLength(3);
  });

  it("stays on the seed host: an off-site link is never fetched", async () => {
    const pages = { "/": html(["https://evil.test/x", "/a"]), "/a": html([]) };
    const log: string[] = [];
    await crawlSite({ seeds: ["https://a.test/"], fetch: siteFetch(pages, log), respectRobots: false, sleep: noSleep });
    expect(log.some((u) => u.includes("evil.test"))).toBe(false);
  });

  it("honours robots.txt Disallow and the opt-out fetches the page", async () => {
    const pages: Record<string, string> = { "/": html(["/private/x", "/open"]), "/private/x": html([], "SECRET"), "/open": html([], "open") };
    const fetch: MemoryCrawlFetch = async (url) => {
      if (url.endsWith("/robots.txt")) return { url, status: 200, contentType: "text/plain", body: "User-agent: *\nDisallow: /private/\n" };
      return siteFetch(pages)(url);
    };
    const polite = await crawlSite({ seeds: ["https://a.test/"], fetch, sleep: noSleep });
    expect(polite.pages.map((p) => new URL(p.url).pathname)).not.toContain("/private/x");
    const rude = await crawlSite({ seeds: ["https://a.test/"], fetch, respectRobots: false, sleep: noSleep });
    expect(rude.pages.map((p) => new URL(p.url).pathname)).toContain("/private/x");
  });

  it("keeps going when one page fails: a 500, a 404 and a thrown fetch drop only themselves", async () => {
    const pages = { "/": html(["/ok", "/boom", "/gone", "/err"]), "/ok": html([], "fine"), "/boom": 500 };
    const fetch: MemoryCrawlFetch = async (url) => {
      if (url.endsWith("/err")) throw new Error("socket hang up");
      return siteFetch(pages)(url);
    };
    const out = await crawlSite({ seeds: ["https://a.test/"], fetch, respectRobots: false, sleep: noSleep });
    expect(out.pages.map((p) => new URL(p.url).pathname).sort()).toEqual(["/", "/ok"]);
  });

  it("an invalid seed is dropped; no valid seed at all is refused", async () => {
    await expect(crawlSite({ seeds: ["not a url", ""], fetch: siteFetch({}), respectRobots: false, sleep: noSleep })).rejects.toThrow(/absolute http\(s\) seed/);
    const out = await crawlSite({ seeds: ["not a url", "https://a.test/"], fetch: siteFetch({ "/": html([]) }), respectRobots: false, sleep: noSleep });
    expect(out.pages).toHaveLength(1);
  });

  it("waits delayMs between requests", async () => {
    const waits: number[] = [];
    await crawlSite({ seeds: ["https://a.test/"], fetch: siteFetch({ "/": html(["/a", "/b"]), "/a": html([]), "/b": html([]) }), respectRobots: false, delayMs: 123, sleep: async (ms) => { waits.push(ms); } });
    expect(waits.length).toBeGreaterThanOrEqual(2);
    expect(waits.every((w) => w >= 123)).toBe(true);
  });
});

describe("httpCrawlFetch against a body that never ends", () => {
  let server: Server;
  let base = "";
  let written = 0;
  beforeAll(async () => {
    server = createServer((request, response) => {
      response.writeHead(200, { "content-type": "text/html" });
      const chunk = "a".repeat(64 * 1024);
      written = 0;
      const timer = setInterval(() => {
        if (response.destroyed || written > 200 * 1024 * 1024) { clearInterval(timer); response.end(); return; }
        written += chunk.length;
        response.write(chunk);
      }, 1);
      response.on("close", () => clearInterval(timer));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("stops reading near maxBytes instead of downloading the whole body", async () => {
    const response = await httpCrawlFetch({ maxBytes: 100_000, timeoutMs: 20_000 })(`${base}/endless`);
    expect(response.body).toHaveLength(100_000);
    await new Promise((r) => setTimeout(r, 100));
    expect(written).toBeLessThan(20 * 1024 * 1024);
  }, 30_000);

  it("the timeout aborts a stalled response with an error rather than hanging", async () => {
    const stalled = createServer((_req, res) => { res.writeHead(200, { "content-type": "text/html" }); res.write("<html>"); });
    await new Promise<void>((resolve) => stalled.listen(0, "127.0.0.1", resolve));
    const port = (stalled.address() as AddressInfo).port;
    await expect(httpCrawlFetch({ timeoutMs: 300 })(`http://127.0.0.1:${port}/`)).rejects.toThrow();
    stalled.closeAllConnections();
    await new Promise<void>((resolve) => stalled.close(() => resolve()));
  }, 10_000);
});
