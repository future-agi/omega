// The command behind the crawl output block: serve fixtures/site on loopback and crawl it.
import { main as crawl } from "./crawl.ts";
import { startSite } from "./site-server.ts";

export async function main() {
  const site = await startSite();
  try {
    return await crawl(site.url);
  } finally {
    await site.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
