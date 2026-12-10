// Options example: OmegaDurableTaskMemoryWriteStepSpec. A memory_write step writes one record
// under a context lease: memory, lease, actorAgentId, record, leasePolicy and metadata.
import {
  InMemoryMemoryStore,
  InMemoryOmegaDurableTaskJournalStore,
  createContextLease,
  createOmegaDurableTaskMemoryWriteStep,
  runOmegaDurableTaskEpoch,
  type JsonObject,
  type OmegaDurableTaskMemoryWriteStepSpec
} from "@omega/core";

const at = "2026-09-25T09:00:00.000Z";

export async function main() {
  const memory = new InMemoryMemoryStore(); // (1)
  const journal = new InMemoryOmegaDurableTaskJournalStore();
  const notes = await memory.createBlock({
    label: "release notes", content: "", scope: "agent", agentIds: ["writer"]
  });
  const spec: OmegaDurableTaskMemoryWriteStepSpec = {
    memory,
    lease: createContextLease({ // (2)
      id: "lease-notes",
      issuer: { id: "lead" },
      holder: { id: "writer", agentId: "writer" },
      refs: [{ kind: "memory", id: notes.id }],
      permissions: ["write_back"],
      createdAt: at
    }),
    actorAgentId: "writer",
    record: { scope: "agent", agentId: "writer", kind: "semantic",
      content: "2.4.0 ships on Friday.", tags: ["release"], importance: 0.8 },
    metadata: { source: "standup" }
  };
  const run = (epochId: string, change: Partial<OmegaDurableTaskMemoryWriteStepSpec> = {}) =>
    runOmegaDurableTaskEpoch({ taskId: "release", epochId, journal, at,
      steps: [createOmegaDurableTaskMemoryWriteStep({ stepId: "remember", ...spec, ...change })] });
  const failedChecks = (receipt: Awaited<ReturnType<typeof run>>) => {
    const review = (receipt.steps[0]?.result as JsonObject)["leaseReview"] as JsonObject;
    const checks = review["checks"] as { id: string; status: string }[];
    return `${receipt.status}: ${checks.filter((c) => c.status === "failed").map((c) => c.id)}`;
  };

  const first = await run("mon");
  const again = await run("mon"); // (3)
  const intern = await run("tue", { actorAgentId: "intern" }); // (4)
  const citeToo = await run("wed", { leasePolicy: { requiredPermissions: ["cite"] } }); // (5)
  const records = await memory.list();
  return {
    first: { status: first.status, journalMetadata: first.steps[0]?.metadata },
    againReplayed: again.steps[0]?.replayed,
    intern: failedChecks(intern),
    citeToo: failedChecks(citeToo),
    records: records.map((record) => ({ content: record.content, stamp: record.metadata }))
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
