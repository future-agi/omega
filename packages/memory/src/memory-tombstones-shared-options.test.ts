import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore, type MemoryDeleteOptions } from "./stores/memory.js";

const rec = { scope: "user" as const, ownerId: "ada", content: "synthetic parked note", tags: [], importance: 0.5, metadata: {} };

async function parked(tenancy: "single-org" | "multi-tenant"): Promise<{ store: InMemoryMemoryStore; id: string }> {
  const store = new InMemoryMemoryStore({ tenancy });
  const actor = { userId: "ops" };
  const record = await store.put(tenancy === "multi-tenant" ? { ...rec, orgId: "o1" } : rec, { allTenants: true, actor });
  await store.tombstone(record.id, { reason: "r", allTenants: true, actor });
  return { store, id: record.id };
}
const outcome = async (run: () => Promise<boolean>): Promise<string> => {
  try { return String(await run()); } catch (error) { return `threw ${(error as Error).constructor.name}`; }
};
const identityOptions = (): MemoryDeleteOptions => ({ identity: { orgId: "o1", ownerId: "ada" } });

describe("one options object shared by deletes on two stores", () => {
  for (const [first, second] of [["single-org", "multi-tenant"], ["multi-tenant", "single-org"]] as const) {
    it(`a ${first} store and a ${second} store each decide from their own tenancy`, async () => {
      const alone = async (tenancy: "single-org" | "multi-tenant"): Promise<{ answer: string; listed: number }> => {
        const { store, id } = await parked(tenancy);
        const answer = await outcome(() => store.delete(id, identityOptions()));
        return { answer, listed: (await store.listTombstones({ allTenants: true })).length };
      };
      const expectedFirst = await alone(first);
      const expectedSecond = await alone(second);

      const a = await parked(first);
      const b = await parked(second);
      const shared = identityOptions();
      const [answerA, answerB] = await Promise.all([outcome(() => a.store.delete(a.id, shared)), outcome(() => b.store.delete(b.id, shared))]);
      expect({ answer: answerA, listed: (await a.store.listTombstones({ allTenants: true })).length }).toEqual(expectedFirst);
      expect({ answer: answerB, listed: (await b.store.listTombstones({ allTenants: true })).length }).toEqual(expectedSecond);
    });
  }
});
