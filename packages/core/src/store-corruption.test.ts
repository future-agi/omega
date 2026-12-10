import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import {
  CorruptStoreFileError,
  FileForgedToolStore,
  FileToolHealthStore,
  FileVerifiedTreeMemory,
  makeForgedToolRecord,
  readJsonFileOrQuarantine,
  writeFileAtomicSync
} from "./index.js";

const tmp = () => mkdtempSync(join(tmpdir(), "el-l03-"));
const rec = (name: string) =>
  makeForgedToolRecord({ name, description: "d", inputSchemaProperties: {}, code: `const ${name} = () => ({ok: true})`, capability: "c" });
const quarantined = (dir: string) => readdirSync(dir).filter((f) => f.includes(".corrupt-"));

describe("atomic-json-file", () => {
  it("only ENOENT reads as absent; a corrupt file is quarantined with a named error", () => {
    const dir = tmp();
    const f = join(dir, "s.json");
    expect(readJsonFileOrQuarantine(f)).toBeUndefined();
    writeFileSync(f, '{"a":');
    expect(() => readJsonFileOrQuarantine(f)).toThrow(CorruptStoreFileError);
    expect(existsSync(f)).toBe(false);
    const [q] = quarantined(dir);
    expect(readFileSync(join(dir, q!), "utf8")).toBe('{"a":');
  });
  it("writeFileAtomicSync leaves no temp files and replaces content", () => {
    const dir = tmp();
    const f = join(dir, "x", "s.json");
    writeFileAtomicSync(f, "one");
    writeFileAtomicSync(f, "two");
    expect(readFileSync(f, "utf8")).toBe("two");
    expect(readdirSync(join(dir, "x"))).toEqual(["s.json"]);
  });
});

describe("FileForgedToolStore / FileToolHealthStore corruption", () => {
  it("a truncated forged-tool file is quarantined (not overwritten) and is reported on lastCorruption", () => {
    const dir = tmp();
    const f = join(dir, "t.json");
    const store = new FileForgedToolStore(f);
    store.save([rec("alpha"), rec("beta")]);
    const full = readFileSync(f, "utf8");
    writeFileSync(f, full.slice(0, Math.floor(full.length / 2)));
    expect(store.load()).toEqual([]);
    expect(store.lastCorruption).toBeInstanceOf(CorruptStoreFileError);
    const [q] = quarantined(dir);
    expect(readFileSync(join(dir, q!), "utf8")).toBe(full.slice(0, Math.floor(full.length / 2)));
    expect(store.load()).toEqual([]); // after quarantine the path is genuinely absent
  });
  it("a corrupt health file is quarantined, moved aside and reported", () => {
    const dir = tmp();
    const f = join(dir, "h.json");
    writeFileSync(f, "not json");
    const hs = new FileToolHealthStore(f);
    expect(hs.load()).toEqual([]);
    expect(hs.lastCorruption).toBeInstanceOf(CorruptStoreFileError);
    expect(quarantined(dir)).toHaveLength(1);
  });
});

describe("FileVerifiedTreeMemory torn writes", () => {
  it("a corrupt memory file is quarantined, then saves proceed without destroying it", () => {
    const dir = tmp();
    const f = join(dir, "m.json");
    writeFileSync(f, '{"verified":[{"goalKey":"g"');
    const mem = new FileVerifiedTreeMemory(f);
    mem.saveVerified({ goalKey: "g1", inputHash: "h", output: "o", certificateKind: "execute", evidence: "e" } as never);
    expect(mem.snapshot().verified).toHaveLength(1);
    expect(quarantined(dir)).toHaveLength(1);
  });
  it("a real writer process and a reader loop see 0 torn reads and all 120 records", async () => {
    const dir = tmp();
    const f = join(dir, "m.json");
    writeFileSync(f, JSON.stringify({ verified: [], decompositions: [] }));
    const script = join(dir, "w.mjs");
    writeFileSync(
      script,
      `import { FileVerifiedTreeMemory } from ${JSON.stringify(new URL("./index.js", import.meta.url).href.replace(/\.ts$/, ".js"))};
const m = new FileVerifiedTreeMemory(process.argv[2]);
for (let i = 0; i < 120; i++) m.saveVerified({ goalKey: "g" + i, inputHash: "h", output: "x".repeat(2000), certificateKind: "execute", evidence: "e" });`
    );
    const idx = new URL("../dist/index.js", import.meta.url).href;
    writeFileSync(script, readFileSync(script, "utf8").replace(/from ".*?"/, `from ${JSON.stringify(idx)}`));
    const p = spawn(process.execPath, [script, f], { stdio: "ignore" });
    let alive = true;
    p.on("close", () => (alive = false));
    let reads = 0;
    let torn = 0;
    while (alive) {
      await new Promise((r) => setImmediate(r));
      reads++;
      try { JSON.parse(readFileSync(f, "utf8")); } catch { torn++; }
    }
    expect(reads).toBeGreaterThan(0);
    expect(torn).toBe(0);
    expect(new FileVerifiedTreeMemory(f).snapshot().verified).toHaveLength(120);
  }, 60_000);

  it("SIGKILL mid-write (5 rounds) always leaves the last complete state, never a torn file or stray quarantine", async () => {
    for (let round = 0; round < 5; round++) {
      const dir = tmp();
      const f = join(dir, "m.json");
      writeFileSync(f, JSON.stringify({ verified: [], decompositions: [] }));
      const script = join(dir, "w.mjs");
      const idx = new URL("../dist/index.js", import.meta.url).href;
      writeFileSync(script, `import { FileVerifiedTreeMemory } from ${JSON.stringify(idx)};
const m = new FileVerifiedTreeMemory(process.argv[2]);
console.log("ready");
for (let i = 0; ; i++) m.saveVerified({ goalKey: "g" + i, inputHash: "h", output: "x".repeat(4000), certificateKind: "execute", evidence: "e" });`);
      const p = spawn(process.execPath, [script, f], { stdio: ["ignore", "pipe", "ignore"] });
      await new Promise<void>((r) => p.stdout!.once("data", () => r()));
      const deadline = Date.now() + 20_000;
      while (new FileVerifiedTreeMemory(f).snapshot().verified.length < 5 + round * 5 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
      p.kill("SIGKILL"); // lands while the writer is mid-loop
      await new Promise((r) => p.on("close", r));
      expect(() => JSON.parse(readFileSync(f, "utf8"))).not.toThrow();
      const mem = new FileVerifiedTreeMemory(f);
      const n = mem.snapshot().verified.length;
      expect(n).toBeGreaterThan(0);
      expect(quarantined(dir)).toEqual([]);
      mem.saveVerified({ goalKey: "after-kill", inputHash: "h", output: "o", certificateKind: "execute", evidence: "e" } as never);
      expect(new FileVerifiedTreeMemory(f).snapshot().verified).toHaveLength(n + 1);
    }
  }, 60_000);
});
