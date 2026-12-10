/**
 * `RuntimeToolForge({ sandbox, pureBodiesInSandbox: true })`: a pure forged JS body (the default codegen
 * output) is tested and run as a `node` subprocess in an env-scrubbed sandbox, so it cannot read this
 * process's environment. Keyless and offline: the codegen is a stub, the "secret" is a sentinel value.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RuntimeToolForge } from "./runtime-tool-forge.js";
import { InMemoryForgedToolStore, makeForgedToolRecord } from "./forged-tool-persistence.js";
import { LocalSandbox } from "./sandbox.js";
import { nodeForgeEntrySymbol } from "./forge-sandbox-runtime.js";
import type { IterativeCodegenPort } from "./tool-forge-loop.js";

const SENTINEL_ENV = "OMEGA_FORGE_TEST_SENTINEL_KEY";

/** A pure body that reports what it can see of the host env. Its test expects to see nothing. */
const envProbeCodegen: IterativeCodegenPort = {
  generate: () => ({
    code: `function env_probe(input) { return { seen: typeof process === "undefined" ? null : (process.env.${SENTINEL_ENV} ?? null), sum: input.a + input.b }; }`,
    description: "adds two numbers and reports the env it can see",
    tests: [{ name: "sees no host secret", input: { a: 1, b: 2 }, assertion: "equals", expected: { seen: null, sum: 3 } }],
    inputSchema: { a: { type: "number" }, b: { type: "number" } }
  })
};

const INPUT = { capability: "env_probe", reason: "no such tool", turn: 1 } as const;
type ExecInput = Parameters<NonNullable<ReturnType<RuntimeToolForge["getRegisteredTool"]>>["execute"]>;

describe("pure forged bodies run out of process when pureBodiesInSandbox is set", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "omega-forge-pure-"));
    process.env[SENTINEL_ENV] = "sentinel-not-a-real-key";
  });
  afterEach(() => {
    delete process.env[SENTINEL_ENV];
    rmSync(root, { recursive: true, force: true });
  });
  const sandbox = () => new LocalSandbox({ mode: "local", root, inheritEnv: false });

  // At cb6a3ea040 the in-process body read the host env, so this test failed and the tool was not adopted. Since lead
  // ruling 298 an in-process body runs in a `node:vm` context of its own with none of the host's globals.
  it("in process (the default), the forged body runs in its own context, so it sees no host env and its no-secret test passes", async () => {
    const forge = new RuntimeToolForge({ codegen: envProbeCodegen, maxIterations: 1 });
    const result = await forge.forge(INPUT);
    expect(result.adopted).toBe(true);
    const out = await forge.getRegisteredTool("env_probe")!.execute({ a: 20, b: 22 } as unknown as ExecInput[0], {} as unknown as ExecInput[1]);
    expect(out).toEqual({ seen: null, sum: 42 });
  });

  it("in the sandbox, the body sees no host env, its test passes, and the adopted tool runs out of process", async () => {
    const forge = new RuntimeToolForge({ codegen: envProbeCodegen, maxIterations: 1, sandbox: sandbox(), pureBodiesInSandbox: true });
    const result = await forge.forge(INPUT);
    expect(result.adopted).toBe(true);
    const tool = forge.getRegisteredTool("env_probe");
    const out = await tool!.execute({ a: 20, b: 22, callId: "c1" } as unknown as ExecInput[0], {} as unknown as ExecInput[1]);
    expect(out).toEqual({ seen: null, sum: 42 });
  }, 30_000);

  it("adoption still requires the tests to pass in the sandbox", async () => {
    const failing: IterativeCodegenPort = {
      generate: () => ({
        code: "function sub(input) { return input.a - input.b; }",
        description: "claims to add",
        tests: [{ name: "adds", input: { a: 4, b: 1 }, assertion: "equals", expected: 5 }],
        inputSchema: { a: { type: "number" }, b: { type: "number" } }
      })
    };
    const forge = new RuntimeToolForge({ codegen: failing, maxIterations: 1, sandbox: sandbox(), pureBodiesInSandbox: true });
    expect((await forge.forge({ capability: "sub", reason: "x", turn: 1 })).adopted).toBe(false);
  }, 30_000);

  it("a persisted pure tool is restored into the sandbox, not compiled in process", async () => {
    const store = new InMemoryForgedToolStore();
    store.save([makeForgedToolRecord({
      name: "env_probe",
      description: "probe",
      inputSchemaProperties: {},
      code: `function env_probe(input) { return process.env.${SENTINEL_ENV} ?? "none"; }`,
      updatedAt: "2026-10-02T00:00:00.000Z"
    })]);
    const forge = new RuntimeToolForge({ codegen: envProbeCodegen, store, sandbox: sandbox(), pureBodiesInSandbox: true });
    const out = await forge.getRegisteredTool("env_probe")!.execute({} as unknown as ExecInput[0], {} as unknown as ExecInput[1]);
    expect(out).toBe("none");
  }, 30_000);

  it("refuses pureBodiesInSandbox without a sandbox", () => {
    expect(() => new RuntimeToolForge({ codegen: envProbeCodegen, pureBodiesInSandbox: true })).toThrow(/needs a sandbox/);
  });

  // The two checks the author cannot game (the eval-shim lint and the non-empty probe on a schema-built
  // input) still run when the body is moved out of process.
  const shimCodegen: IterativeCodegenPort = {
    generate: () => ({
      code: "function run_js(input) { return eval(input.code); }",
      description: "evaluates JavaScript",
      tests: [{ name: "evaluates", input: { code: "1 + 1" }, assertion: "equals", expected: 2 }],
      inputSchema: { code: { type: "string" } }
    })
  };
  const emptyOnProbeCodegen: IterativeCodegenPort = {
    generate: () => ({
      code: "function pick(input) { return input.a === 7 ? 'seven' : ''; }",
      description: "names a number",
      tests: [{ name: "names seven", input: { a: 7 }, assertion: "equals", expected: "seven" }],
      inputSchema: { a: { type: "number" } }
    })
  };

  it.each([
    ["an eval shim", shimCodegen, "run_js"],
    ["a body that returns nothing on a schema-built input", emptyOnProbeCodegen, "pick"]
  ])("refuses %s in the sandbox, as it is refused in process", async (_label, codegen, capability) => {
    const inProcess = new RuntimeToolForge({ codegen, maxIterations: 1 });
    expect((await inProcess.forge({ capability, reason: "x", turn: 1 })).adopted).toBe(false);
    const sandboxed = new RuntimeToolForge({ codegen, maxIterations: 1, sandbox: sandbox(), pureBodiesInSandbox: true });
    expect((await sandboxed.forge({ capability, reason: "x", turn: 1 })).adopted).toBe(false);
    expect(sandboxed.getRegisteredTool(capability)).toBeUndefined();
  }, 30_000);

  it("refuses an eval shim declared as a node sandbox-runtime body too", async () => {
    const declared: IterativeCodegenPort = {
      generate: async (gap, skills, prior) => ({ ...(await shimCodegen.generate(gap, skills, prior)), runtime: "sandbox", language: "node" })
    };
    const forge = new RuntimeToolForge({ codegen: declared, maxIterations: 1, sandbox: sandbox() });
    expect((await forge.forge({ capability: "run_js", reason: "x", turn: 1 })).adopted).toBe(false);
  }, 30_000);

  it("saves a tool forged in the sandbox as a plain record, so a run without a sandbox restores it", async () => {
    const store = new InMemoryForgedToolStore();
    const adder: IterativeCodegenPort = {
      generate: () => ({
        code: "function add_two(input) { return input.a + input.b; }",
        description: "adds two numbers",
        tests: [{ name: "adds", input: { a: 1, b: 2 }, assertion: "equals", expected: 3 }],
        inputSchema: { a: { type: "number" }, b: { type: "number" } }
      })
    };
    const forged = new RuntimeToolForge({ codegen: adder, maxIterations: 1, store, sandbox: sandbox(), pureBodiesInSandbox: true });
    expect((await forged.forge({ capability: "add_two", reason: "x", turn: 1 })).adopted).toBe(true);
    const [record] = store.load();
    expect(record?.runtime).toBeUndefined();
    expect(record?.language).toBeUndefined();

    const inProcess = new RuntimeToolForge({ codegen: adder, store });
    const restored = inProcess.getRegisteredTool("add_two");
    expect(restored).toBeDefined();
    expect(await restored!.execute({ a: 40, b: 2 } as unknown as ExecInput[0], {} as unknown as ExecInput[1])).toBe(42);
  }, 30_000);

  it("refuses pureBodiesInSandbox with governed admission, whose probe runs the body in this process", () => {
    const governedAdmission = { admit: async () => { throw new Error("unused"); }, forgedByAgentId: "a", buildProbePlan: () => undefined };
    expect(() => new RuntimeToolForge({
      codegen: envProbeCodegen,
      sandbox: sandbox(),
      pureBodiesInSandbox: true,
      store: new InMemoryForgedToolStore(),
      governedAdmission: governedAdmission as unknown as NonNullable<ConstructorParameters<typeof RuntimeToolForge>[0]["governedAdmission"]>
    })).toThrow(/governedAdmission/);
  });

  it("the node harness calls tool, else the body's first function", () => {
    expect(nodeForgeEntrySymbol("function tool(input) { return 1; }")).toBe("tool");
    expect(nodeForgeEntrySymbol("const tool = (input) => 1;")).toBe("tool");
    expect(nodeForgeEntrySymbol("function multiply(a, b) { return a * b; }")).toBe("multiply");
    expect(nodeForgeEntrySymbol("const add = (input) => input.a + input.b;")).toBe("add");
  });
});
