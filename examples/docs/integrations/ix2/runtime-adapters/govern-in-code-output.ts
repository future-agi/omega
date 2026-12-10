// Run govern-in-code.ts against a stand-in runtime and a store in a temporary directory.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startStandInRuntime } from "./stand-in-runtime.ts";
import { main as example } from "./govern-in-code.ts";

export async function main() {
  const dir = await mkdtemp(join(tmpdir(), "omega-adapter-store-"));
  const runtime = await startStandInRuntime({ finish: "succeeded" });
  try {
    await example(runtime.url, join(dir, "runtime-adapters.json"));
    console.log(`runtime received: ${runtime.invocations().length} job`);
    return runtime;
  } finally {
    await runtime.close();
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
