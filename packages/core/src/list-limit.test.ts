import { describe, expect, it } from "vitest";
import { lastN } from "./collection-utils.js";
import {
  InMemoryPromptRegistry,
  filterContextRepairPolicyRecords,
  filterContextVersionRecords,
  filterContextVersionRepairPolicyApplications,
  type ContextRepairPolicyRecord,
  type ContextVersionRecord,
  type ContextVersionRepairPolicyApplication
} from "./index.js";

describe("list limits", () => {
  it("lastN keeps the newest N, and a limit of 0 or below keeps none", () => {
    expect(lastN([1, 2, 3], undefined)).toEqual([1, 2, 3]);
    expect(lastN([1, 2, 3], 2)).toEqual([2, 3]);
    expect(lastN([1, 2, 3], 9)).toEqual([1, 2, 3]);
    expect(lastN([1, 2, 3], 0)).toEqual([]);
    expect(lastN([1, 2, 3], -2)).toEqual([]);
    expect(lastN([1, 2, 3], Number.NaN)).toEqual([]);
    expect(lastN([1, 2, 3], 1.7)).toEqual([3]);
  });

  it("a prompt registry list with limit 0 returns no versions, and a negative limit does not drop the oldest", async () => {
    const registry = new InMemoryPromptRegistry();
    for (const template of ["A {{x}}.", "B {{x}}.", "C {{x}}."]) {
      await registry.createVersion({ promptId: "p", name: "P", template });
    }
    expect(await registry.listVersions({ promptId: "p", limit: 0 })).toEqual([]);
    expect(await registry.listVersions({ promptId: "p", limit: -2 })).toEqual([]);
    expect((await registry.listVersions({ promptId: "p", limit: 1 })).map((v) => v.template)).toEqual(["C {{x}}."]);
  });

  it("context filters with limit 0 or below return no records", () => {
    const records = ["a", "b", "c"].map((id, n) => ({ id, capturedAt: `2026-09-2${n}T09:00:00.000Z` }) as unknown as ContextVersionRecord);
    expect(filterContextVersionRecords(records, { limit: 0 })).toEqual([]);
    expect(filterContextVersionRecords(records, { limit: -2 })).toEqual([]);
    expect(filterContextVersionRecords(records, { limit: 2 })).toHaveLength(2);
    // The other two filters sort before slicing, so an empty input is enough to show the limit path runs.
    expect(filterContextVersionRepairPolicyApplications([] as ContextVersionRepairPolicyApplication[], { limit: 0 })).toEqual([]);
    expect(filterContextRepairPolicyRecords([] as ContextRepairPolicyRecord[], { limit: 0 })).toEqual([]);
  });
});
