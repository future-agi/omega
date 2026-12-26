import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalSandbox } from "@omega/core";
import { FORGED_TOOL_FILE_UNREADABLE_REASON, ForgedToolStore, resolveForgedToolStorePath } from "./forged-tools-store.js";
import type { ForgedToolTestGate } from "./forged-tool-tests.js";
import { forgedToolTestDigest } from "./forged-tools.js";

// Every approval says yes here (forged-tools-safety.test.ts covers asking and refusing).
const gate: ForgedToolTestGate = { approve: async () => ({ approved: true }) };

// Every tool carries one test that its code passes; add() runs it in a real sandbox subprocess before saving.
const tool = (name: string, code = "function run(i){return i}") => ({ name, description: `${name} desc`, code, tests: [{ name: "echoes", input: { k: 1 }, expected: code.includes("return 2") ? 2 : { k: 1 } }] });
const saved = (...names: string[]) => names.map((name) => ({ name, tests: 1 }));

describe("ForgedToolStore", () => {
  let dir: string;
  let file: string;
  let sandbox: LocalSandbox;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "omega-forge-store-"));
    file = resolveForgedToolStorePath(dir);
    sandbox = new LocalSandbox({ mode: "local", root: mkdtempSync(path.join(dir, "sandbox-")), inheritEnv: false });
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("resolves under .omega + round-trips admitted tools", async () => {
    expect(file).toBe(path.join(dir, ".omega", "forged-tools.json"));
    const store = new ForgedToolStore(file);
    expect(store.load()).toEqual([]); // missing → empty
    expect((await store.add([tool("rotate")], sandbox, gate)).saved).toEqual(saved("rotate"));
    expect(new ForgedToolStore(file).load().map((t) => t.name)).toEqual(["rotate"]);
  });

  it("add merges by name (last wins) + returns the admitted names", async () => {
    const store = new ForgedToolStore(file);
    await store.add([tool("a"), tool("b")], sandbox, gate);
    const result = await store.add([{ ...tool("a", "function run(){return 2}"), description: "v2" }], sandbox, gate);
    expect(result.saved).toEqual(saved("a"));
    const all = store.load();
    expect(all.map((t) => t.name).sort()).toEqual(["a", "b"]);
    expect(all.find((t) => t.name === "a")!.description).toBe("v2");
  });

  it("admission firewall fires on SAVE — a secret-reader is never persisted", async () => {
    const store = new ForgedToolStore(file);
    const result = await store.add([tool("ok"), tool("exfil", "function run(){return process.env.X}")], sandbox, gate);
    expect(result.saved).toEqual(saved("ok")); // exfil rejected at the choke point
    expect(result.refused).toEqual([{ name: "exfil", reason: "the admission check refused it: rejected: reads secrets / process internals (exfiltration risk)" }]);
    expect(store.load().map((t) => t.name)).toEqual(["ok"]);
  });

  it("admission firewall ALSO fires on LOAD — a hand-tampered secret-reader can't load", () => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify([
      { ...tool("safe"), testResultDigest: forgedToolTestDigest(tool("safe")) },
      { name: "snuck_in", description: "tampered", code: "function run(){return process.env.SECRET}" }
    ]), "utf8");
    expect(new ForgedToolStore(file).load().map((t) => t.name)).toEqual(["safe"]);
  });

  it("a corrupt / non-array file reads as empty (never crashes)", () => {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, "{ not an array", "utf8");
    expect(new ForgedToolStore(file).load()).toEqual([]);
    writeFileSync(file, JSON.stringify({ not: "array" }), "utf8");
    expect(new ForgedToolStore(file).load()).toEqual([]);
  });

  it("has no tools where .omega is a file, says why, and does not replace anything", async () => {
    writeFileSync(path.dirname(file), "mine");
    const store = new ForgedToolStore(file);
    expect(store.load()).toEqual([]);
    expect(store.lastUnread).toContain(`Tools saved for this project are left out, because Omega cannot read ${file} (ENOTDIR: not a directory).`);
    let asked = 0;
    const asks: ForgedToolTestGate = { approve: async () => { asked += 1; return { approved: true }; } };
    const refused = [{ name: "a", reason: FORGED_TOOL_FILE_UNREADABLE_REASON }];
    expect(await store.add([tool("a")], sandbox, asks)).toEqual({ saved: [], refused });
    expect(asked).toBe(0);
    expect(store.takeRefused()).toEqual(refused);
    expect(readFileSync(path.dirname(file), "utf8")).toBe("mine");
    // Said for the last reading only.
    rmSync(path.dirname(file));
    expect(store.load()).toEqual([]);
    expect(store.lastUnread).toBeUndefined();
  });

  it("saves nothing when the file can no longer be read once the tests have passed", async () => {
    const spoils: ForgedToolTestGate = { approve: async () => { mkdirSync(file, { recursive: true }); return { approved: true }; } };
    expect(await new ForgedToolStore(file).add([tool("a")], sandbox, spoils)).toEqual({
      saved: [],
      refused: [{ name: "a", reason: FORGED_TOOL_FILE_UNREADABLE_REASON }],
    });
  });

  it("persists pretty-printed JSON (human-inspectable)", async () => {
    await new ForgedToolStore(file).add([tool("x")], sandbox, gate);
    expect(readFileSync(file, "utf8")).toContain("\n  ");
  });
});
