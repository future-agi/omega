// Orchestration "Shared state", the shared memory plane: members of one society write to a shared
// scope with a version on every record, a stale compare-and-set is refused instead of overwriting,
// and a file-backed plane gives a second process the same memory.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FileSharedMemoryPlanePersistence, createAgentSociety, createSharedMemoryPlane
} from "@omega/core";

export async function main() {
  const society = createAgentSociety({
    id: "ops-team",
    purpose: "Keep the staging environment healthy",
    members: [
      { endpoint: { id: "alice", kind: "agent" }, role: "oncall" },
      { endpoint: { id: "bob", kind: "agent" }, role: "reviewer" }
    ]
  });
  const persistence = new FileSharedMemoryPlanePersistence( // (1)
    mkdtempSync(join(tmpdir(), "omega-plane-"))
  );
  const open = () => createSharedMemoryPlane({
    society,
    policy: {
      societyId: "ops-team",
      tenantId: "acme", // (2)
      scopes: { shared: { read: true, write: true }, society: { read: true, write: true } }
    },
    persistence
  });

  const plane = open();
  const alice = plane.planeFor("alice"); // (3)
  const bob = plane.planeFor("bob");
  const note = await alice.remember({
    content: "staging DB is read-only on Fridays", tags: ["staging"]
  });
  const [hit] = await bob.recall("staging read-only");

  const context = { agentId: "bob", societyId: "ops-team", tenantId: "acme" };
  const first = await plane.casReplace(note.id, note.provenance.version, { // (4)
    content: "staging DB is read-only on Fridays after 14:00"
  }, context);
  const stale = await plane.casReplace(note.id, note.provenance.version, {
    content: "staging DB is always writable"
  }, { ...context, agentId: "alice" });

  const [later] = await open().planeFor("alice").recall("staging"); // (5)

  console.log(`bob recalls: ${hit?.content} (v${note.provenance.version} by alice)`);
  console.log(`bob's update: ${"conflict" in first ? "conflict" : `v${first.provenance.version}`}`);
  const refused = "conflict" in stale ? `refused, now v${stale.actualVersion}` : "applied";
  console.log(`alice's stale update: ${refused}`);
  console.log(`a new plane on the same files recalls: ${later?.content}`);
  return { note, first, stale, later };
}

if (process.argv[1] === import.meta.filename) await main();
