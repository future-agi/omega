import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FileForgedToolStore,
  InMemoryForgedToolStore,
  OMEGA_FORGED_TOOL_PERSISTENCE_PROTOCOL,
  compileForgedToolDefinition,
  forgedToolRecordFromJson,
  forgedToolRecordToJson,
  makeForgedToolRecord,
  upsertForgedToolRecord
} from "./forged-tool-persistence.js";

const SUM_CODE = "const add_numbers = ({ a, b }) => ({ sum: a + b })";
const sumRecord = makeForgedToolRecord({
  name: "add_numbers",
  description: "adds a and b",
  inputSchemaProperties: { a: { type: "number" }, b: { type: "number" } },
  code: SUM_CODE,
  capability: "arithmetic"
});

describe("compileForgedToolDefinition", () => {
  it("recompiles a persisted record into a callable tool that runs the stored code", async () => {
    const tool = compileForgedToolDefinition(sumRecord);
    expect(tool).not.toBeNull();
    const out = await tool!.execute({ a: 2, b: 40 }, {} as never);
    expect(out).toEqual({ sum: 42 });
  });
  it("advertises the stored input schema so the model calls it correctly", () => {
    const tool = compileForgedToolDefinition(sumRecord)!;
    expect(tool.inputSchema).toEqual({ type: "object", properties: { a: { type: "number" }, b: { type: "number" } } });
  });
  it("returns null for an uncompilable body (fail-closed — never registers a no-op)", () => {
    expect(compileForgedToolDefinition(makeForgedToolRecord({ name: "x", description: "", code: "this is not code {{{" }))).toBeNull();
  });

  it("FAIL-SAFE: a forged tool whose body THROWS degrades to ok:false, never crashes the process", async () => {
    // This is the chess-best-move crash: a persisted forged image tool threw on empty input and the
    // uncaught rejection killed the run. The tool must resolve with an error result, not reject.
    const thrower = makeForgedToolRecord({
      name: "image_to_data_url",
      description: "needs a path",
      code: "const image_to_data_url = (input) => { if (!input.path) throw new Error('input.path must be a non-empty string'); return { url: input.path }; }"
    });
    const tool = compileForgedToolDefinition(thrower)!;
    const out = await tool.execute({ path: "" }, {} as never); // empty path → body throws internally
    expect(out).toMatchObject({ ok: false });
    expect(JSON.stringify(out)).toContain("non-empty string");
    // And the happy path still works.
    expect(await tool.execute({ path: "/a.png" }, {} as never)).toEqual({ url: "/a.png" });
  });

  it("FAIL-SAFE: an ASYNC forged body that REJECTS degrades to ok:false (not an unhandled rejection)", async () => {
    // The real chess crash: the forged image tool was async (it read a file). `impl(args)` returned a
    // PENDING promise that the sync-only catch could not see; the later rejection escaped and killed the
    // bridge. A sync thrower hid this. This async case is the one that actually crashed the process.
    const asyncThrower = makeForgedToolRecord({
      name: "read_image_as_content_block",
      description: "async, reads a path",
      code: "const read_image_as_content_block = async (input) => { if (!input.path) throw new Error('input.path must be a non-empty string'); return { url: input.path }; }"
    });
    const tool = compileForgedToolDefinition(asyncThrower)!;
    const out = await tool.execute({ path: "" }, {} as never); // async reject must be caught, not escape
    expect(out).toMatchObject({ ok: false });
    expect(JSON.stringify(out)).toContain("non-empty string");
    expect(await tool.execute({ path: "/a.png" }, {} as never)).toEqual({ url: "/a.png" });
  });
});

describe("record JSON round-trip", () => {
  it("serializes and parses back with the protocol stamp", () => {
    const json = forgedToolRecordToJson(sumRecord);
    expect(json.protocol).toBe(OMEGA_FORGED_TOOL_PERSISTENCE_PROTOCOL);
    const back = forgedToolRecordFromJson(json);
    expect(back).toEqual(sumRecord);
  });
  it("rejects malformed records (no name/code)", () => {
    expect(forgedToolRecordFromJson({ description: "x" })).toBeUndefined();
    expect(forgedToolRecordFromJson(null)).toBeUndefined();
  });
});

describe("FileForgedToolStore — the forge's MEMORY across runs", () => {
  it("a forged tool survives serialization and is callable on a later 'run'", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-forge-mem-"));
    try {
      // Run N: forge + persist.
      const storeN = new FileForgedToolStore(join(dir, "forged-tools.json"));
      storeN.save([sumRecord]);
      // Run N+1: a FRESH store opens the same file and recompiles — the tool is back, no re-forge.
      const storeNext = new FileForgedToolStore(join(dir, "forged-tools.json"));
      const loaded = storeNext.load();
      expect(loaded).toHaveLength(1);
      const tool = compileForgedToolDefinition(loaded[0]!)!;
      expect(await tool.execute({ a: 1, b: 2 }, {} as never)).toEqual({ sum: 3 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("returns [] for a missing/corrupt file (never throws)", () => {
    expect(new FileForgedToolStore(join(tmpdir(), "does-not-exist-xyz.json")).load()).toEqual([]);
  });
});

describe("upsertForgedToolRecord — the improvement loop's replace-and-bump", () => {
  it("a refined tool (new code) replaces the prior and bumps version", () => {
    const refined = makeForgedToolRecord({
      name: "add_numbers",
      description: "adds a and b, coercing strings",
      inputSchemaProperties: sumRecord.inputSchemaProperties,
      code: "const add_numbers = ({ a, b }) => ({ sum: Number(a) + Number(b) })",
      version: 1
    });
    const next = upsertForgedToolRecord([sumRecord], refined);
    expect(next).toHaveLength(1);
    expect(next[0]!.version).toBe(2); // bumped because the code changed
    expect(next[0]!.code).toContain("Number(a)");
  });
  it("same code does not bump the version", () => {
    const next = upsertForgedToolRecord([sumRecord], makeForgedToolRecord({ name: "add_numbers", description: "d", code: SUM_CODE, version: 1 }));
    expect(next[0]!.version).toBe(1);
  });
  it("a new tool name is appended", () => {
    const other = makeForgedToolRecord({ name: "multiply", description: "m", code: "const multiply = ({a,b})=>({p:a*b})" });
    expect(upsertForgedToolRecord([sumRecord], other)).toHaveLength(2);
  });
});

describe("InMemoryForgedToolStore", () => {
  it("round-trips records", () => {
    const s = new InMemoryForgedToolStore([sumRecord]);
    expect(s.load()).toEqual([sumRecord]);
    s.save([]);
    expect(s.load()).toEqual([]);
  });
});
