// The memory the whole support org shares: PostgreSQL with pgvector, through the MemoryStore
// interface. The handbook is workspace memory every specialist recalls; case notes are the
// customer's own memory, written by one specialist and recalled by the next.
import { PgVectorMemoryStore, type MemoryStore, type PgVectorStoreOptions } from "@omega/core";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgresql://support@127.0.0.1:5432/support";

export const PRODUCTION: PgVectorStoreOptions = {
  psql: { connectionString: DATABASE_URL }, // (1)
  tablePrefix: "support_memory" // (2)
};

export function openOrgMemory(options: PgVectorStoreOptions = PRODUCTION) {
  return PgVectorMemoryStore.open(options); // (3)
}

export const WORKSPACE = "support";

const HANDBOOK = [
  "Refund policy: a duplicate charge is refunded at once.",
  "Refund policy: any other refund needs a manager's approval first.",
  "Shipping policy: a parcel lost in transit is sent again for free."
];

/** Load the support handbook into workspace memory once. */
export async function loadHandbook(memory: MemoryStore) {
  if ((await memory.list("workspace")).length > 0) return;
  for (const rule of HANDBOOK) {
    await memory.put({
      scope: "workspace",
      workspaceId: WORKSPACE, // (4)
      kind: "procedural",
      content: rule,
      tags: ["handbook"],
      importance: 0.9
    });
  }
}
