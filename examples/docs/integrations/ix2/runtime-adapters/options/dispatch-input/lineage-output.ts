// Run lineage.ts against a stand-in runtime that reports a child job of its own, then print the
// invocation packet it received.
import { startStandIn } from "../../../stand-in.ts";
import { main as example } from "./lineage.ts";

export async function main() {
  const runtime = await startStandIn(() => ({ body: { status: "succeeded", childInvocationRefs: ["lookup-8"] } }));
  try {
    const invocation = await example(runtime.url);
    const packet = runtime.requests[0]!.body.invocation;
    console.log(`runtime got: ${Object.keys(packet).join(", ")}`);
    return { invocation, runtime };
  } finally {
    await runtime.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
