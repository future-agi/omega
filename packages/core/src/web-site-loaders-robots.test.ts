import { afterEach, expect, it, vi } from "vitest";
import { parseRobots, robotsAllows } from "@omega/memory/ingest";
import type { WebPageFetch } from "./document-loaders.js";
import { loadSitemap } from "./web-site-loaders.js";

const SITE = "https://site.example";

/** A site of one sitemap with these paths, and one sentence on each page. */
function site(paths: readonly string[], robots: string): WebPageFetch {
  const pages: Record<string, readonly [type: string, body: string]> = {
    "/sitemap.xml": [
      "application/xml",
      `<urlset>${paths.map((path) => `<url><loc>${SITE}${path}</loc></url>`).join("")}</urlset>`,
    ],
    "/robots.txt": ["text/plain", robots],
  };
  return async (url) => {
    const { pathname } = new URL(url);
    const [type, body] = pages[pathname] ?? [
      "text/html",
      `<html><body><p>This is the page at ${pathname} of the site.</p></body></html>`,
    ];
    return new Response(body, { status: 200, headers: { "content-type": type } });
  };
}

const load = (paths: readonly string[], robots: string) =>
  loadSitemap(`${SITE}/sitemap.xml`, { fetch: site(paths, robots), delayMs: 0, maxUrls: 10_000 });

afterEach(() => {
  vi.restoreAllMocks();
});

it("a sitemap's pages are the ones robotsAllows allows, however many rules there are", async () => {
  const letters = ["a", "b", "/", "*", "$"];
  let state = 7;
  const pick = (below: number) =>
    ((state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0) % 65_521) % below;
  const word = (longest: number, kinds: number) =>
    Array.from({ length: pick(longest + 1) }, () => letters[pick(kinds)]).join("");
  for (let round = 0; round < 40; round += 1) {
    const paths = [...new Set(Array.from({ length: 12 }, () => `/p${word(5, 3)}`))];
    const robots = `User-agent: *\n${Array.from({ length: pick(70) }, () => `${pick(2) === 0 ? "Allow" : "Disallow"}: ${pick(12) === 0 ? "" : `/${pick(2) === 0 ? "p" : "*"}${word(5, 5)}`}`).join("\n")}`;
    const policy = parseRobots(robots, "omega");
    const docs = await load(paths, robots);
    expect(
      docs.map((doc) => doc.metadata.source),
      robots,
    ).toEqual(paths.map((path) => `${SITE}${path}`).filter((url) => robotsAllows(policy, url)));
  }
});

it("other work gets its turn while a sitemap's pages are held against many rules", async () => {
  let clock = 0;
  vi.spyOn(performance, "now").mockImplementation(() => (clock += 15));
  let turns = 0;
  let done = false;
  const other = () => {
    turns += 1;
    if (!done) setImmediate(other);
  };
  setImmediate(other);
  const rules = Array.from({ length: 1_600 }, (_, index) => `Disallow: /*a${index}`).join("\n");
  const docs = await load(["/private"], `User-agent: *\n${rules}\nDisallow: /p`);
  done = true;
  expect(docs).toEqual([]);
  expect(turns).toBeGreaterThan(40);
});
