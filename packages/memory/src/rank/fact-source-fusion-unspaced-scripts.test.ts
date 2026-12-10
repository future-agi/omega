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

describe("objects in scripts written without spaces", () => {
  it("a 2-character Han object carried by a Han turn folds", () => {
    expect(folds("东京", "我搬到东京了")).toBe(true);
  });
  it("a 3-character Han object inside a longer run folds", () => {
    expect(folds("北京市", "我搬到北京市了")).toBe(true);
  });
  it("a 1-character object does not fold", () => {
    expect(folds("京", "我搬到东京了")).toBe(false);
  });
  it("Hiragana, Katakana and Hangul objects of 2 characters fold", () => {
    expect(folds("ねこ", "うちのねこはかわいい")).toBe(true);
    expect(folds("カフェ", "駅前のカフェで会った")).toBe(true);
    expect(folds("서울", "나는 서울 살아요")).toBe(true);
  });
  it("a 2-character object absent from the turn does not fold", () => {
    expect(folds("大阪", "我搬到东京了")).toBe(false);
  });
  it("a space-delimited object keeps the 3-character floor and the word boundary", () => {
    expect(folds("ab", "we went to ab today")).toBe(false);
    expect(folds("art", "she started painting")).toBe(false);
    expect(folds("Porto", "we saw Porto today")).toBe(true);
  });
  it("an object starting with an astral letter does not match inside a longer word", () => {
    expect(folds("𝓐da", "abc𝓐da today")).toBe(false);
    expect(folds("𝓐da", "we met 𝓐da today")).toBe(true);
    expect(folds("Ad𝓐", "we met Ad𝓐x today")).toBe(false);
  });
});
