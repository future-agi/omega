// SOC-F3 (SW-TOOLS-09, the stored half), through the package index as a user meets it: each saved version
// carries the SHA-256 of its code and the tests it is given; VersionedFileForgedToolStore.rollback runs the
// target version's stored tests with the in-process runner (forge-compile.ts), refuses when one fails, and says
// so when there was nothing to run. Out of scope here (SOC-N1): the forge passing its tests into the record,
// the regression set on repair, and a running forge reloading on rollback.
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  FileToolHealthStore,
  RuntimeToolForge,
  ToolHealthLedger,
  VersionedFileForgedToolStore,
  VersionedForgedToolLog,
  compileImplementation,
  createImproveTool,
  makeForgedToolRecord,
  runForgedTest,
  runForgedTestInProcess,
  type ForgedTest,
  type IterativeCodegenPort,
  type JsonObject
} from "./index.js";

const sha = (code: string): string => createHash("sha256").update(code, "utf8").digest("hex");

// The evolve-e1 probe's tool (tools/probes/p-evolve.mjs): v1 returns null above 1 GB, v2 formats every unit.
const V1 = "function human_bytes(input) { const b = input.bytes; if (b < 1024) return { text: b.toFixed(1) + ' B' }; if (b < 1024 * 1024) return { text: (b / 1024).toFixed(1) + ' KB' }; if (b < 1024 ** 3) return { text: (b / 1024 / 1024).toFixed(1) + ' MB' }; return null; }";
const V2 = "function human_bytes(input) { const u = ['B','KB','MB','GB','TB','PB']; let b = input.bytes, i = 0; while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; } return { text: b.toFixed(1) + ' ' + u[i] }; }";
const V3 = "function human_bytes(input) { return { text: String(input.bytes) }; }"; // a bad later version
const T512: ForgedTest = { name: "512", input: { bytes: 512 }, assertion: "equals", expected: { text: "512.0 B" } };
const T35: ForgedTest = { name: "3.5e6", input: { bytes: 3500000 }, assertion: "equals", expected: { text: "3.3 MB" } };
const T5E9: ForgedTest = { name: "5e9", input: { bytes: 5e9 }, assertion: "equals", expected: { text: "4.7 GB" } };
const SCHEMA = { bytes: { type: "number" } };

const record = (code: string, tests?: readonly ForgedTest[]) =>
  makeForgedToolRecord({ name: "human_bytes", description: "Format a byte count for people.", inputSchemaProperties: SCHEMA, code, ...(tests !== undefined ? { tests } : {}) });

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omega-forged-evidence-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("SW-TOOLS-09: every saved version carries its code digest and its tests", () => {
  it("evolve-e1: v1 and v2 that the forge saves each carry the SHA-256 of their code, in versionsOf and on disk", async () => {
    let writes = 0;
    const writer: IterativeCodegenPort = {
      generate: () => {
        writes += 1;
        return { code: writes === 1 ? V1 : V2, description: "Format a byte count for people.", tests: writes === 1 ? [T512, T35] : [T512, T35, T5E9], inputSchema: SCHEMA };
      }
    };
    const storeFile = join(dir, "forged-tools.json");
    const store = new VersionedFileForgedToolStore(storeFile);
    const forge = new RuntimeToolForge({ codegen: writer, store, health: new ToolHealthLedger(new FileToolHealthStore(join(dir, "health.json"))), selfHeal: true, unhealthyMinCalls: 3 });
    expect((await forge.forge({ capability: "human_bytes", reason: "Report log sizes.", turn: 1 })).adopted).toBe(true);
    for (const bytes of [512, 3.5e6, 5e9, 8e9, 2e12]) await forge.getRegisteredTool("human_bytes")!.execute({ bytes }, {} as never);
    const pass = (await createImproveTool({ forge }).execute({}, {} as never)) as JsonObject;
    expect(pass.repaired).toEqual(["human_bytes"]);

    const versions = store.versionsOf("human_bytes");
    expect(versions.map((v) => [v.version, v.codeSha256])).toEqual([[1, sha(V1)], [2, sha(V2)]]);
    const onDisk = JSON.parse(readFileSync(storeFile, "utf8")) as { versions: JsonObject[] };
    expect(onDisk.versions.map((v) => v.codeSha256)).toEqual([sha(V1), sha(V2)]);

    // The forge does not store its tests yet (SOC-N1), so a rollback to v1 has nothing to run, and says so.
    const back = store.rollback("human_bytes", 1);
    expect(back).toMatchObject({ rolledBack: true, tested: false, failedTests: [] });
    expect(back?.record.codeSha256).toBe(sha(V1));
  });

  it("the digest is the codeSha256 a forge's approval policy puts in the tool's annotations, adopted and restored", async () => {
    const writer: IterativeCodegenPort = { generate: () => ({ code: V2, description: "Format a byte count for people.", tests: [T512], inputSchema: SCHEMA }) };
    const storeFile = join(dir, "forged-tools.json");
    const policy = { mode: "always", reason: "Forged code asks." } as const;
    const forge = new RuntimeToolForge({ codegen: writer, store: new VersionedFileForgedToolStore(storeFile), forgedToolApproval: policy });
    expect((await forge.forge({ capability: "human_bytes", reason: "Report log sizes.", turn: 1 })).adopted).toBe(true);
    const saved = new VersionedFileForgedToolStore(storeFile).currentOf("human_bytes")!;
    expect(saved.codeSha256).toBe(sha(V2));
    expect(forge.getRegisteredTool("human_bytes")?.annotations?.metadata?.codeSha256).toBe(saved.codeSha256);
    const restored = new RuntimeToolForge({ codegen: writer, store: new VersionedFileForgedToolStore(storeFile), forgedToolApproval: policy });
    expect(restored.getRegisteredTool("human_bytes")?.annotations?.metadata?.codeSha256).toBe(saved.codeSha256);
  });

  it("a record keeps the tests it is given: on disk, across a reopen, and in versionsOf beside the digest", () => {
    const storeFile = join(dir, "forged-tools.json");
    new VersionedFileForgedToolStore(storeFile).save([record(V1, [T512, T35])]);
    new VersionedFileForgedToolStore(storeFile).save([record(V2, [T512, T35, T5E9])]);
    const versions = new VersionedFileForgedToolStore(storeFile).versionsOf("human_bytes");
    expect(versions.map((v) => ({ version: v.version, codeSha256: v.codeSha256, tests: v.tests?.map((t) => t.name) }))).toEqual([
      { version: 1, codeSha256: sha(V1), tests: ["512", "3.5e6"] },
      { version: 2, codeSha256: sha(V2), tests: ["512", "3.5e6", "5e9"] }
    ]);
    expect(versions[1]?.tests?.[2]).toEqual(T5E9);
    const onDisk = JSON.parse(readFileSync(storeFile, "utf8")) as { versions: JsonObject[] };
    expect(onDisk.versions[0]?.tests).toEqual([T512, T35]);
  });
});

describe("SW-TOOLS-09: rollback runs the target version's stored tests", () => {
  function threeVersions(): { store: VersionedFileForgedToolStore; storeFile: string } {
    const storeFile = join(dir, "forged-tools.json");
    const store = new VersionedFileForgedToolStore(storeFile);
    store.save([record(V1, [T512, T35, T5E9])]); // v1 fails its own stored 5e9 test
    store.save([record(V2, [T512, T35, T5E9])]); // v2 passes all three
    store.save([record(V3)]); // v3, no tests
    return { store, storeFile };
  }

  it("a stored test of the target fails: refused, the current version and the file are unchanged", () => {
    const { store, storeFile } = threeVersions();
    const before = readFileSync(storeFile, "utf8");
    const result = store.rollback("human_bytes", 1);
    expect(result).toEqual({ record: store.versionsOf("human_bytes")[0], rolledBack: false, tested: true, failedTests: ["5e9"] });
    expect(store.currentOf("human_bytes")?.version).toBe(3);
    expect(readFileSync(storeFile, "utf8")).toBe(before);
    expect(new VersionedFileForgedToolStore(storeFile).currentOf("human_bytes")?.version).toBe(3);
  });

  it("the target's stored tests pass: tested:true, current moves and is saved", () => {
    const { store, storeFile } = threeVersions();
    const result = store.rollback("human_bytes", 2);
    expect(result).toMatchObject({ rolledBack: true, tested: true, failedTests: [] });
    expect(result?.record.version).toBe(2);
    expect(new VersionedFileForgedToolStore(storeFile).currentOf("human_bytes")?.version).toBe(2);
  });

  it("the target has no stored tests: it rolls back and reports tested:false", () => {
    const { store } = threeVersions();
    store.rollback("human_bytes", 2);
    expect(store.rollback("human_bytes", 3)).toMatchObject({ rolledBack: true, tested: false, failedTests: [] });
    expect(store.currentOf("human_bytes")?.version).toBe(3);
  });

  it("a target whose code does not compile fails every stored test", () => {
    const log = new VersionedForgedToolLog();
    log.saveVersion(record("not code at all", [T512]));
    log.saveVersion(record(V2, [T512]));
    expect(log.rollback("human_bytes", 1)).toMatchObject({ rolledBack: false, tested: true, failedTests: ["512"] });
    expect(log.currentOf("human_bytes")?.version).toBe(2);
  });

  it("a sandbox target's tests are not run in this process: tested:false, and its code never runs here", () => {
    const log = new VersionedForgedToolLog();
    const body = "function tool(input) { globalThis.__socF3RollbackRan = true; return { ok: true }; }";
    log.saveVersion(makeForgedToolRecord({ name: "probe", description: "p", code: body, runtime: "sandbox", language: "node", tests: [{ name: "t", input: {}, assertion: "equals", expected: { ok: true } }] }));
    log.saveVersion(makeForgedToolRecord({ name: "probe", description: "p", code: body.replace("ok: true", "ok: false"), runtime: "sandbox", language: "node" }));
    expect(log.rollback("probe", 1)).toMatchObject({ rolledBack: true, tested: false, failedTests: [] });
    expect((globalThis as { __socF3RollbackRan?: boolean }).__socF3RollbackRan).toBeUndefined();
  });

  it("an unknown version is undefined and changes nothing", () => {
    const { store } = threeVersions();
    expect(store.rollback("human_bytes", 9)).toBeUndefined();
    expect(store.rollback("nope", 1)).toBeUndefined();
    expect(store.currentOf("human_bytes")?.version).toBe(3);
  });

  it("rollback reads the shared file first, so a teammate's newer version is kept", () => {
    const storeFile = join(dir, "shared.json");
    const memberA = new VersionedFileForgedToolStore(storeFile);
    memberA.save([record(V1, [T512])]);
    const memberB = new VersionedFileForgedToolStore(storeFile);
    memberB.save([record(V2, [T512])]); // member A has not loaded since
    expect(memberA.rollback("human_bytes", 1)).toMatchObject({ rolledBack: true, tested: true });
    expect(new VersionedFileForgedToolStore(storeFile).versionsOf("human_bytes").map((v) => v.version)).toEqual([1, 2]);
  });
});

describe("the in-process runner rollback uses gives the forge gate's verdict", () => {
  it("equals (key order, float rounding), throws and matches agree with runForgedTest, and async code fails equals", () => {
    const cases: { code: string; test: ForgedTest }[] = [
      { code: "function f(i) { return { b: 2, a: i.x }; }", test: { name: "keys", input: { x: 1 }, assertion: "equals", expected: { a: 1, b: 2 } } },
      { code: "function f(i) { return i.x * 3.18; }", test: { name: "float", input: { x: 3 }, assertion: "equals", expected: 9.54 } },
      { code: "function f(i) { return i.x + 1; }", test: { name: "wrong", input: { x: 1 }, assertion: "equals", expected: 3 } },
      { code: "function f(i) { throw new Error('no'); }", test: { name: "throws", input: {}, assertion: "throws", expected: null } },
      { code: "function f(i) { return 1; }", test: { name: "no throw", input: {}, assertion: "throws", expected: null } },
      { code: "function f(i) { return { z: 1, msg: 'hello world' }; }", test: { name: "matches", input: {}, assertion: "matches", expected: "hello" } },
      { code: "function f(i) { return { z: 1, a: [1, 2] }; }", test: { name: "matches json", input: {}, assertion: "matches", expected: [1, 2] } },
      { code: "function f(i) { return { z: 1, a: [1, 2] }; }", test: { name: "matches object", input: {}, assertion: "matches", expected: { a: [1, 2] } } },
      { code: "function f(i) { return undefined; }", test: { name: "matches undefined", input: {}, assertion: "matches", expected: "x" } },
      { code: "async function f(i) { return 1; }", test: { name: "async", input: {}, assertion: "equals", expected: 1 } }
    ];
    const gate = (impl: (input: JsonObject) => unknown, test: ForgedTest): boolean => {
      try {
        return runForgedTest(impl, test); // the forge's validator catches a throw of the runner as a failure
      } catch {
        return false;
      }
    };
    const verdicts = cases.map(({ code, test }) => {
      const impl = compileImplementation(code)!;
      return [test.name, runForgedTestInProcess(impl, test), gate(impl, test)];
    });
    expect(verdicts).toEqual([
      ["keys", true, true],
      ["float", true, true],
      ["wrong", false, false],
      ["throws", true, true],
      ["no throw", false, false],
      ["matches", true, true],
      ["matches json", true, true],
      ["matches object", false, false], // the needle is the whole object, closing brace included
      ["matches undefined", false, false],
      ["async", false, false]
    ]);
  });
});
