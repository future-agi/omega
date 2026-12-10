// Crawl a site into memory. crawlSite alone is a dry run you can inspect; crawlPuller runs the same
// crawl and ingestMemoryFeed writes each page, with the site's repeated template removed.
import {
  crawlPuller,
  crawlSite,
  httpCrawlFetch,
  InMemoryMemoryStore,
  ingestMemoryFeed
} from "@omega/memory";

export async function main(seed: string) {
  const options = { seeds: [seed], fetch: httpCrawlFetch(), delayMs: 0 }; // (1)
  const preview = await crawlSite(options); // (2)
  const path = (url: string) => (url.startsWith(seed) ? `/${url.slice(seed.length)}` : url);
  console.log(`kept: ${preview.log.kept.map(path).join(", ")}`);
  for (const skip of preview.log.skipped) console.log(`skipped ${path(skip.url)}: ${skip.reason}`);

  const store = new InMemoryMemoryStore();
  const puller = crawlPuller(options);
  const receipt = await ingestMemoryFeed(
    puller,
    { feedId: "acme-site", binding: { scope: "org", orgId: "acme" }, actor: "crawler" }, // (3)
    { store }
  );
  const template = puller.log()?.boilerplate?.evidence.map((block) => block.sample) ?? [];
  console.log(`wrote ${receipt.recordCount} records; removed as template: ${template.join("; ")}`);
  return { preview, receipt };
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2] ?? "http://localhost/");
