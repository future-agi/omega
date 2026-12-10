// MemoryCrawlOptions: `allowHosts`, `include` and `exclude` decide which URLs the crawl may fetch.
// With none of them, only the seeds' hosts are in scope.
import { crawlSite } from "@omega/memory";
import { siteFetch } from "./site.ts";

const seeds = ["https://docs.acme.test/"];
const base = { seeds, fetch: siteFetch(), delayMs: 0 };
const short = (url: string) => url.replace("https://", "");

export async function main() {
  const byDefault = await crawlSite(base); // (1)
  const withBlog = await crawlSite({ ...base, allowHosts: ["docs.acme.test", "blog.acme.test"] });
  const billingOnly = await crawlSite({
    ...base,
    include: [/^https:\/\/docs\.acme\.test\/(billing.*)?$/], // (2)
    exclude: [/refunds/] // (3)
  });
  const seedOutside = await crawlSite({ ...base, include: [/billing/] }); // (4)
  return {
    byDefault: byDefault.log.kept.map(short),
    withBlog: withBlog.log.kept.map(short),
    billingOnly: billingOnly.log.kept.map(short),
    seedOutside: seedOutside.log.skipped.map((skip) => `${short(skip.url)}: ${skip.reason}`)
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
