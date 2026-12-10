import { describe, expect, it } from "vitest";
import type { MemorySearchResult } from "../types.js";
import { fuseConversationFactSources } from "./fact-source-fusion.js";

const stamp = "2026-01-01T00:00:00.000Z";
const ids = (rows: readonly MemorySearchResult[]) => rows.map((row) => row.record.id);
function turn(id: string, content: string): MemorySearchResult {
  return { record: { id, scope: "workspace", workspaceId: "w", kind: "episodic", content, tags: [], importance: 0, createdAt: stamp, updatedAt: stamp }, score: 1 };
}
function fact(id: string, sources: string[], object: string, spans: Array<{ recordId: string; quote: string }>): MemorySearchResult {
  return { record: { id, scope: "workspace", workspaceId: "w", kind: "semantic", content: id, tags: [], importance: 0, createdAt: stamp, updatedAt: stamp,
    metadata: { fact: { version: "conversation-fact/v1", object, sourceRecordIds: sources, sourceTurnIds: [], sourceSpans: spans } } }, score: 1 };
}

// A source carries a fact only when its own live content names the fact's value as a whole word. The fixtures still store
// a span on the fact; the carrier rule ignores it, so each case is decided by the turn text alone.
describe("a source carries a fact only when its own live content names the value", () => {
  it("an edited source whose content no longer names the value is not a carrier, so the fact stays a row", () => {
    const spans = [{ recordId: "T6", quote: "she moved to Lisbon" }];
    const rows = [fact("F", ["T3", "T6"], "Lisbon", spans), turn("T3", "my sister Maya visited"), turn("T6", "she moved to Porto")];
    expect(ids(fuseConversationFactSources(rows))).toContain("F");
  });

  it("a source whose content names the value carries the fact, whatever span the fact stores", () => {
    const spans = [{ recordId: "T6", quote: "she moved to Lisbon" }];
    const rows = [fact("F", ["T3", "T6"], "Lisbon", spans), turn("T3", "my sister Maya visited"), turn("T6", "she moved to Lisbon, I think")];
    expect(ids(fuseConversationFactSources(rows))).not.toContain("F");
  });

  it("a value found only inside a longer word does not carry", () => {
    const spans = [{ recordId: "T6", quote: "art" }];
    const rows = [fact("F", ["T3", "T6"], "art", spans), turn("T3", "my sister Maya visited"), turn("T6", "she started painting")];
    expect(ids(fuseConversationFactSources(rows))).toContain("F");
  });
});
