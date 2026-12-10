// The command behind the OpenSearch page's output block. CI has no OpenSearch server, so this runs
// opensearch.ts against the stand-in server (search-stand-in.ts), which answers `GET /` as
// OpenSearch 2.19.0 does, through the store's real fetch client, and prints what the example
// prints. The live test in opensearch.test.ts runs the same example against a real server and
// checks these same lines. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { main as example } from "./opensearch.ts";
import { startSearchStandIn } from "./search-stand-in.ts";

export async function main() {
  const server = await startSearchStandIn({ distribution: "opensearch", version: "2.19.0" });
  try {
    return await example({ opensearch: { url: server.url } });
  } finally {
    await server.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
