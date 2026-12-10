// The command behind the Milvus page's output block. CI has no Milvus server, so this runs
// milvus.ts against the in-process stand-in (milvus-server.ts) through the store's real fetch client, and
// prints what the example prints. The live test in milvus.test.ts runs the same example against a
// real server and checks that it prints these same lines. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { main as example } from "./milvus.ts";
import { createMilvusStandIn } from "./milvus-server.ts";
import { withServed } from "./wire.ts";

export async function main() {
  const server = createMilvusStandIn();
  const { result } = await withServed("http://127.0.0.1:19530", (m, p, b) => server.handle(m, p, b), () => example());
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
