/**
 * A forged tool's failing call fails (SW-TOOLS-07): a body that throws, or returns `{ ok: false, ... }` or
 * `{ error: ... }`, gives a `ToolResult` with `ok: false`, is recorded in the health ledger as an error, and is seen by
 * tool learning (`toolSkill`) as a failure. The next run's offer says how often the tool failed.
 *
 * Before (8b6271a28): the forge caught a body's throw and returned `{ ok: false, error }` as the tool's content, so the
 * registry reported the call `ok: true`; a body that returned `{ ok: false }` was also recorded as an ok call. In the
 * society probe's learn-l3 scenario three calls of a saved `parse_duration` that throws "unsupported unit" were three
 * successes for `toolSkill` (mastery 0.80, "3 ok / 0 failed", a recipe that said to call it), and the next run offered
 * the tool with no warning.
 *
 * Scripted model (`functionModel`) through the public SDK; the store and the health ledger are files in a temp dir.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FileToolHealthStore,
  ForgedToolCallError,
  InMemoryForgedToolStore,
  RuntimeToolForge,
  RuntimeToolSkill,
  ToolHealthLedger,
  VersionedFileForgedToolStore,
  makeForgedToolRecord,
  runAgent,
  type JsonObject,
  type ModelRequest,
  type ToolExecutionContext
} from "./index.js";
import { functionModel } from "./testing.js";

const THROWS = "function parse_duration(input) { throw new Error('unsupported unit: ' + input.text); }";
const RETURNS_NOT_OK = "function parse_duration(input) { return { ok: false, error: 'unsupported unit' }; }";
const RETURNS_ERROR = "function parse_duration(input) { return { error: 'unsupported unit: ' + input.text }; }";
const REJECTS = "async function parse_duration(input) { await null; throw new Error('unsupported unit: ' + input.text); }";
const WORKS = "function parse_duration(input) { const m = /^(\\d+)h(?:(\\d+)m)?$/.exec(input.text); if (!m) throw new Error('unsupported unit: ' + input.text); return { seconds: Number(m[1]) * 3600 + Number(m[2] ?? 0) * 60, error: null }; }";

const record = (code: string) =>
  makeForgedToolRecord({ name: "parse_duration", description: "Parse a duration like '1h30m' into seconds.", inputSchemaProperties: { text: { type: "string" } }, code, capability: "parse a duration" });
const offered = (request: ModelRequest | undefined) => request?.tools ?? [];

/** The agent calls an offered parse_duration `times` times, then answers. */
function caller(times: number, text: string) {
  return functionModel({
    id: "scripted-agent",
    respond: (request) => {
      const made = request.messages.filter((m) => m.role === "assistant").flatMap((m) => m.toolCalls ?? []).length;
      return offered(request).some((tool) => tool.name === "parse_duration") && made < times
        ? { toolCalls: [{ id: `p${made}`, name: "parse_duration", arguments: { text } }] }
        : "done";
    }
  });
}
/** The agent lists the forge's tools itself, so they are offered from request 1 whatever the runtime's own offer does. */
const specFor = (forge: RuntimeToolForge) => ({ id: "timer", name: "Timer", instructions: "Use a tool.", model: "scripted-agent", tools: forge.registeredTools() });
const codegen = { generate: () => null as never };

const dirs: string[] = [];
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "omega-soc-f1-outcome-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("learn-l3: a saved tool that fails on every call", () => {
  it("3 failing calls are ok:false, 3 health errors and 3 toolSkill failures; run 2's offer says the tool failed", async () => {
    const dir = tempDir();
    const storeFile = join(dir, "forged-tools.json");
    const healthFile = join(dir, "tool-health.json");
    new VersionedFileForgedToolStore(storeFile).save([record(THROWS)]);
    const skill = new RuntimeToolSkill({ minObservationsForHint: 2 });
    const forge1 = new RuntimeToolForge({ codegen, store: new VersionedFileForgedToolStore(storeFile), health: new ToolHealthLedger(new FileToolHealthStore(healthFile)) });
    const run1 = await runAgent(specFor(forge1), "How many seconds is 1h30m?", { providers: [caller(3, "1h30m")], toolForgeEngine: forge1, toolSkill: skill });
    expect(run1.toolResults.map((r) => [r.name, r.ok])).toEqual([["parse_duration", false], ["parse_duration", false], ["parse_duration", false]]);
    expect(run1.toolResults[0]!.error).toContain("unsupported unit: 1h30m");
    const learned = skill.summary().tools.find((t) => t.tool === "parse_duration")!;
    expect({ successes: learned.successes, failures: learned.failures }).toEqual({ successes: 0, failures: 3 });
    expect(learned.mastery).toBeLessThan(0.5);
    expect(new ToolHealthLedger(new FileToolHealthStore(healthFile)).get("parse_duration")).toMatchObject({ calls: 3, errorCalls: 3 });

    // Run 2: a new forge on the same files offers the tool with its failure count in the description.
    const model2 = caller(1, "2h");
    const forge2 = new RuntimeToolForge({ codegen, store: new VersionedFileForgedToolStore(storeFile), health: new ToolHealthLedger(new FileToolHealthStore(healthFile)) });
    await runAgent(specFor(forge2), "How many seconds is 2h?", { providers: [model2], toolForgeEngine: forge2 });
    const tool = offered(model2.requests[0]).find((t) => t.name === "parse_duration");
    expect(tool?.description).toContain("failed");
    expect(tool?.description).toContain("3 of 3 recorded calls failed");
  });

  it.each([
    ["returns { ok: false, error }", RETURNS_NOT_OK, "unsupported unit"],
    ["returns { error }", RETURNS_ERROR, "unsupported unit: 1h30m"],
    ["an async body that rejects", REJECTS, "unsupported unit: 1h30m"]
  ])("a body that %s: the call is ok:false with the error, and the health ledger records an error", async (_label, code, error) => {
    const health = new ToolHealthLedger();
    const forge = new RuntimeToolForge({ codegen, store: new InMemoryForgedToolStore([record(code)]), health });
    const out = await runAgent(specFor(forge), "1h30m?", { providers: [caller(1, "1h30m")], toolForgeEngine: forge });
    expect(out.content).toBe("done"); // the run went on to its answer; nothing crashed
    expect(out.toolResults[0]).toMatchObject({ name: "parse_duration", ok: false });
    expect(out.toolResults[0]!.error).toContain(error);
    expect(health.get("parse_duration")).toMatchObject({ calls: 1, errorCalls: 1 });
  });

  it("control: a body that returns a value (with error: null) is an ok call, recorded ok", async () => {
    const health = new ToolHealthLedger();
    const forge = new RuntimeToolForge({ codegen, store: new InMemoryForgedToolStore([record(WORKS)]), health });
    const out = await runAgent(specFor(forge), "1h30m?", { providers: [caller(1, "1h30m")], toolForgeEngine: forge });
    expect(out.toolResults[0]).toMatchObject({ name: "parse_duration", ok: true, content: { seconds: 5400, error: null } });
    expect(health.get("parse_duration")).toMatchObject({ calls: 1, errorCalls: 0, emptyCalls: 0 });
  });
});

describe("the forged tool's execute rejects with a typed ForgedToolCallError", () => {
  const ctx = {} as ToolExecutionContext;

  it("a restored tool and a tool adopted this run both reject with the tool's name and the body's failure", async () => {
    const restored = new RuntimeToolForge({ codegen, store: new InMemoryForgedToolStore([record(THROWS)]) }).getRegisteredTool("parse_duration")!;
    const failure = await Promise.resolve(restored.execute({ text: "1h30m" }, ctx)).then(() => undefined, (error: unknown) => error);
    expect(failure).toBeInstanceOf(ForgedToolCallError);
    expect(failure).toMatchObject({ name: "ForgedToolCallError", toolName: "parse_duration", failure: "unsupported unit: 1h30m" });

    const adopting = new RuntimeToolForge({
      codegen: {
        generate: () => ({
          code: "function halve(input) { if (input.n % 2 !== 0) return { ok: false, error: 'odd' }; return { half: input.n / 2 }; }",
          description: "Halve an even number.",
          tests: [{ name: "four", input: { n: 4 }, assertion: "equals", expected: { half: 2 } }, { name: "ten", input: { n: 10 }, assertion: "equals", expected: { half: 5 } }],
          inputSchema: { n: { type: "number" } }
        })
      }
    });
    expect((await adopting.forge({ capability: "halve", reason: "r", turn: 1 })).adopted).toBe(true);
    const adopted = adopting.getRegisteredTool("halve")!;
    expect(await adopted.execute({ n: 8 } as JsonObject, ctx)).toEqual({ half: 4 });
    await expect(adopted.execute({ n: 3 } as JsonObject, ctx)).rejects.toMatchObject({ name: "ForgedToolCallError", toolName: "halve", failure: "odd" });
  });
});
