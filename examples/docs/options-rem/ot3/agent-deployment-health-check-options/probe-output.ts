// The command behind the probe's output block: it starts one reference node, runs probe.ts against
// its /healthz, and stops the node.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/options-rem/ot3/agent-deployment-health-check-options/probe-output.ts
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as probe } from "./probe.ts";
import { startNode } from "./start-node.ts";

export async function main() {
  const dir = mkdtempSync(join(tmpdir(), "omega-health-"));
  const node = await startNode(dir);
  try {
    return await probe(node.url);
  } finally {
    await node.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
