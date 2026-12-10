/**
 * An explanation must not tell one tenant how much another tenant stores. Counts cover only the records
 * the query's tenant could ever see, unless an operator opts in to whole-store counts.
 */
import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "./stores/memory.js";
import { explainMemoryRecall } from "./memory-explain.js";
import type { MemoryQuery } from "./types.js";

async function twoTenants(): Promise<InMemoryMemoryStore> {
  const store = new InMemoryMemoryStore();
  await store.put({ scope: "workspace", workspaceId: "acme", content: "acme invoice policy", tags: [], importance: 0.5 });
  await store.put({
    scope: "workspace",
    workspaceId: "acme",
    content: "acme expired invoice note",
    tags: [],
    importance: 0.5,
    metadata: { expiresAt: "2000-01-01T00:00:00.000Z" }
  });
  for (let i = 0; i < 5; i += 1) {
    await store.put({ scope: "workspace", workspaceId: "globex", content: `globex invoice ${i}`, tags: [], importance: 0.5 });
  }
  await store.put({
    scope: "workspace",
    workspaceId: "globex",
    content: "globex expired invoice",
    tags: [],
    importance: 0.5,
    metadata: { expiresAt: "2000-01-01T00:00:00.000Z" }
  });
  return store;
}

const QUERY: MemoryQuery = { text: "invoice", scopes: ["workspace"], workspaceId: "acme", retrieval: { mode: "hybrid" } };

describe("explain counts only what the query's tenant may see", () => {
  it("storeRecordCount and withheldByGate leave out other tenants' records", async () => {
    const explanation = await explainMemoryRecall(await twoTenants(), QUERY);
    expect(explanation.storeRecordCount).toBe(2);
    expect(explanation.admittedCount).toBe(1);
    expect(explanation.withheldByGate).toEqual({ expired: 1 });
    expect(explanation.withheldCrossTenantCount).toBeUndefined();
    expect(JSON.stringify(explanation)).not.toContain("globex");
  });

  it("an operator can opt in to whole-store counts", async () => {
    const explanation = await explainMemoryRecall(await twoTenants(), QUERY, { includeCrossTenantCounts: true });
    expect(explanation.storeRecordCount).toBe(8);
    expect(explanation.withheldCrossTenantCount).toBe(6);
    expect(Object.values(explanation.withheldByGate).reduce((sum, count) => sum + count, 0)).toBe(7);
    // Still a count only: no other tenant's record is itemized.
    expect(JSON.stringify(explanation.withheld)).not.toContain("globex");
    expect(explanation.withheld).toHaveLength(1);
  });
});
