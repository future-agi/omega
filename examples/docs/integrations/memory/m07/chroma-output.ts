// The command behind the Chroma page's output block. CI has no Chroma server, so this runs
// chroma.ts against the in-process stand-in (chroma-server.ts) through the store's real fetch client, and
// prints what the example prints. The live test in chroma.test.ts runs the same example against a
// real server and checks that it prints these same lines. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { main as example } from "./chroma.ts";
import { createChromaStandIn } from "./chroma-server.ts";
import { withServed } from "./wire.ts";

export async function main() {
  const server = createChromaStandIn();
  const { result } = await withServed("http://127.0.0.1:8000", (m, p, b) => server.handle(m, p, b), () => example());
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
