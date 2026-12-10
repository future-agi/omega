// Where Studio has seen a node's code (memory.ts): a save that replaced only the node's code moves its place exactly
// (also when the text it added matches what follows it), any other save leaves it unknown; a place is kept for exactly
// one file's bytes with one module's bytes; one that holds less never replaces one that holds more; the file of the
// node's tool or agent is the one kept for it; and only the newest places are kept.
import { describe, expect, it } from "vitest";
import { rangeOf } from "./locate.js";
import { placeAfterSave, StudioNodeCodeMemory, type StudioCodePlace } from "./memory.js";

const FILE = "import x;\nexport const f = tool({\n  run: () => 1\n});\nexport const g = 2;\n";
const start = FILE.indexOf("export const f");
const end = FILE.indexOf("});") + 3;
const place: StudioCodePlace = { kind: "tool", symbol: "f", range: rangeOf(FILE, start, end) };

describe("the node's place after a save", () => {
  it("moves with an edit inside it: same start, the end moved by what was added", () => {
    const code = "export const f = tool({\n  run: () => 1 (((\n  // more\n});";
    const after = FILE.slice(0, start) + code + FILE.slice(end);
    const moved = placeAfterSave(FILE, after, place)!;
    expect(after.slice(moved.range.start, moved.range.end)).toBe(code);
    expect(moved).toMatchObject({ kind: "tool", symbol: "f", range: { startLine: 2, endLine: 5 } });
  });

  it("is exact when the text added at its end matches what follows it", () => {
    const text = "f(){A}B";
    const ends: StudioCodePlace = { kind: "tool", symbol: "f", range: rangeOf(text, 0, 6) };
    const moved = placeAfterSave(text, "f(){A}BB", ends)!;
    expect("f(){A}BB".slice(moved.range.start, moved.range.end)).toBe("f(){A}B");
  });

  it("is unknown after a save that changed anything outside it", () => {
    expect(placeAfterSave(FILE, FILE.replace("import x;", "import y;"), place)).toBeUndefined();
    expect(placeAfterSave(FILE, FILE.replace("g = 2", "g = 3"), place)).toBeUndefined();
    expect(placeAfterSave(FILE, "", place)).toBeUndefined();
  });
});

describe("what Studio remembers about a node", () => {
  const at = (hash: string, moduleHash = "m1") => ({ real: "/p/tools.ts", hash, moduleHash });

  it("keeps a place for exactly one file's bytes with one module's bytes", () => {
    const memory = new StudioNodeCodeMemory();
    memory.remember("e", "n", at("h1"), place);
    expect(memory.placeAt("e", "n", at("h1"))).toEqual(place);
    expect(memory.placeAt("e", "n", at("h2"))).toBeUndefined();
    expect(memory.placeAt("e", "n", at("h1", "m2"))).toBeUndefined();
    expect(memory.placeAt("e", "other", at("h1"))).toBeUndefined();
  });

  it("never lets a place that holds less replace one that holds more in the same bytes", () => {
    const memory = new StudioNodeCodeMemory();
    memory.remember("e", "n", at("h1"), place);
    memory.remember("e", "n", at("h1"), { kind: "step", symbol: null, range: rangeOf(FILE, 0, 9) });
    expect(memory.placeAt("e", "n", at("h1"))).toEqual(place);
  });

  it("keeps the file of the node's tool or agent, its kind, the file its save went to, and the newest places only", () => {
    const memory = new StudioNodeCodeMemory();
    memory.sawNode("e", "n", "tool");
    memory.remember("e", "n", { real: "/p/module.ts", hash: "s", moduleHash: "s" }, { kind: "step", symbol: null, range: rangeOf(FILE, 0, 9) });
    expect(memory.file("e", "n")).toBeUndefined();
    memory.remember("e", "n", at("h0"), place);
    memory.wrote("e", "n", "/p/tools.ts");
    expect([memory.nodeKind("e", "n"), memory.file("e", "n"), memory.written("e", "n")]).toEqual(["tool", "/p/tools.ts", "/p/tools.ts"]);
    for (let index = 1; index <= 40; index += 1) memory.remember("e", "n", at(`h${index}`), place);
    expect(memory.placeAt("e", "n", at("h0"))).toBeUndefined();
    expect(memory.placeAt("e", "n", at("h40"))).toEqual(place);
  });
});
