// SOC-F3 (F-L09-02, SW-TOOLS-18), through the package index as a user meets it: every ForgedToolRecord field
// survives a merge (upsertForgedToolRecord, a versioned save, an in-place update) and a JSON round trip; a tool
// the health pass retired stays retired with VersionedFileForgedToolStore; a re-save of a sandbox tool's code keeps
// it in the sandbox, and a pure repair of it reloads as that pure tool; the versioned file store's saveRecord and
// saveVersion are saved to the file; and the forge never moves a record's successes/failures counters.
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  FileForgedToolStore,
  FileToolHealthStore,
  RuntimeToolForge,
  ToolHealthLedger,
  VersionedFileForgedToolStore,
  VersionedForgedToolLog,
  compileForgedToolDefinition,
  forgedToolRecordFromJson,
  forgedToolRecordToJson,
  makeForgedToolRecord,
  mergeForgedToolRecord,
  upsertForgedToolRecord,
  type ForgedToolRecord,
  type ForgedToolStore,
  type IterativeCodegenPort,
  type JsonObject,
  type Sandbox,
  type SandboxRunCommand
} from "./index.js";

const sha = (code: string): string => createHash("sha256").update(code, "utf8").digest("hex");

/** The top-level keys of `interface ForgedToolRecord`, read from the source (2-space members only). */
function recordInterfaceKeys(): string[] {
  const src = readFileSync(fileURLToPath(new URL("./forged-tool-persistence.ts", import.meta.url)), "utf8");
  const start = src.indexOf("export interface ForgedToolRecord {");
  const body = src.slice(start, src.indexOf("\n}", start));
  return [...body.matchAll(/^ {2}readonly (\w+)\??:/gm)].map((m) => m[1]!);
}

/**
 * How a merge treats each field, prior record + incoming record -> the saved one. A new ForgedToolRecord key
 * makes "the interface and this table list the same keys" fail until it is merged and given a rule here.
 * - incoming: the incoming record's value.
 * - kept: the incoming value when it has one (a counter: when it is not 0), else the prior's.
 * - same-code: with the same code, the incoming value when it has one, else the prior's; with new code, only the
 *   incoming value (tests, retirement and composite steps belong to the code they were written for).
 * - runtime: runtime, language and deps move together with the code: with new code, the incoming spec; with the same
 *   code, the incoming spec when it names a runtime, else the prior's (a re-save that does not name a runtime never
 *   moves a sandbox tool into the process, and a pure repair is saved as the pure tool the forge registered).
 * - derived: computed (the digest from the code; the version by the version rule).
 */
const RULES: Record<string, "incoming" | "kept" | "same-code" | "runtime" | "derived"> = {
  name: "incoming",
  description: "incoming",
  inputSchemaProperties: "incoming",
  code: "incoming",
  codeSha256: "derived",
  runtime: "runtime",
  language: "runtime",
  deps: "runtime",
  capability: "kept",
  version: "derived",
  successes: "kept",
  failures: "kept",
  retired: "same-code",
  updatedAt: "kept",
  composite: "same-code",
  tests: "same-code"
};

const PY_V1 = "def tool(input):\n    # v1\n    return None";
const PY_V2 = "def tool(input):\n    # v2\n    return None";
/** A pure JS body that formats every unit (5e9 -> "4.7 GB"). */
const JS_ALL_UNITS =
  "function human_bytes(input) { const u = ['B','KB','MB','GB','TB','PB']; let b = input.bytes, i = 0; " +
  "while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; } return { text: b.toFixed(1) + ' ' + u[i] }; }";
const T_3_5E6 = { name: "3.5e6", input: { bytes: 3500000 }, assertion: "equals", expected: { text: "3.3 MB" } } as const;
const T_5E9 = { name: "5e9", input: { bytes: 5e9 }, assertion: "equals", expected: { text: "4.7 GB" } } as const;

/** A record with every field set. */
const FULL: ForgedToolRecord = makeForgedToolRecord({
  name: "human_bytes",
  description: "Format a byte count.",
  inputSchemaProperties: { bytes: { type: "number" } },
  code: PY_V1,
  runtime: "sandbox",
  language: "python",
  deps: ["humanize"],
  capability: "format byte counts",
  version: 3,
  successes: 4,
  failures: 2,
  retired: true,
  updatedAt: "2026-10-24T00:00:00.000Z",
  composite: { steps: [{ tool: "lookup", argsFrom: "input" }] },
  tests: [{ name: "512", input: { bytes: 512 }, assertion: "equals", expected: { text: "512.0 B" } }]
});

/** A second full record: every field different from FULL, and new code. */
const FULL2: ForgedToolRecord = makeForgedToolRecord({
  name: "human_bytes",
  description: "Format a byte count, up to PB.",
  inputSchemaProperties: { bytes: { type: "integer" } },
  code: PY_V2,
  runtime: "sandbox",
  language: "node",
  deps: ["pretty-bytes"],
  capability: "format byte counts up to PB",
  version: 1,
  successes: 9,
  failures: 1,
  retired: false,
  updatedAt: "2026-10-24T01:00:00.000Z",
  composite: { steps: [{ tool: "lookup", argsFrom: "input" }, { tool: "fmt", argsFrom: "previous" }] },
  tests: [{ name: "5e9", input: { bytes: 5e9 }, assertion: "equals", expected: { text: "4.7 GB" } }]
});

const isSet = (v: unknown): boolean => v !== undefined && v !== 0;

/** Checks `out` against RULES, for every key the interface declares. */
function expectMerged(out: ForgedToolRecord, prior: ForgedToolRecord, incoming: ForgedToolRecord, label: string): void {
  const sameCode = incoming.code === prior.code;
  const runtimeFrom = sameCode && incoming.runtime === undefined ? prior : incoming;
  const o = out as unknown as Record<string, unknown>;
  const p = prior as unknown as Record<string, unknown>;
  const i = incoming as unknown as Record<string, unknown>;
  for (const key of recordInterfaceKeys()) {
    const rule = RULES[key];
    expect(rule, `${label}: ${key} has a merge rule`).toBeDefined();
    if (rule === "derived") continue;
    const want =
      rule === "incoming" ? i[key]
        : rule === "kept" ? (isSet(i[key]) ? i[key] : p[key])
          : rule === "same-code" ? (sameCode ? i[key] ?? p[key] : i[key])
            : (runtimeFrom as unknown as Record<string, unknown>)[key];
    expect(o[key], `${label}: ${key} (${rule})`).toEqual(want);
  }
  expect(out.codeSha256, `${label}: codeSha256 is the digest of the saved code`).toBe(sha(out.code));
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omega-forged-merge-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("F-L09-02: one merge keeps every ForgedToolRecord field", () => {
  it("the interface, the merge rules and the full fixture list the same keys", () => {
    const keys = recordInterfaceKeys();
    expect(keys.length).toBeGreaterThan(10);
    expect([...keys].sort(), "every ForgedToolRecord key has a merge rule").toEqual(Object.keys(RULES).sort());
    expect(Object.keys(FULL).sort(), "the full fixture sets every key").toEqual([...keys].sort());
    expect(Object.keys(FULL2).sort()).toEqual([...keys].sort());
  });

  it("upsertForgedToolRecord: the same code, sent with only its required fields, keeps every other field", () => {
    const bare = makeForgedToolRecord({ name: FULL.name, description: "renamed", code: FULL.code });
    const [out] = upsertForgedToolRecord([FULL], bare);
    expectMerged(out!, FULL, bare, "same code, bare");
    expect(out!.version).toBe(3); // same code: no bump
    expect(out!.retired).toBe(true);
    expect(out!.runtime).toBe("sandbox");
    expect(out!.tests).toEqual(FULL.tests);
  });

  it("upsertForgedToolRecord: new code takes the incoming code's fields and keeps the rest", () => {
    const bare = makeForgedToolRecord({ name: FULL.name, description: "v2", code: PY_V2 });
    const [out] = upsertForgedToolRecord([FULL], bare);
    expectMerged(out!, FULL, bare, "new code, bare");
    expect(out!.version).toBe(4);
    expect(out!.retired).toBeUndefined(); // a re-forge clears retirement
    expect(out!.tests).toBeUndefined(); // the old code's tests are not the new code's
    expect([out!.runtime, out!.language, out!.deps]).toEqual([undefined, undefined, undefined]); // the runtime it names: none
    const [full] = upsertForgedToolRecord([FULL], FULL2);
    expectMerged(full!, FULL, FULL2, "new code, full");
  });

  it("with the same code, only a save that names runtime \"pure\" moves a sandbox tool into the process", () => {
    const samePure = makeForgedToolRecord({ name: FULL.name, description: "pure now", code: FULL.code, runtime: "pure" });
    const [same] = upsertForgedToolRecord([FULL], samePure);
    expectMerged(same!, FULL, samePure, "same code, explicit pure");
    expect([same!.runtime, same!.language, same!.deps]).toEqual(["pure", undefined, undefined]);
    const pure = makeForgedToolRecord({ name: FULL.name, description: "pure now", code: "function tool(input) { return { n: input.bytes }; }", runtime: "pure" });
    const [out] = upsertForgedToolRecord([FULL], pure);
    expectMerged(out!, FULL, pure, "new code, explicit pure");
    expect([out!.runtime, out!.language, out!.deps]).toEqual(["pure", undefined, undefined]);
  });

  it("mergeForgedToolRecord is the one merge: upsert, a versioned save and an in-place update agree with it", () => {
    const bare = makeForgedToolRecord({ name: FULL.name, description: "v2", code: PY_V2 });
    expect(mergeForgedToolRecord(FULL, bare)).toEqual(upsertForgedToolRecord([FULL], bare)[0]);
    expect(mergeForgedToolRecord(undefined, bare)).toEqual(bare);
    expect(mergeForgedToolRecord(FULL, bare, 7).version).toBe(7);
    const stale = { ...FULL, code: PY_V2 }; // FULL's digest, with new code
    expect(upsertForgedToolRecord([], stale)[0]!.codeSha256, "a new record's digest is its code's").toBe(sha(PY_V2));

    const log = new VersionedForgedToolLog();
    log.saveVersion(FULL);
    log.saveVersion(bare);
    const [v1, v2] = log.versionsOf(FULL.name);
    expect(v1).toEqual({ ...FULL, version: 1 });
    expectMerged(v2!, v1!, bare, "saveVersion");
    expect(v2).toEqual(mergeForgedToolRecord(v1, bare, 2));
  });

  it("the merge's TSDoc does not claim that every field the incoming record leaves out is kept", () => {
    const read = (file: string): string => readFileSync(fileURLToPath(new URL(file, import.meta.url)), "utf8");
    const flat = (doc: string): string => doc.replace(/\s*\n\s*\*\s*/g, " ");
    const docBefore = (src: string, marker: string): string => {
      const head = src.slice(0, src.indexOf(marker));
      return flat(head.slice(head.lastIndexOf("/**")));
    };
    const persistence = read("./forged-tool-persistence.ts");
    const versioning = read("./forged-tool-versioning.ts");
    const upsertDoc = docBefore(persistence, "export function upsertForgedToolRecord(");
    expect(upsertDoc).not.toMatch(/keeps every field/);
    expect(upsertDoc, "new code or a named runtime brings its own runtime fields").toMatch(/`runtime`, `language` and `deps` \(new code or a named runtime\)/);
    expect(upsertDoc, "new code brings its own tests, retirement and steps").toMatch(/tests, `retired` and composite steps \(new code\)/);
    const header = flat(versioning.slice(0, versioning.indexOf("*/")));
    for (const doc of [docBefore(persistence, "export function mergeForgedToolRecord("), header, docBefore(versioning, "saveVersion(record: ForgedToolRecord): number {")]) {
      expect(doc).not.toMatch(/no field is dropped|a field it leaves out is kept/);
    }
  });
});

describe("F-L09-02: VersionedFileForgedToolStore keeps metadata, retirement and the sandbox runtime", () => {
  it("every field of a saved version is on disk and survives a reopen", () => {
    const path = join(dir, "versioned.json");
    new VersionedFileForgedToolStore(path).save([FULL]);
    const reopened = new VersionedFileForgedToolStore(path);
    expect(reopened.load()).toEqual([{ ...FULL, version: 1 }]);
    const onDisk = JSON.parse(readFileSync(path, "utf8")).versions[0] as JsonObject;
    expect(Object.keys(onDisk).sort()).toEqual(["protocol", ...recordInterfaceKeys()].sort());
  });

  it("a metadata-only change (retired, counters) updates the current version in place", () => {
    const path = join(dir, "versioned.json");
    const store = new VersionedFileForgedToolStore(path);
    const v1 = makeForgedToolRecord({ name: "ratio", description: "part / whole", code: "function ratio(i) { return { r: i.p / i.w }; }" });
    store.save([v1]);
    store.save([{ ...v1, retired: true }]);
    store.save([{ ...v1, successes: 3, failures: 1 }]);
    const reopened = new VersionedFileForgedToolStore(path);
    expect(reopened.versionsOf("ratio").map((r) => r.version)).toEqual([1]);
    expect(reopened.currentOf("ratio")).toMatchObject({ version: 1, retired: true, successes: 3, failures: 1 });
    store.save([{ ...v1, retired: false }]);
    expect(new VersionedFileForgedToolStore(path).currentOf("ratio")?.retired).toBe(false); // reversible
  });

  it("evolve-e2: a tool the health pass retires is not registered by the next process's forge", async () => {
    const V1 = "function human_bytes(input) { const b = input.bytes; if (b < 1024 ** 3) return { text: (b / 1024 / 1024).toFixed(1) + ' MB' }; return null; }";
    const writer: IterativeCodegenPort = {
      generate: () => ({
        code: V1,
        description: "Format a byte count for people.",
        tests: [{ name: "3.5e6", input: { bytes: 3500000 }, assertion: "equals", expected: { text: "3.3 MB" } }],
        inputSchema: { bytes: { type: "number" } }
      })
    };
    const storeFile = join(dir, "forged-tools.json");
    const health = new ToolHealthLedger(new FileToolHealthStore(join(dir, "tool-health.json")));
    const forge = new RuntimeToolForge({ codegen: writer, store: new VersionedFileForgedToolStore(storeFile), health, selfHeal: true, unhealthyMinCalls: 3, maxRepairAttempts: 0 });
    expect((await forge.forge({ capability: "human_bytes", reason: "Report log sizes.", turn: 1 })).adopted).toBe(true);
    for (const bytes of [5e9, 8e9, 2e12]) await forge.getRegisteredTool("human_bytes")!.execute({ bytes }, {} as never);
    expect((await forge.runHealthPass()).retired).toEqual(["human_bytes"]);
    expect(forge.getRegisteredTool("human_bytes")).toBeUndefined();

    const state = JSON.parse(readFileSync(storeFile, "utf8")) as { versions: JsonObject[]; current: JsonObject };
    expect(state.versions).toHaveLength(1); // retirement is not a new version
    expect(state.versions[0]?.retired).toBe(true);
    const next = new RuntimeToolForge({ codegen: writer, store: new VersionedFileForgedToolStore(storeFile) });
    expect(next.registeredTools().map((t) => t.name)).toEqual([]);
  });

  it("a python sandbox tool saved and re-forged through the versioned store is restored into the sandbox, never compiled here", async () => {
    const { sandbox, runs } = pythonSandbox();
    const storeFile = join(dir, "forged-tools.json");
    let replies = 0;
    const writer: IterativeCodegenPort = {
      generate: () => {
        replies += 1;
        return {
          code: replies === 1 ? PY_V1 : PY_V2,
          description: "Format a byte count for people.",
          tests: [{ name: "3.5e6", input: { bytes: 3500000 }, assertion: "equals", expected: { text: "3.3 MB" } }],
          inputSchema: { bytes: { type: "number" } },
          runtime: "sandbox",
          language: "python"
        };
      }
    };
    const health = new ToolHealthLedger();
    const forge = new RuntimeToolForge({ codegen: writer, store: new VersionedFileForgedToolStore(storeFile), health, sandbox, selfHeal: true, unhealthyMinCalls: 3 });
    expect((await forge.forge({ capability: "human_bytes", reason: "Report log sizes.", turn: 1 })).adopted).toBe(true);
    for (const bytes of [5e9, 8e9, 2e12]) await forge.getRegisteredTool("human_bytes")!.execute({ bytes }, {} as never);
    expect((await forge.runHealthPass()).repaired).toEqual(["human_bytes"]); // the re-forge: v2

    const versions = new VersionedFileForgedToolStore(storeFile).versionsOf("human_bytes");
    expect(versions.map((v) => [v.version, v.runtime, v.language])).toEqual([[1, "sandbox", "python"], [2, "sandbox", "python"]]);
    const next = new RuntimeToolForge({ codegen: writer, store: new VersionedFileForgedToolStore(storeFile), sandbox });
    runs.length = 0;
    expect(await next.getRegisteredTool("human_bytes")?.execute({ bytes: 5e9 }, {} as never)).toEqual({ text: "4.7 GB" });
    expect(runs).toEqual(["v2"]); // it ran in the sandbox
    const noSandbox = new RuntimeToolForge({ codegen: writer, store: new VersionedFileForgedToolStore(storeFile) });
    expect(noSandbox.registeredTools().map((t) => t.name)).toEqual([]); // without a sandbox: not registered
  });

  it("a re-save of a sandbox tool's code without its runtime fields keeps it in the sandbox; new code takes the runtime it names", () => {
    const NODE_BODY = "function tool(input) { globalThis.__socF3Ran = true; return { where: typeof process }; }";
    const sandboxed = makeForgedToolRecord({ name: "count", description: "Count.", code: NODE_BODY, runtime: "sandbox", language: "node", deps: ["lodash"] });
    const path = join(dir, "versioned.json");
    const store = new VersionedFileForgedToolStore(path);
    store.save([sandboxed]);
    store.save([makeForgedToolRecord({ name: "count", description: "Count.", code: NODE_BODY })]); // same code, no runtime
    const v1 = new VersionedFileForgedToolStore(path).currentOf("count")!;
    expect([v1.version, v1.runtime, v1.language, v1.deps]).toEqual([1, "sandbox", "node", ["lodash"]]);
    expect(compileForgedToolDefinition(v1), "v1 compiles only with a sandbox").toBeNull();

    const V2 = NODE_BODY.replace("typeof process", "typeof process, v: 2");
    store.save([makeForgedToolRecord({ name: "count", description: "Count v2.", code: V2, runtime: "sandbox", language: "node" })]);
    store.save([makeForgedToolRecord({ name: "count", description: "Count v3.", code: "function tool(input) { return { n: 3 }; }" })]);
    const [, v2, v3] = new VersionedFileForgedToolStore(path).versionsOf("count");
    expect([v2!.version, v2!.runtime, v2!.language, v2!.deps]).toEqual([2, "sandbox", "node", undefined]); // a sandbox repair
    expect(compileForgedToolDefinition(v2!), "v2 compiles only with a sandbox").toBeNull();
    expect([v3!.version, v3!.runtime, v3!.language, v3!.deps]).toEqual([3, undefined, undefined, undefined]); // a pure repair
    expect(compileForgedToolDefinition(v3!), "v3 is a pure tool").not.toBeNull();
    expect((globalThis as { __socF3Ran?: boolean }).__socF3Ran).toBeUndefined();
  });

  for (const kind of ["FileForgedToolStore", "VersionedFileForgedToolStore"] as const) {
    it(`${kind}: a python sandbox tool repaired by a pure reply reloads as that pure tool, with or without a sandbox`, async () => {
      const { sandbox, runs } = pythonSandbox();
      const storeFile = join(dir, "forged-tools.json");
      const open = (): ForgedToolStore => (kind === "FileForgedToolStore" ? new FileForgedToolStore(storeFile) : new VersionedFileForgedToolStore(storeFile));
      let replies = 0;
      const writer: IterativeCodegenPort = {
        generate: () => {
          replies += 1;
          return replies === 1
            ? { code: PY_V1, description: "Format a byte count.", tests: [T_3_5E6], inputSchema: { bytes: { type: "number" } }, runtime: "sandbox", language: "python" }
            : { code: JS_ALL_UNITS, description: "Format a byte count.", tests: [T_5E9], inputSchema: { bytes: { type: "number" } } }; // pure
        }
      };
      const forge = new RuntimeToolForge({ codegen: writer, store: open(), health: new ToolHealthLedger(), sandbox, selfHeal: true, unhealthyMinCalls: 3 });
      expect((await forge.forge({ capability: "human_bytes", reason: "Report log sizes.", turn: 1 })).adopted).toBe(true);
      for (const bytes of [5e9, 8e9, 2e12]) await forge.getRegisteredTool("human_bytes")!.execute({ bytes }, {} as never);
      expect((await forge.runHealthPass()).repaired).toEqual(["human_bytes"]);
      expect(await forge.getRegisteredTool("human_bytes")!.execute({ bytes: 5e9 }, {} as never)).toEqual({ text: "4.7 GB" });

      runs.length = 0;
      const next = new RuntimeToolForge({ codegen: writer, store: open(), sandbox });
      expect(await next.getRegisteredTool("human_bytes")?.execute({ bytes: 5e9 }, {} as never)).toEqual({ text: "4.7 GB" });
      expect(runs, "the pure body is not handed to python3").toEqual([]);
      const noSandbox = new RuntimeToolForge({ codegen: writer, store: open() });
      expect(await noSandbox.getRegisteredTool("human_bytes")?.execute({ bytes: 5e9 }, {} as never)).toEqual({ text: "4.7 GB" });
      const saved = open().load().find((r) => r.name === "human_bytes")!;
      expect([saved.code, saved.runtime, saved.language, saved.deps]).toEqual([JS_ALL_UNITS, undefined, undefined, undefined]);
    });
  }

  it("saveRecord and saveVersion on the file store re-read the shared file and write it", () => {
    const path = join(dir, "versioned.json");
    const store = new VersionedFileForgedToolStore(path);
    const v1 = makeForgedToolRecord({ name: "ratio", description: "part / whole", code: "function ratio(i) { return { r: i.p / i.w }; }" });
    store.save([v1]);
    expect(store.saveRecord({ ...v1, retired: true })).toBe(1); // same code: in place
    expect(store.load().map((r) => r.retired), "load re-reads the file, and the change is on it").toEqual([true]);
    expect(new VersionedFileForgedToolStore(path).currentOf("ratio")?.retired).toBe(true);

    const teammate = new VersionedFileForgedToolStore(path);
    teammate.saveRecord(makeForgedToolRecord({ name: "other", description: "A teammate's tool.", code: "function other() { return { ok: true }; }" }));
    expect(store.saveVersion({ ...v1, description: "again" })).toBe(2); // it re-reads first: the teammate's tool stays
    const reopened = new VersionedFileForgedToolStore(path);
    expect(reopened.versionsOf("ratio").map((r) => [r.version, r.description, r.retired])).toEqual([[1, "part / whole", true], [2, "again", true]]);
    expect(reopened.load().map((r) => r.name).sort()).toEqual(["other", "ratio"]);
  });

  it("save of a batch keeps an in-place change made before a new version in the same batch", () => {
    const path = join(dir, "batch.json");
    const a = makeForgedToolRecord({ name: "a", description: "A", code: "function a() { return { a: 1 }; }" });
    const b = makeForgedToolRecord({ name: "b", description: "B", code: "function b() { return { b: 1 }; }" });
    new VersionedFileForgedToolStore(path).save([a, b]);
    new VersionedFileForgedToolStore(path).save([{ ...a, retired: true }, { ...b, code: "function b() { return { b: 2 }; }" }]);
    const reopened = new VersionedFileForgedToolStore(path);
    expect(reopened.currentOf("a")?.retired, "a's retirement, saved in place before b's new version").toBe(true);
    expect(reopened.versionsOf("b").map((r) => r.version)).toEqual([1, 2]);
  });
});

describe("F-L09-02: a JSON round trip keeps every field (property test)", () => {
  /** Deterministic PRNG (mulberry32), so a failure reproduces. */
  function rng(seed: number): () => number {
    let a = seed;
    return () => {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function randomRecord(next: () => number, n: number): ForgedToolRecord {
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!;
    const maybe = (): boolean => next() < 0.5;
    const runtime = pick([undefined, "pure", "sandbox"] as const);
    return makeForgedToolRecord({
      name: `tool_${n}`,
      description: pick(["Formats bytes.", "Ünïcode ✓ description", "line\nbreak"]),
      inputSchemaProperties: maybe() ? { bytes: { type: "number" }, unit: { type: "string", enum: ["B", "KB"] } } : {},
      code: `function tool_${n}(input) { return { n: ${n}, s: "${pick(["a", "é", "\\u2713"])}" }; }`,
      ...(runtime !== undefined ? { runtime } : {}),
      ...(maybe() ? { language: pick(["python", "node"] as const) } : {}),
      ...(maybe() ? { deps: pick([["requests"], ["a", "b"]]) } : {}),
      ...(maybe() ? { capability: `capability ${n}` } : {}),
      version: 1 + Math.floor(next() * 5),
      successes: Math.floor(next() * 4),
      failures: Math.floor(next() * 4),
      ...(maybe() ? { retired: maybe() } : {}),
      ...(maybe() ? { updatedAt: `2026-10-${10 + Math.floor(next() * 15)}T00:00:00.000Z` } : {}),
      ...(maybe() ? { composite: { steps: [{ tool: "a", argsFrom: pick(["input", "previous"] as const) }] } } : {}),
      ...(maybe()
        ? { tests: [{ name: "t", input: { bytes: n }, assertion: pick(["equals", "throws", "matches"] as const), expected: pick([null, 1, "x", { text: "1 B" }, [1, 2]]) }] }
        : {})
    });
  }

  it("200 random records: toJson -> JSON text -> fromJson, FileForgedToolStore and VersionedFileForgedToolStore give the record back", () => {
    const next = rng(20261024);
    const records = Array.from({ length: 200 }, (_, n) => randomRecord(next, n));
    for (const record of records) {
      const back = forgedToolRecordFromJson(JSON.parse(JSON.stringify(forgedToolRecordToJson(record))));
      expect(back, record.name).toEqual(record);
      expect(back!.codeSha256).toBe(sha(record.code));
    }
    const plain = new FileForgedToolStore(join(dir, "plain.json"));
    plain.save(records);
    expect(new FileForgedToolStore(join(dir, "plain.json")).load()).toEqual(records);
    const versioned = new VersionedFileForgedToolStore(join(dir, "versioned.json"));
    versioned.save(records);
    expect(new VersionedFileForgedToolStore(join(dir, "versioned.json")).load()).toEqual(records.map((r) => ({ ...r, version: 1 })));
  });

  it("a stored digest is never trusted: it is computed again from the code on load", () => {
    const json = { ...forgedToolRecordToJson(FULL), codeSha256: "0".repeat(64) };
    expect(forgedToolRecordFromJson(json)?.codeSha256).toBe(sha(FULL.code));
    expect(forgedToolRecordToJson({ ...FULL, code: PY_V2 }).codeSha256).toBe(sha(PY_V2));
  });
});

describe("SW-TOOLS-18: the forge never moves successes/failures; the TSDoc says so", () => {
  it("the counters' TSDoc no longer claims they drive refinement", () => {
    const src = readFileSync(fileURLToPath(new URL("./forged-tool-persistence.ts", import.meta.url)), "utf8");
    const iface = src.slice(src.indexOf("export interface ForgedToolRecord {"));
    const doc = iface.slice(0, iface.indexOf("readonly successes"));
    const counterDoc = doc.slice(doc.lastIndexOf("/**"));
    expect(counterDoc).not.toMatch(/drive|refine/i);
    expect(counterDoc).toMatch(/never changes them/);
    expect(src.slice(0, src.indexOf("*/"))).not.toMatch(/counters so the improvement loop can refine/);
  });

  it("calls and a repair leave a record's counters as the caller saved them; health counts the calls", async () => {
    const V1 = "function human_bytes(input) { const b = input.bytes; if (b < 1024 ** 3) return { text: (b / 1024 / 1024).toFixed(1) + ' MB' }; return null; }";
    const V2 = "function human_bytes(input) { const u = ['B','KB','MB','GB','TB']; let b = input.bytes, i = 0; while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; } return { text: b.toFixed(1) + ' ' + u[i] }; }";
    const storeFile = join(dir, "forged-tools.json");
    const store = new VersionedFileForgedToolStore(storeFile);
    store.save([makeForgedToolRecord({ name: "human_bytes", description: "Format bytes.", inputSchemaProperties: { bytes: { type: "number" } }, code: V1, successes: 4, failures: 2 })]);
    const writer: IterativeCodegenPort = {
      generate: () => ({ code: V2, description: "Format bytes.", tests: [{ name: "5e9", input: { bytes: 5e9 }, assertion: "equals", expected: { text: "4.7 GB" } }], inputSchema: { bytes: { type: "number" } } })
    };
    const health = new ToolHealthLedger();
    const forge = new RuntimeToolForge({ codegen: writer, store, health, selfHeal: true, unhealthyMinCalls: 3 });
    for (const bytes of [512, 3.5e6, 5e9, 8e9, 2e12]) await forge.getRegisteredTool("human_bytes")!.execute({ bytes }, {} as never);
    expect((await forge.runHealthPass()).repaired).toEqual(["human_bytes"]);
    expect(health.get("human_bytes")).toMatchObject({ calls: 5, emptyCalls: 3 });
    const versions = new VersionedFileForgedToolStore(storeFile).versionsOf("human_bytes");
    expect(versions.map((v) => [v.version, v.successes, v.failures])).toEqual([[1, 4, 2], [2, 4, 2]]);
  });
});

/** A sandbox that runs the python body of the tests above (v1 returns null above 1 GB, v2 formats every unit) and fails a JS body. */
function pythonSandbox(): { sandbox: Sandbox; runs: string[] } {
  const files = new Map<string, string>();
  const runs: string[] = [];
  const format = (bytes: number, all: boolean): JsonObject | null => {
    const units = all ? ["B", "KB", "MB", "GB", "TB", "PB"] : ["B", "KB", "MB"];
    let b = bytes;
    let i = 0;
    while (b >= 1024 && i < units.length - 1) {
      b /= 1024;
      i += 1;
    }
    return b >= 1024 ? null : { text: `${b.toFixed(1)} ${units[i]}` };
  };
  const sandbox: Sandbox = {
    mode: "local",
    async run(cmd: SandboxRunCommand) {
      const script = files.get((cmd.args ?? [])[0] ?? "") ?? "";
      if (/\bfunction \w+\(/.test(script)) {
        runs.push("js");
        return { exitCode: 1, stdout: "", stderr: "SyntaxError: invalid syntax", timedOut: false }; // python3 on a JS body
      }
      const v2 = script.includes("# v2");
      runs.push(v2 ? "v2" : "v1");
      const input = JSON.parse(cmd.env?.["OMEGA_FORGE_INPUT"] ?? "{}") as { bytes: number };
      return { exitCode: 0, stdout: `\n${JSON.stringify(format(input.bytes, v2))}`, stderr: "", timedOut: false };
    },
    async writeFile(path: string, content: string) {
      files.set(path, content);
    },
    async readFile() {
      throw new Error("not used");
    },
    async listFiles() {
      return [];
    }
  } as Sandbox;
  return { sandbox, runs };
}
