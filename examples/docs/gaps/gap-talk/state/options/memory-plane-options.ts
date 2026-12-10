// Shared memory plane options: ownerAgentId (who may overwrite), conflictPolicy (a resolver instead
// of a refused CAS), promotionGate (private notes promoted to the society), clock and idGen.
import { createAgentSociety, createSharedMemoryPlane, type ConflictResolver } from "@omega/core";

export async function main() {
  const society = createAgentSociety({
    id: "ops-team", purpose: "Keep staging healthy",
    members: [
      { endpoint: { id: "lead", kind: "agent" }, role: "owner" },
      { endpoint: { id: "bot", kind: "agent" }, role: "worker" }
    ]
  });
  const scopes = {
    private: { read: true, write: true },
    society: { read: true, write: true },
    shared: { read: true, write: true }
  };
  const merge: ConflictResolver = (existing, incoming, next) => ({ // (1)
    ...incoming,
    content: `${incoming.content} (merged over v${existing.version} by ${next.writerAgentId})`
  });
  let tick = 100;
  let seq = 0;
  const plane = createSharedMemoryPlane({
    society,
    policy: { societyId: "ops-team", tenantId: "acme", scopes },
    ownerAgentId: "lead", // (2)
    conflictPolicy: merge,
    promotionGate: (lesson) => ({ // (3)
      endorse: lesson.claim.includes("runbook"), reason: "only runbook notes are promoted"
    }),
    clock: () => tick++, // (4)
    idGen: (prefix) => `${prefix}-${++seq}`
  });
  const lead = { agentId: "lead", societyId: "ops-team", tenantId: "acme" };
  const bot = { ...lead, agentId: "bot" };

  const note = await plane.appendShared({ content: "deploys pause at 17:00" }, bot);
  const merged = await plane.casReplace(note.id, note.provenance.version,
    { content: "deploys pause at 16:00" }, bot);
  const afterCas = (await plane.retrieve("deploys", lead))[0]?.content ?? "";
  const overwrite = await plane.ownerOverwrite(note.id, { content: "no deploys on Friday" }, lead);
  const botOverwrite = await plane.ownerOverwrite(note.id, { content: "x" }, bot)
    .then(() => "applied", (error: Error) => error.message.slice(0, 60));

  const botMemory = plane.planeFor("bot");
  const runbook = await botMemory.rememberPrivate({ content: "runbook: restart the queue first" });
  const hunch = await botMemory.rememberPrivate({ content: "the cache is probably fine" });
  const held = await botMemory.propose(hunch.id);
  const promoted = await botMemory.propose(runbook.id);

  return {
    ids: [note.id, runbook.id],
    clocks: [note.provenance.logicalClock, overwrite.provenance.logicalClock],
    merged: afterCas,
    mergedVersion: "conflict" in merged ? -1 : merged.provenance.version,
    overwrite: overwrite.provenance,
    botOverwrite,
    promoted: promoted.promoted,
    held: held.promoted ? "promoted" : held.reason
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
