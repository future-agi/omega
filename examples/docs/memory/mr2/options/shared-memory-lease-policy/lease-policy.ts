// SharedMemoryLeasePolicy: what evaluateSharedMemoryLease requires of a lease, switch by switch.
import {
  InMemoryMemoryStore,
  createContextLease,
  evaluateSharedMemoryLease,
  type ContextLeasePermission,
  type SharedMemoryLeasePolicy,
  type SharedMemoryLeaseReview
} from "@omega/core";

export async function main() {
  const store = new InMemoryMemoryStore();
  const finding = await store.put({ scope: "org", orgId: "acme", tags: [], importance: 0.7,
    content: "The competitor launched a 49 USD tier." });
  const rules = await store.createBlock({ label: "Pricing rules", scope: "org", readOnly: true,
    content: "Never quote below cost.", agentIds: ["analyst"] });
  const refs = [finding.id, rules.id, "mem_gone"].map((id) => ({ kind: "memory" as const, id }));
  const issuer = { id: "researcher", agentId: "researcher" };
  const lease = createContextLease({ issuer, holder: { id: "analyst", agentId: "analyst" }, refs,
    permissions: ["read", "write_back"], expiresAt: "2026-09-01T00:00:00.000Z" }); // (1)
  const inbox = createContextLease({ issuer, holder: { id: "team-inbox" }, refs: refs.slice(0, 2),
    permissions: ["read"] }); // (2)
  const records = await store.list();
  const blocks = await store.listBlocks();

  const show = (result: SharedMemoryLeaseReview) => {
    const failed = result.checks.filter((check) => check.status === "failed").map((c) => c.id);
    return `${result.status}${failed.length > 0 ? ` (${failed.join(", ")})` : ""}`;
  };
  const now = "2026-09-25T09:00:00.000Z";
  const review = (policy: SharedMemoryLeasePolicy, operation: ContextLeasePermission = "read") =>
    show(evaluateSharedMemoryLease({ lease, records, blocks, operation, policy, now }));
  const lenient = { requireActive: false, requireKnownRefs: false }; // (3)
  const cases: Record<string, string> = {
    "defaults": review({}),
    "requireActive and requireKnownRefs off": review(lenient),
    "requiredPermissions [cite]": review({ ...lenient, requiredPermissions: ["cite"] }),
    "allowedScopes [workspace]": review({ ...lenient, allowedScopes: ["workspace"] }),
    "deniedRecordIds": review({ ...lenient, deniedRecordIds: [finding.id] }),
    "allowedRecordIds []": review({ ...lenient, allowedRecordIds: [] }),
    "deniedBlockIds": review({ ...lenient, deniedBlockIds: [rules.id] }),
    "allowedBlockIds [rules]": review({ ...lenient, allowedBlockIds: [rules.id] }),
    "maxRefs 2": review({ ...lenient, maxRefs: 2 }),
    "write_back to a read-only block": review(lenient, "write_back"), // (4)
    "blockWritesRequireWritable off": review({ ...lenient, blockWritesRequireWritable: false },
      "write_back"),
    "metadata only": review({ ...lenient, metadata: { reviewedBy: "dana" } })
  };
  const holderless = (policy: SharedMemoryLeasePolicy) =>
    show(evaluateSharedMemoryLease({ lease: inbox, records, blocks, policy }));
  cases["holder without an agent"] = holderless({});
  cases["requireHolderAgent and requireBlockAttachment off"] = holderless({ // (5)
    requireHolderAgent: false, requireBlockAttachment: false
  });
  for (const [label, outcome] of Object.entries(cases)) console.log(`${label}: ${outcome}`);
  return cases;
}

if (process.argv[1] === import.meta.filename) await main();
