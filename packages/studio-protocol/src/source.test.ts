// A node's own code over /studio/v1 (source.ts): the request parsers refuse what is not theirs, the line diff counts
// what the page and the server both say ("+N −M"), and a splice puts the node's code back in its file exactly.
import { describe, expect, it } from "vitest";
import { parseStudioForkRequest } from "./fork.js";
import {
  diffStudioSourceLines, parseStudioSourceSaveRequest, parseStudioSourceUndoRequest, spliceStudioSource, STUDIO_SOURCE_LIMIT_BYTES
} from "./source.js";
import { StudioProtocolError } from "./errors.js";

const HASH = `sha256:${"a".repeat(64)}`;

function refused(read: () => unknown): StudioProtocolError {
  try { read(); } catch (error) { if (error instanceof StudioProtocolError) return error; throw error; }
  throw new Error("expected a refusal");
}

describe("source requests", () => {
  it("take the whole file and the hash it was read with, nothing else", () => {
    expect(parseStudioSourceSaveRequest({ baseHash: HASH, content: "x\n" })).toEqual({ baseHash: HASH, content: "x\n" });
    expect(parseStudioSourceUndoRequest({ hash: HASH })).toEqual({ hash: HASH });
    expect(refused(() => parseStudioSourceSaveRequest({ baseHash: HASH, content: "x", path: "/etc/passwd" })).details).toEqual({ field: "path" });
    expect(refused(() => parseStudioSourceSaveRequest({ baseHash: "abc", content: "x" })).details).toEqual({ field: "baseHash" });
    expect(refused(() => parseStudioSourceSaveRequest({ baseHash: HASH, content: 3 })).details).toEqual({ field: "content" });
    expect(refused(() => parseStudioSourceSaveRequest([])).status).toBe(400);
    expect(refused(() => parseStudioSourceUndoRequest({ hash: HASH, file: "a.ts" })).details).toEqual({ field: "file" });
  });

  it("refuse a file over the limit, counted in UTF-8 bytes", () => {
    expect(() => parseStudioSourceSaveRequest({ baseHash: HASH, content: "a".repeat(STUDIO_SOURCE_LIMIT_BYTES) })).not.toThrow();
    // Two bytes each: half the limit in characters is the whole limit in bytes; one more character is over.
    expect(() => parseStudioSourceSaveRequest({ baseHash: HASH, content: "é".repeat(STUDIO_SOURCE_LIMIT_BYTES / 2) })).not.toThrow();
    expect(refused(() => parseStudioSourceSaveRequest({ baseHash: HASH, content: "é".repeat(STUDIO_SOURCE_LIMIT_BYTES / 2 + 1) })).details)
      .toEqual({ field: "content" });
  });
});

describe("the line diff", () => {
  it("counts each added and removed line once, with three lines of context", () => {
    const before = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"].join("\n") + "\n";
    const after = ["a", "b", "c", "d", "E", "f", "g", "h", "i", "j", "k"].join("\n") + "\n";
    const diff = diffStudioSourceLines(before, after);
    expect([diff.added, diff.removed]).toEqual([2, 1]);
    expect(diff.hunks).toHaveLength(1);
    const kinds = diff.hunks[0]!.lines.map((line) => `${line.kind}${line.text}`);
    expect(kinds).toEqual([" b", " c", " d", "-e", "+E", " f", " g", " h", " i", " j", "+k"]);
    expect(diff.hunks[0]!.lines.find((line) => line.kind === "-")).toMatchObject({ before: 5, after: null });
    expect(diff.hunks[0]!.lines.find((line) => line.text === "k")).toMatchObject({ before: null, after: 11 });
  });

  it("keeps two far-apart changes as two hunks, and the same file as no change", () => {
    const lines = Array.from({ length: 40 }, (_, index) => `line ${index}`);
    const after = [...lines];
    after[2] = "two";
    after[35] = "thirty-five";
    const diff = diffStudioSourceLines(lines.join("\n"), after.join("\n"));
    expect(diff.hunks).toHaveLength(2);
    expect([diff.added, diff.removed]).toEqual([2, 2]);
    expect(diffStudioSourceLines("same\n", "same\n")).toEqual({ added: 0, removed: 0, hunks: [] });
    expect(diffStudioSourceLines("", "new\n")).toMatchObject({ added: 1, removed: 0 });
  });
});

describe("splicing the node's code back", () => {
  it("replaces exactly the range and refuses one that does not fit", () => {
    const file = "head\nconst x = tool({ a: 1 });\ntail\n";
    const start = file.indexOf("tool(");
    const end = file.indexOf(");") + 1;
    expect(spliceStudioSource(file, { start, end }, "tool({ a: 2 })")).toBe("head\nconst x = tool({ a: 2 });\ntail\n");
    expect(refused(() => spliceStudioSource(file, { start: 5, end: file.length + 1 }, "")).status).toBe(400);
  });
});

describe("a rerun with other settings", () => {
  it("names a setting (or null, as written) on the fork request", () => {
    expect(parseStudioForkRequest({ checkpointId: "c1", preset: { id: "p1", version: 2 } }).preset).toEqual({ id: "p1", version: 2 });
    expect(parseStudioForkRequest({ checkpointId: "c1", preset: null }).preset).toBeNull();
    expect(refused(() => parseStudioForkRequest({ checkpointId: "c1", preset: { id: "p1", nodes: {} } })).status).toBe(400);
  });
});
