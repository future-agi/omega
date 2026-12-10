// Run serve-a-graph.ts with its run store in a temporary directory.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as example } from "./serve-a-graph.ts";

export async function main() {
  const dir = await mkdtemp(join(tmpdir(), "omega-graph-provider-"));
  try {
    return await example(join(dir, "workflow-runs.json"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
