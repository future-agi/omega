import type { StudioMemoryRecord } from "@omega/studio-protocol/client";
import { describe, expect, it } from "vitest";
import { filterMemories, memoryScopes } from "./memory-filter.js";

const records: readonly StudioMemoryRecord[] = [
  { id: "first", scope: "session", content: "Prefers CONCISE answers", tags: ["Preference"], createdAt: "2026-01-01T00:00:00.000Z" },
  { id: "second", scope: "user", content: "Writes TypeScript", tags: ["CODE", "preference"], createdAt: "2026-01-02T00:00:00.000Z", metadata: { source: "metadata-only" } },
  { id: "third", scope: "workspace", content: "", tags: [], createdAt: "2026-01-03T00:00:00.000Z" },
  { id: "fourth", scope: "session", content: "Literal [a+b]", tags: ["Notes"], createdAt: "2026-01-04T00:00:00.000Z" }
];
const ids = (rows: readonly StudioMemoryRecord[]) => rows.map((record) => record.id);

describe("memory filtering", () => {
  it("matches content case-insensitively and trims the search", () => {
    expect(ids(filterMemories(records, "  concise  "))).toEqual(["first"]);
  });

  it("matches every tag case-insensitively", () => {
    expect(ids(filterMemories(records, "PREFERENCE"))).toEqual(["first", "second"]);
    expect(ids(filterMemories(records, "code"))).toEqual(["second"]);
  });

  it("intersects the query and the exact scope", () => {
    expect(ids(filterMemories(records, "preference", "user"))).toEqual(["second"]);
    expect(ids(filterMemories(records, "code", "session"))).toEqual([]);
    expect(ids(filterMemories(records, "", "session"))).toEqual(["first", "fourth"]);
    expect(filterMemories(records, "", "agent")).toEqual([]);
  });

  it("returns all records in input order for blank search and All scope", () => {
    expect(filterMemories(records)).toEqual(records);
    expect(filterMemories(records, " \n ", "")).toEqual(records);
  });

  it("is safe for empty records, content and tags", () => {
    expect(filterMemories([], "anything", "user")).toEqual([]);
    expect(filterMemories([], "")).toEqual([]);
    expect(filterMemories([records[2]!], "missing")).toEqual([]);
    expect(filterMemories([records[2]!])).toEqual([records[2]]);
  });

  it("treats query characters literally and searches neither scope nor metadata", () => {
    expect(ids(filterMemories(records, "[a+b]"))).toEqual(["fourth"]);
    expect(filterMemories(records, "metadata-only")).toEqual([]);
    expect(filterMemories(records, "workspace")).toEqual([]);
  });

  it("does not mutate the records or their tags", () => {
    const frozen = Object.freeze(records.map((record) => Object.freeze({ ...record, tags: Object.freeze([...record.tags]) })));
    expect(ids(filterMemories(frozen, "preference"))).toEqual(["first", "second"]);
    expect(ids(frozen)).toEqual(ids(records));
    expect(memoryScopes(frozen)).toEqual(["session", "user", "workspace"]);
  });

  it("derives unique sorted scopes from the whole record slice", () => {
    expect(memoryScopes(records)).toEqual(["session", "user", "workspace"]);
    const scopes = ["global", "org", "workspace", "agent", "user", "session"] as const;
    expect(memoryScopes(scopes.map((scope) => ({ ...records[0]!, scope })))).toEqual(["agent", "global", "org", "session", "user", "workspace"]);
    expect(memoryScopes([])).toEqual([]);
  });
});
