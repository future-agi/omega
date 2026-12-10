// MemoryCrawlOptions: `maxPages` and `maxDepth` bound the crawl; `delayMs` spaces the requests,
// and `sleep` is the function that waits (replace it in tests).
import { crawlSite } from "@omega/memory";
import { siteFetch } from "./site.ts";

const seeds = ["https://docs.acme.test/"];
const path = (url: string) => new URL(url).pathname;

export async function main() {
  const seedsOnly = await crawlSite({ seeds, fetch: siteFetch(), maxDepth: 0 }); // (1)
  const oneLevel = await crawlSite({ seeds, fetch: siteFetch(), maxDepth: 1 });
  const capped = await crawlSite({ seeds, fetch: siteFetch(), maxPages: 2 }); // (2)

  const waits: number[] = [];
  await crawlSite({
    seeds,
    fetch: siteFetch(),
    maxDepth: 1,
    delayMs: 500, // (3)
    sleep: async (ms) => void waits.push(ms)
  });
  return {
    seedsOnly: seedsOnly.log.kept.map(path),
    oneLevel: oneLevel.log.kept.map(path),
    capped: { kept: capped.log.kept.map(path), warning: capped.log.warnings[0] },
    waits
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
