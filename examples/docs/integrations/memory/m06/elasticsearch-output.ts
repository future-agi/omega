// The command behind the Elasticsearch page's output block. CI has no Elasticsearch server, so this
// runs elasticsearch.ts against the stand-in server (search-stand-in.ts) on a loopback port, through
// the store's real fetch client, and prints what the example prints. The live test in
// elasticsearch.test.ts runs the same example against a real server and checks these same lines.
// From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { main as example } from "./elasticsearch.ts";
import { startSearchStandIn } from "./search-stand-in.ts";

export async function main() {
  const server = await startSearchStandIn();
  try {
    return await example({ elastic: { url: server.url } });
  } finally {
    await server.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
