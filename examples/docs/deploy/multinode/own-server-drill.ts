// The page's check for a server that embeds the lease plane: two nodes in one process share one
// SQLite lease file. A refusal names the owner; after the owner stalls past its TTL, the other node
// takes the tenant and the store refuses the stalled node's late write. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts \
//     examples/docs/deploy/multinode/own-server-drill.ts
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agent, TenantLeaseError } from "@omega/core";
import { openNode, serveTurn } from "./own-server.ts";

const refusal = (error: unknown) =>
  error instanceof TenantLeaseError ? `${error.code}, owner ${error.currentOwnerId}` : String(error);

export async function main() {
  const dir = mkdtempSync(join(tmpdir(), "omega-own-server-"));
  const database = join(dir, "leases.sqlite");
  const desk = agent({ name: "Desk", instructions: "Answer billing questions.", model: "echo" });
  const a = openNode(database, "node-a", 200);
  const b = openNode(database, "node-b", 200);
  const lines: string[] = [];
  const say = (line: string) => (lines.push(line), console.log(line));
  try {
    const first = await serveTurn(a.admission, desk, "acme", "Where is my invoice?");
    say(`node-a answered acme: token ${first.token}, ${JSON.stringify(first.payload)}`);
    await serveTurn(b.admission, desk, "acme", "Where is my invoice?").catch((error: unknown) => {
      say(`node-b refused acme: ${refusal(error)}`);
    });

    a.manager.stopHeartbeat(); // node-a stalls: its lease is no longer renewed
    const stalled = a.admission.admit("acme");
    await new Promise((resolve) => setTimeout(resolve, 300));
    const taken = await serveTurn(b.admission, desk, "acme", "Is it paid?");
    say(`node-a stalls; node-b answered acme once the lease ran out: token ${taken.token}`);
    try {
      stalled.write({ message: "Where is my invoice?", answer: "late" });
    } catch (error) {
      say(`node-a's late write: ${refusal(error)}`);
    }
    const journal = b.manager.read("acme").map((entry) => `${entry.ownerId}#${entry.token}`);
    say(`acme journal: ${journal.join(" ")}`);
    return { lines };
  } finally {
    a.close();
    b.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
