// SharedMemoryLeaseReviewInput: check that an agent may use the shared memory a context lease
// hands it, before it reads or writes that memory.
import {
  InMemoryMemoryStore,
  createContextLease,
  evaluateSharedMemoryLease,
  type SharedMemoryLeaseReview,
  type SharedMemoryLeaseReviewInput
} from "@omega/core";

export async function setUp() {
  const store = new InMemoryMemoryStore();
  const finding = await store.put({ scope: "org", orgId: "acme", tags: [], importance: 0.7,
    content: "The competitor launched a 49 USD tier." });
  const scratchpad = await store.createBlock({ label: "Pricing scratchpad", scope: "org",
    content: "Draft comparison.", agentIds: ["analyst"] });
  const lease = createContextLease({ // (1)
    issuer: { id: "researcher", agentId: "researcher" },
    holder: { id: "analyst", agentId: "analyst" },
    refs: [
      { kind: "memory", id: finding.id },
      { kind: "memory", id: scratchpad.id },
      { kind: "artifact", id: "report.pdf" } // (2)
    ],
    permissions: ["read", "cite"],
    expiresAt: "2026-10-01T00:00:00.000Z"
  });
  return { store, lease };
}

export async function main() {
  const { store, lease } = await setUp();
  const now = "2026-09-25T09:00:00.000Z";
  const base: SharedMemoryLeaseReviewInput = {
    lease,
    records: await store.list(), // (3)
    blocks: await store.listBlocks(),
    operation: "read", // (4)
    now // (5)
  };
  const reviews: Record<string, SharedMemoryLeaseReview> = {
    "the holder reads": evaluateSharedMemoryLease(base),
    "after expiry": evaluateSharedMemoryLease({ ...base, now: "2026-10-02T00:00:00.000Z" }),
    "another agent uses it": evaluateSharedMemoryLease({ ...base, actorAgentId: "intern" }), // (6)
    "write_back": evaluateSharedMemoryLease({ ...base, operation: "write_back" }),
    "no records or blocks": evaluateSharedMemoryLease({ lease, operation: "read", now })
  };
  for (const [label, review] of Object.entries(reviews)) {
    const failed = review.checks.filter((check) => check.status === "failed");
    const names = failed.map((check) => check.id).join(", ");
    console.log(`${label}: ${review.status}${names === "" ? "" : ` (${names})`}`);
  }
  return reviews;
}

if (process.argv[1] === import.meta.filename) await main();
