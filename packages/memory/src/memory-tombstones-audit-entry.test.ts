import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "./stores/memory.js";

const rec = { scope: "workspace" as const, orgId: "org-a", workspaceId: "w", content: "audited", tags: [], importance: 0.5, metadata: {} };

describe("tombstone's delete log entry carries the audit fields the delete gate requires", () => {
  it("records the actor and the allTenants audit of an administrator's tombstone", async () => {
    const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
    const record = await store.put(rec);
    // The sweep's redaction pass then hashes what the entry holds; the entry as written is what the delete gate requires.
    const kept: unknown[] = [];
    const realRedact = store.redactMemoryOperations.bind(store);
    store.redactMemoryOperations = async (id, options) => { kept.push(JSON.parse(JSON.stringify(await store.listOperations()))); return realRedact(id, options); };
    await store.tombstone(record.id, { reason: "decay-eviction", allTenants: true, actor: { agentId: "omega-memory-maintenance" } });
    const entry = (kept[0] as Array<{ kind: string; memoryId?: string; actorAgentId?: string; metadata?: unknown }>).find((operation) => operation.kind === "record.delete" && operation.memoryId === record.id);
    expect(entry).toMatchObject({ actorAgentId: "omega-memory-maintenance" });
    expect(JSON.stringify(entry?.metadata)).toContain("allTenants");
  });
});
