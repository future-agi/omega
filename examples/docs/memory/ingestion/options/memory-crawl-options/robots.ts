// MemoryCrawlOptions: `respectRobots` and `userAgent`. The crawl reads robots.txt once per host and
// follows the group whose name appears in its user agent, or the `*` group.
import { crawlSite, parseRobots, robotsAllows } from "@omega/memory";
import { ROBOTS, siteFetch } from "./site.ts";

const seeds = ["https://docs.acme.test/private/roadmap"];

export async function main(): Promise<unknown> {
  const byDefault = await crawlSite({ seeds, fetch: siteFetch(), delayMs: 0 }); // (1)
  const named = await crawlSite({
    seeds,
    fetch: siteFetch(),
    delayMs: 0,
    userAgent: "acme-indexer"
  });
  const requested: string[] = [];
  const ignored = await crawlSite({
    seeds,
    fetch: siteFetch(requested),
    delayMs: 0,
    respectRobots: false // (2)
  });

  const policy = parseRobots(ROBOTS, "omega-memory-crawler"); // (3)
  const slow = parseRobots("User-agent: *\nCrawl-delay: 2\n", "omega-memory-crawler");
  return {
    byDefault: byDefault.log.skipped.map((skip) => skip.reason),
    named: { kept: named.log.kept.length, agent: named.log.robotsAgent },
    ignored: { kept: ignored.log.kept.length, requested: requested.length },
    policy: {
      matchedAgent: policy.matchedAgent,
      rules: policy.rules,
      allowsRoadmap: robotsAllows(policy, seeds[0]!),
      crawlDelayMs: slow.crawlDelayMs
    }
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
