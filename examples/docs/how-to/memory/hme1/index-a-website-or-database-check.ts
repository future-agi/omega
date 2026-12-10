// The command behind the page's "Check that it works" block: serve fixtures/site on loopback, then
// run index-a-website-or-database.ts against it. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { main as indexSources } from "./index-a-website-or-database.ts";
import { startSite } from "./site-server.ts";

export async function main() {
  const site = await startSite();
  try {
    return await indexSources(site.url);
  } finally {
    await site.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
