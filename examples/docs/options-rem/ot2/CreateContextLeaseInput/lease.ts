// Options example: CreateContextLeaseInput. createContextLease records who shares which refs with
// whom, for what and until when; a review such as evaluateSharedMemoryLease decides what that
// allows.
import { InMemoryMemoryStore, createContextLease, evaluateSharedMemoryLease } from "@omega/core";
import type { ContextLease, ContextLeasePermission } from "@omega/core";

const at = (time: string) => `2026-09-25T${time}:00.000Z`;

export async function main() {
  const store = new InMemoryMemoryStore();
  const finding = await store.put({ scope: "org", orgId: "acme", tags: [], importance: 0.7,
    content: "The competitor launched a 49 USD tier." });
  const lease = createContextLease({
    id: "lease-pricing", // (1)
    createdAt: at("09:00"),
    issuer: { id: "researcher", agentId: "researcher", kind: "agent" }, // (2)
    holder: { id: "analyst", agentId: "analyst" },
    refs: [
      { kind: "memory", id: finding.id },
      { kind: "artifact", id: "report.pdf", uri: "file:///reports/report.pdf" }
    ],
    permissions: ["read", "cite"], // (3)
    scope: "pricing-review",
    expiresAt: at("18:00"), // (4)
    metadata: { workItemId: "compare-pricing" }
  });
  const revoked = createContextLease({ ...lease, revokedAt: at("09:30") });
  const unchecked = createContextLease({ issuer: { id: "a" }, holder: { id: "b" }, refs: [],
    permissions: [] }); // (5)

  const records = await store.list();
  const review = (use: ContextLease, operation: ContextLeasePermission, now: string) => {
    const result = evaluateSharedMemoryLease({ lease: use, records, operation, now });
    const failed = result.checks.filter((check) => check.status === "failed").map((c) => c.id);
    return failed.length === 0 ? result.status : `${result.status} (${failed.join(", ")})`;
  };
  return {
    stored: {
      issuer: lease.issuer, holder: lease.holder, scope: lease.scope, metadata: lease.metadata
    },
    reviews: {
      "read at 10:00": review(lease, "read", at("10:00")),
      "write_back at 10:00": review(lease, "write_back", at("10:00")),
      "read at 19:00": review(lease, "read", at("19:00")),
      "revoked, read at 10:00": review(revoked, "read", at("10:00"))
    },
    unchecked: { id: unchecked.id.startsWith("lease_"), permissions: unchecked.permissions }
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
