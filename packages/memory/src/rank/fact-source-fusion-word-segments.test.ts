import { describe, expect, it } from "vitest";
import type { MemorySearchResult } from "../types.js";
import { fuseConversationFactSources } from "./fact-source-fusion.js";

const stamp = "2026-01-01T00:00:00.000Z";
const ids = (rows: readonly MemorySearchResult[]) => rows.map((row) => row.record.id);
function turn(id: string, content: string): MemorySearchResult {
  return { record: { id, scope: "workspace", workspaceId: "w", kind: "episodic", content, tags: [], importance: 0, createdAt: stamp, updatedAt: stamp }, score: 1 };
}
function fact(id: string, sources: string[], object: string): MemorySearchResult {
  return { record: { id, scope: "workspace", workspaceId: "w", kind: "semantic", content: id, tags: [], importance: 0, createdAt: stamp, updatedAt: stamp,
    metadata: { fact: { version: "conversation-fact/v1", object, sourceRecordIds: sources, sourceTurnIds: [], sourceSpans: [] } } }, score: 1 };
}
const folds = (object: string, content: string): boolean => !ids(fuseConversationFactSources([fact("F", ["A", "B"], object), turn("A", "另一个话题"), turn("B", content)])).includes("F");

describe("an object in an unspaced script is matched as whole words", () => {
  it("an object that appears only as the tail of a longer word does not make its turn a carrier", () => {
    expect(folds("京都", "前は東京都の会社に勤めていた")).toBe(false);
    expect(folds("二月", "十二月に旅行する")).toBe(false);
    expect(folds("パン", "パンダを見に行った")).toBe(false);
    expect(folds("사과", "사과했다")).toBe(false);
  });

  it("the same object as its own word still carries", () => {
    expect(folds("京都", "来月京都に引っ越す")).toBe(true);
    expect(folds("二月", "二月に旅行する")).toBe(true);
    expect(folds("パン", "朝はパンを食べる")).toBe(true);
    expect(folds("사과", "나는 사과 먹었다")).toBe(true);
  });

  it("a mixed-script turn carries only through the whole word", () => {
    expect(folds("京都", "I moved to 京都 last week")).toBe(true);
    expect(folds("京都", "I worked in 東京都 last week")).toBe(false);
  });

  it("the fact keeps its row when only the false carrier is present, and the cut cannot drop the value", () => {
    const rows = [fact("F", ["T1", "T2"], "京都"), turn("T2", "前は東京都の会社に勤めていた"), turn("X", "別の話")];
    expect(ids(fuseConversationFactSources(rows))).toContain("F");
    const both = [fact("F", ["T1", "T2"], "京都"), turn("T2", "前は東京都の会社に勤めていた"), turn("T1", "来月京都に引っ越す")];
    const out = ids(fuseConversationFactSources(both));
    expect(out).not.toContain("F");
    expect(out).toContain("T1");
  });
});
