// Lifecycle records: review decisions kept in a registry, and the dispatch guard that reads the
// latest one. Which decision is latest depends on reviewedAt first, then createdAt.
import {
  InMemoryOmegaRuntimeAdapterRegistry,
  assertRuntimeAdapterDispatchAllowed,
  isRuntimeAdapterDispatchRefusedError,
  type OmegaRuntimeAdapterLifecycleRecord
} from "@omega/core";

const ADAPTER = "incident-summarizer";

function check(record: OmegaRuntimeAdapterLifecycleRecord | undefined): string {
  const input = record === undefined
    ? { adapterId: ADAPTER } // (1)
    : { adapterId: ADAPTER, lifecycle: { ...record.lifecycle, id: record.id } }; // (2)
  try {
    assertRuntimeAdapterDispatchAllowed(input);
    return "allowed";
  } catch (error) {
    if (!isRuntimeAdapterDispatchRefusedError(error)) throw error;
    return `refused ${error.code}, record ${error.lifecycleRecordId}\n  ${error.message}`;
  }
}

export async function main() {
  const registry = new InMemoryOmegaRuntimeAdapterRegistry();
  const latest = () => registry.latestLifecycle(ADAPTER);
  console.log(`no record:      ${check(await latest())}`);

  const promoted = await registry.saveLifecycle({
    lifecycle: {
      adapterId: ADAPTER,
      status: "promoted",
      reviewedAt: "2026-09-20T09:00:00.000Z", // (3)
      reviewerId: "ops-lead",
      evidenceRefs: ["eval:smoke", "eval:smoke", "eval:latency"],
      expiresAt: "2026-09-21T00:00:00.000Z", // (4)
      metadata: { ticket: "OPS-12", approvalToken: "tok-8f2" } // (5)
    },
    source: "change-board", // (6)
    tags: ["q3-review"],
    createdAt: "2026-09-20T09:05:00.000Z"
  });
  console.log(`promoted:       ${check(await latest())}`);
  console.log(`  summary:  ${promoted.lifecycle.summary}`);
  console.log(`  evidence: ${promoted.lifecycle.evidenceRefs.join(", ")}`);
  console.log(`  tags:     ${promoted.tags.join(", ")}`);
  console.log(`  metadata: ${JSON.stringify(promoted.lifecycle.metadata)}`);

  await registry.saveLifecycle({
    lifecycle: { adapterId: ADAPTER, status: "rejected", reviewedAt: "2026-09-19T15:00:00.000Z" },
    createdAt: "2026-09-25T08:00:00.000Z" // (7)
  });
  console.log(`late rejection: ${check(await latest())}`);

  await registry.saveLifecycle({
    id: "ops-14-retire", // (8)
    lifecycle: {
      adapterId: ADAPTER,
      status: "retired",
      reviewedAt: "2026-09-25T09:00:00.000Z",
      reason: "Replaced by incident-summarizer-v2."
    }
  });
  console.log(`retired:        ${check(await latest())}`);
  const board = await registry.listLifecycle({ source: "change-board" });
  console.log(`from change-board: ${board.map((record) => record.status).join(", ")}`);
  return registry;
}

if (process.argv[1] === import.meta.filename) await main();
