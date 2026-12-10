import assert from "node:assert/strict";
import { test } from "node:test";
import { crawlSite, httpCrawlFetch } from "@omega/memory";
import { main } from "./crawl.ts";
import { startSite } from "./site-server.ts";

test("the crawl honours robots.txt, scope and content type, and strips the site template", async (t) => {
  t.mock.method(console, "log", () => {});
  const site = await startSite();
  try {
    const { preview, receipt } = await main(site.url);
    assert.equal(preview.log.robotsAgent, "*");
    assert.equal(preview.log.kept.length, 3);
    assert.equal(receipt.documentCount, 3);
    assert.equal(receipt.documents[0]!.documentId, `acme-site::${site.url}`);
    const returns = receipt.documents.find((doc) => doc.key.endsWith("returns.html"));
    assert.equal(returns?.receipt?.droppedCount, 1, "the repeated sales-desk line is dropped");
  } finally {
    await site.close();
  }
});

test("maxDepth 0 fetches the seeds only; respectRobots false skips robots.txt", async () => {
  const site = await startSite();
  try {
    const seedsOnly = await crawlSite({ seeds: [site.url], fetch: httpCrawlFetch(), delayMs: 0, maxDepth: 0 });
    assert.deepEqual(seedsOnly.pages.map((page) => page.url), [site.url]);
    const noRobots = await crawlSite({
      seeds: [`${site.url}internal/roadmap.html`],
      fetch: httpCrawlFetch(),
      delayMs: 0,
      respectRobots: false
    });
    assert.equal(noRobots.pages.length, 1);
    assert.equal(noRobots.log.fetched, 1, "robots.txt was never requested");
  } finally {
    await site.close();
  }
});
