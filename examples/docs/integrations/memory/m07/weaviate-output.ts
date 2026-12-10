// The command behind the Weaviate page's output block. CI has no Weaviate server, so this runs
// weaviate.ts against the in-process stand-in (weaviate-server.ts) through the store's real fetch client, and
// prints what the example prints. The live test in weaviate.test.ts runs the same example against a
// real server and checks that it prints these same lines. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { main as example } from "./weaviate.ts";
import { createWeaviateStandIn } from "./weaviate-server.ts";
import { withServed } from "./wire.ts";

export async function main() {
  const server = createWeaviateStandIn();
  const { result } = await withServed("http://127.0.0.1:8080", (m, p, b) => server.handle(m, p, b), () => example());
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
