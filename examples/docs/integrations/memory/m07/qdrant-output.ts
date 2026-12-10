// The command behind the Qdrant page's output block. CI has no Qdrant server, so this runs
// qdrant.ts against the in-process stand-in (qdrant-server.ts) through the store's real fetch
// client, and prints what the example prints. The live test in qdrant.test.ts runs the same
// example against a real server and checks that it prints these same lines. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { main as example } from "./qdrant.ts";
import { createQdrantStandIn } from "./qdrant-server.ts";
import { withServed } from "./wire.ts";

export async function main() {
  const qdrant = createQdrantStandIn();
  const { result } = await withServed("http://127.0.0.1:6333", (m, p, b) => qdrant.handle(m, p, b), () => example());
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
