// The code editor's pure part (code-edit.ts): it holds only the node's code, saving puts that text back in the file at
// the same place, the words say where the code is, and Rerun from this step starts from the step about to run the node.
import { describe, expect, it } from "vitest";
import { diffStudioSourceLines, type StudioCheckpoint, type StudioNodeSource } from "@omega/studio-protocol/client";
import { changeWords, codeRegion, fileWithCode, lineEnding, rerunIndexOf, whereWords } from "./code-edit.js";

const FILE = 'import { tool } from "x";\n\nexport const shout = tool({\n  execute: async () => "HI"\n});\n';
const start = FILE.indexOf("export const");
const end = FILE.indexOf("});") + 3;
const source = (over: Partial<StudioNodeSource> = {}): StudioNodeSource => ({
  entryId: "e", nodeId: "say", file: "entries/tools.ts", language: "typescript", content: FILE, hash: `sha256:${"a".repeat(64)}`,
  kind: "tool", symbol: "shout", range: { start, end, startLine: 3, endLine: 5 }, undo: null, ...over
});

describe("the code editor's text", () => {
  it("is the node's code, and goes back into the file in its place", () => {
    const region = codeRegion(source());
    expect(region).toEqual({ text: 'export const shout = tool({\n  execute: async () => "HI"\n});', firstLine: 3, found: true });
    expect(fileWithCode(source(), region.text.replace('"HI"', '"hi"'))).toBe(FILE.replace('"HI"', '"hi"'));
  });

  it("keeps a CRLF file's line endings: a one-line edit is one changed line, and no line is left with LF", () => {
    const crlf = FILE.replace(/\n/g, "\r\n");
    const at = { start: crlf.indexOf("export const"), end: crlf.indexOf("});") + 3, startLine: 3, endLine: 5 };
    const view = source({ content: crlf, range: at });
    // The editor gives the code back with LF line breaks, as CodeMirror and a text area do.
    const edited = codeRegion(view).text.replace(/\r\n/g, "\n").replace('"HI"', '"hi"');
    const after = fileWithCode(view, edited);
    expect(after).toBe(crlf.replace('"HI"', '"hi"'));
    expect(after.split("\n").length - 1).toBe(after.split("\r\n").length - 1);
    expect(diffStudioSourceLines(crlf, after)).toMatchObject({ added: 1, removed: 1 });
    // Unchanged, it is the file as it was; the whole module (code not found) keeps its endings too.
    expect(fileWithCode(view, codeRegion(view).text)).toBe(crlf);
    expect(fileWithCode(source({ content: crlf, range: null, kind: "module", symbol: null }), FILE.replace('"HI"', '"hi"'))).toBe(crlf.replace('"HI"', '"hi"'));
    // A one-line region takes the file's endings; an LF file is written as it was given.
    const firstLine = source({ content: crlf, range: { start: 0, end: crlf.indexOf("\r\n"), startLine: 1, endLine: 1 } });
    expect(fileWithCode(firstLine, 'import { tool } from "x";\nimport { more } from "y";')).toBe(`import { tool } from "x";\r\nimport { more } from "y";${crlf.slice(crlf.indexOf("\r\n"))}`);
    expect(fileWithCode(source(), 'export const shout = 1;\nexport const more = 2;')).toBe(FILE.slice(0, start) + 'export const shout = 1;\nexport const more = 2;' + FILE.slice(end));
    expect([lineEnding("a\r\nb\r\nc\n"), lineEnding("a\nb\r\nc\n"), lineEnding("one line")]).toEqual(["\r\n", "\n", "\n"]);
  });

  it("is the whole module when Studio could not find the node's code, and says so", () => {
    const whole = source({ range: null, kind: "module", symbol: null });
    expect(codeRegion(whole)).toEqual({ text: FILE, firstLine: 1, found: false });
    expect(fileWithCode(whole, "x")).toBe("x");
    expect(whereWords(whole)).toBe("entries/tools.ts (the whole file: Studio could not find this step's own code in it)");
  });

  it("says what the code is, its name, its file and its lines", () => {
    expect(whereWords(source())).toBe("tool shout in entries/tools.ts, lines 3 to 5");
    expect(whereWords(source({ kind: "step", symbol: null, range: { start: 0, end: 4, startLine: 9, endLine: 9 } }))).toBe("step in entries/tools.ts, line 9");
    expect(changeWords({ added: 2, removed: 1 })).toBe("+2 −1");
  });
});

describe("Rerun from this step", () => {
  const checkpoint = (id: string, next: string[]): StudioCheckpoint => ({
    id, phase: "after_superstep", superstep: 0, createdAt: "t", completedNodeIds: [], scheduledNodeIds: [], matchedEdgeIds: [], nextNodeIds: next, state: {} as never
  });
  it("starts from the last step about to run the node, or none", () => {
    const steps = [checkpoint("a", ["say"]), checkpoint("b", ["final"]), checkpoint("c", ["say"])];
    expect(rerunIndexOf(steps, "say")).toBe(2);
    expect(rerunIndexOf(steps, "final")).toBe(1);
    expect(rerunIndexOf(steps, "input")).toBe(-1);
  });
});
