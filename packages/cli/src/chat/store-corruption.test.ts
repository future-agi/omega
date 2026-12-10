import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { CorruptStoreFileError, LocalSandbox } from "@omega/core";
import { ForgedToolStore, resolveForgedToolStorePath } from "./forged-tools-store.js";
import type { ForgedToolTestGate } from "./forged-tool-tests.js";
import { FileScheduledTaskStore, resolveScheduledTaskStorePath } from "./scheduler-store.js";

// Every approval says yes here (forged-tools-safety.test.ts covers asking and refusing).
const gate: ForgedToolTestGate = { approve: async () => ({ approved: true }) };

// Each tool's one test passes; add() runs it in a real sandbox subprocess before saving.
const tool = (name: string) => ({ name, description: `${name} desc`, code: "function run(i){return i}", tests: [{ name: "echoes", input: { k: 1 }, expected: { k: 1 } }] });
const sandboxIn = (root: string) => new LocalSandbox({ mode: "local", root, inheritEnv: false });
const task = { id: "sch_1", prompt: "p", trigger: { kind: "once", at: 1 }, status: "pending", createdAt: 1, fireCount: 0 } as const;

describe("cli stores survive corruption", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "omega-l03-cli-")); });
  afterEach(() => { chmodSync(path.join(dir, ".omega"), 0o700); rmSync(dir, { recursive: true, force: true }); });
  const quarantined = () => readdirSync(path.join(dir, ".omega")).filter((f) => f.includes(".corrupt-"));

  it("forged tools: a truncated file keeps its bytes in quarantine and add() proceeds with the new tool", async () => {
    const f = resolveForgedToolStorePath(dir);
    const s = new ForgedToolStore(f);
    const sandbox = sandboxIn(mkdtempSync(path.join(tmpdir(), "omega-l03-sandbox-")));
    await s.add([tool("alpha"), tool("beta")], sandbox, gate);
    const full = readFileSync(f, "utf8");
    writeFileSync(f, full.slice(0, 40));
    expect((await s.add([tool("gamma")], sandbox, gate)).saved).toEqual([{ name: "gamma", tests: 1 }]);
    expect(s.lastCorruption).toBeInstanceOf(CorruptStoreFileError);
    expect(readFileSync(path.join(dir, ".omega", quarantined()[0]!), "utf8")).toBe(full.slice(0, 40));
    expect(new ForgedToolStore(f).load().map((t) => t.name)).toEqual(["gamma"]);
  });

  it("forged tools: add() returns only names that reached disk", async () => {
    const f = resolveForgedToolStorePath(dir);
    const sandbox = sandboxIn(mkdtempSync(path.join(tmpdir(), "omega-l03-sandbox-")));
    await new ForgedToolStore(f).add([tool("a")], sandbox, gate);
    chmodSync(path.join(dir, ".omega"), 0o500); // read-only dir: rename of a temp file must fail
    if (process.getuid?.() === 0) return; // root ignores modes
    expect(await new ForgedToolStore(f).add([tool("b")], sandbox, gate)).toEqual({ saved: [], refused: [{ name: "b", reason: "its tests passed, but the store file could not be written" }] });
    chmodSync(path.join(dir, ".omega"), 0o700);
    expect(new ForgedToolStore(f).load().map((t) => t.name)).toEqual(["a"]);
  });

  it("scheduler: corrupt file is quarantined, next save does not destroy it, leaves no temp files", () => {
    const f = resolveScheduledTaskStorePath(dir);
    mkdirSync(path.dirname(f), { recursive: true });
    writeFileSync(f, '[{"id":"sch_old","prompt":"important"');
    const s = new FileScheduledTaskStore(f);
    expect(s.load()).toEqual([]);
    expect(s.lastCorruption).toBeInstanceOf(CorruptStoreFileError);
    s.save([task]);
    expect(new FileScheduledTaskStore(f).load()).toEqual([task]);
    expect(readFileSync(path.join(dir, ".omega", quarantined()[0]!), "utf8")).toContain("important");
    expect(readdirSync(path.join(dir, ".omega")).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  it("scheduler: save over an unparseable file without a prior load quarantines it first", () => {
    const f = resolveScheduledTaskStorePath(dir);
    mkdirSync(path.dirname(f), { recursive: true });
    writeFileSync(f, "garbage");
    new FileScheduledTaskStore(f).save([task]);
    expect(quarantined()).toHaveLength(1);
  });
});
