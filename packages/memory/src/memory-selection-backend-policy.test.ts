import { describe, expect, it } from "vitest";

import { admittedMemoryRecords, InMemoryMemoryStore, searchAdmittedMemory, searchMemoryRecords } from "./stores/memory.js";
import type { MemorySelectionRequest, MemorySelector } from "./memory-selection.js";
import type { MemoryQuery } from "./types.js";

const QUERY = { scopes: ["workspace" as const], workspaceId: "w", text: "ledger", now: "2026-11-06T00:00:00.000Z", limit: 3 };

async function fixture() {
  const source = new InMemoryMemoryStore({ selector: null });
  for (let index = 0; index < 8; index += 1) {
    await source.put({ scope: "workspace", workspaceId: "w", content: `ledger note ${index}`, tags: [], importance: 0.5 });
  }
  const records = await source.list("workspace");
  return { source, records };
}

const policies: { readonly name: string; readonly retrieval?: MemoryQuery["retrieval"] }[] = [
  { name: "absent" },
  { name: "explicit false", retrieval: { answerTimeSelection: false } },
  { name: "pool alone", retrieval: { selectionPool: 100 } }
];

describe("shared backend helper requires explicit selection opt-in until live adoption", () => {
  it.each(policies)("does not call even a deleting selector for $name", async ({ retrieval }) => {
    const { source, records } = await fixture();
    const query: MemoryQuery = { ...QUERY, ...(retrieval === undefined ? {} : { retrieval }) };
    const before = JSON.stringify(query);
    const expected = searchMemoryRecords(records, query);
    const seen: MemorySelectionRequest[] = [];
    const deleted: boolean[] = [];
    const selector: MemorySelector = { async select(request) {
      seen.push(request);
      const victim = request.candidates[4];
      if (victim?.ref !== undefined) deleted.push(await source.delete(victim.ref));
      return { text: "[m5] [m6] [m7]" };
    } };
    const result = await searchAdmittedMemory(records, admittedMemoryRecords(records, query), query, { selector });
    expect(expected).toHaveLength(3);
    expect(result).toEqual(expected);
    expect(seen).toHaveLength(0);
    expect(deleted).toEqual([]);
    expect(await source.list("workspace")).toHaveLength(8);
    expect(result.every((row) => row.selection === undefined)).toBe(true);
    expect(JSON.stringify(query)).toBe(before);
  });

  it("explicit true selects from the deeper pool; explicit false remains a no-call control", async () => {
    const { records } = await fixture();
    const seen: MemorySelectionRequest[] = [];
    const selector: MemorySelector = { async select(request) { seen.push(request); return { text: "[m5] [m6] [m7]" }; } };
    const query = { ...QUERY, retrieval: { answerTimeSelection: true, selectionPool: 8 } };
    const before = JSON.stringify(query);
    const ranked = searchMemoryRecords(records, { ...QUERY, limit: 8 });
    const result = await searchAdmittedMemory(records, admittedMemoryRecords(records, query), query, { selector });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.candidates).toHaveLength(8);
    expect(result.map((row) => row.record.id)).toEqual([ranked[4]!.record.id, ranked[5]!.record.id, ranked[0]!.record.id]);
    expect(result.every((row) => row.selection?.pool === 8)).toBe(true);
    expect(JSON.stringify(query)).toBe(before);
    const offQuery = { ...QUERY, retrieval: { answerTimeSelection: false } };
    const off = await searchAdmittedMemory(records, admittedMemoryRecords(records, offQuery), offQuery, { selector });
    expect(off).toEqual(searchMemoryRecords(records, offQuery));
    expect(seen).toHaveLength(1);
  });

  it("explicit true without a resolved selector remains unselected", async () => {
    const { records } = await fixture();
    const query = { ...QUERY, retrieval: { answerTimeSelection: true } };
    const result = await searchAdmittedMemory(records, admittedMemoryRecords(records, query), query, {});
    expect(result).toHaveLength(3);
    expect(result).toEqual(searchMemoryRecords(records, query));
    expect(result.every((row) => row.selection === undefined)).toBe(true);
  });
});
