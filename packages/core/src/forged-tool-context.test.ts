/**
 * Where a forged tool's code runs (lead ruling 298, part (a)): outcome tests only.
 *
 * Before (cb6a3ea040): a forged JavaScript body was compiled with `new Function` in this module's realm, so it shared
 * the host's global object, got the caller's own input object, and handed back whatever it returned, a BigInt or a
 * function included. A forged node body in the sandbox started with node's defaults.
 *
 * Now every forged body (forge admission, an adopted or improved tool, a restored record, the toolkit's in-process
 * `forge_tool`, the governed probe plan) is compiled and run in a `node:vm` context of its own, created with code
 * generation from strings and WebAssembly off; the input goes in and the result comes out as JSON text; a forged node
 * body in the sandbox starts with `--disallow-code-generation-from-strings` and `--no-expose-wasm`, and
 * a node that rejects the second flag runs no forged body. Hand-written tools run as written.
 *
 * Code writers are `IterativeCodegenPort` stand-ins; the agent is a scripted `functionModel`; the sandbox is a
 * recording stand-in or an env-less `LocalSandbox` under a temp root. Nothing here reaches a network.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryForgedToolStore,
  LocalSandbox,
  RuntimeToolForge,
  ToolHealthLedger,
  agent,
  buildDefaultForgeProbePlan,
  compileForgedToolDefinition,
  compileImplementation,
  createFullAccessAgentToolkit,
  createOmega,
  createSandboxCapabilityRunner,
  defineTool,
  executeForgedToolInSandbox,
  makeForgedToolRecord,
  runForgedTestInSandbox,
  withBuiltInToolIdentity,
  type ForgedTest,
  type IterativeCodegenPort,
  type JsonObject,
  type ModelRequest,
  type Sandbox,
  type SandboxCommandResult,
  type SandboxRunCommand,
  type ToolAnnotations,
  type ToolExecutionContext
} from "./index.js";
import { restoreForgedToolDefinition } from "./forged-tool-restore.js";
import { functionModel } from "./testing.js";

const ctx = {} as ToolExecutionContext;
const HOST_MARK = "__omegaHostMark";
const FORGED_MARK = "__omegaForgedWrote";
const host = globalThis as Record<string, unknown>;

// A plain tool that also says whether the host's marker global is visible to it, and writes a global of its own.
const MARK = "function tag_text(input) { globalThis.__omegaForgedWrote = input.text; return { text: String(input.text).toUpperCase(), hostMark: typeof globalThis.__omegaHostMark }; }";
const MARK_TESTS: ForgedTest[] = [
  { name: "ab", input: { text: "ab" }, assertion: "equals", expected: { text: "AB", hostMark: "undefined" } },
  { name: "xyz", input: { text: "xyz" }, assertion: "equals", expected: { text: "XYZ", hostMark: "undefined" } }
];
const MARK_SCHEMA: JsonObject = { text: { type: "string" } };
const OWN_CONTEXT = { text: "CD", hostMark: "undefined" };

const writer = (code: string, tests: ForgedTest[], inputSchema: JsonObject): IterativeCodegenPort => ({
  generate: () => ({ code, description: "d", tests, inputSchema })
});
const record = (name: string, code: string, inputSchemaProperties: JsonObject = MARK_SCHEMA) =>
  makeForgedToolRecord({ name, description: "d", inputSchemaProperties, code, capability: name });

beforeEach(() => {
  host[HOST_MARK] = "host";
  delete host[FORGED_MARK];
});
afterEach(() => {
  delete host[HOST_MARK];
  delete host[FORGED_MARK];
});

/** After a forged call: the body saw none of the host's globals, and the global it wrote is not the host's. */
const expectOwnContext = (result: unknown): void => {
  expect(result).toEqual(OWN_CONTEXT);
  expect(host[FORGED_MARK]).toBeUndefined();
};

describe("a forged body runs in its own context (its globalThis is not the host globalThis)", () => {
  it("compileImplementation", () => {
    const impl = compileImplementation(MARK)!;
    expectOwnContext(impl({ text: "cd" }));
  });

  it("forge admission, and the adopted tool", async () => {
    const forge = new RuntimeToolForge({ codegen: writer(MARK, MARK_TESTS, MARK_SCHEMA) });
    const outcome = await forge.forge({ capability: "tag_text", reason: "x", turn: 1 });
    expect(outcome.adopted).toBe(true);
    expectOwnContext(await forge.getRegisteredTool("tag_text")!.execute({ text: "cd" }, ctx));
  });

  it("improve: a tool repaired by the health pass", async () => {
    const throws = "function tag_text(input) { throw new Error('unsupported: ' + input.text); }";
    const health = new ToolHealthLedger();
    const store = new InMemoryForgedToolStore([record("tag_text", throws)]);
    const forge = new RuntimeToolForge({ codegen: writer(MARK, MARK_TESTS, MARK_SCHEMA), store, health, selfHeal: true, unhealthyMinCalls: 3, maxIterations: 1 });
    for (let i = 0; i < 3; i += 1) await Promise.resolve(forge.getRegisteredTool("tag_text")!.execute({ text: "q" }, ctx)).catch(() => undefined);
    expect((await forge.runHealthPass()).repaired).toEqual(["tag_text"]);
    expectOwnContext(await forge.getRegisteredTool("tag_text")!.execute({ text: "cd" }, ctx));
  });

  it("restore of a forged record: at a forge's construction, deferred under an approval policy, and directly", async () => {
    const restored = new RuntimeToolForge({ codegen: writer(MARK, MARK_TESTS, MARK_SCHEMA), store: new InMemoryForgedToolStore([record("tag_text", MARK)]) });
    expectOwnContext(await restored.getRegisteredTool("tag_text")!.execute({ text: "cd" }, ctx));
    const governed = new RuntimeToolForge({
      codegen: writer(MARK, MARK_TESTS, MARK_SCHEMA),
      store: new InMemoryForgedToolStore([record("tag_text", MARK)]),
      forgedToolApproval: { mode: "never", reason: "test" }
    });
    expectOwnContext(await governed.getRegisteredTool("tag_text")!.execute({ text: "cd" }, ctx));
    const deferred = restoreForgedToolDefinition(record("tag_text", MARK), { annotations: { risk: "low" } })!;
    expectOwnContext(await deferred.execute({ text: "cd" }, ctx));
    expectOwnContext(await compileForgedToolDefinition(record("tag_text", MARK))!.execute({ text: "cd" }, ctx));
  });

  it("the toolkit's in-process forge_tool, its smoke test and the tool it attaches", async () => {
    const kit = createFullAccessAgentToolkit({ enableToolSearch: false });
    const forged = await kit.registry.get("forge_tool")!.execute(
      { name: "tag_text", code: MARK, smokeTest: { input: { text: "ab" }, expected: { text: "AB", hostMark: "undefined" } } },
      ctx
    );
    expect(forged).toMatchObject({ ok: true, attached: true });
    expectOwnContext(await kit.registry.get("tag_text")!.execute({ text: "cd" }, ctx));
  });

  it("the governed probe plan's run of the body", async () => {
    const plan = buildDefaultForgeProbePlan(record("tag_text", MARK), { capability: "tag_text", reason: "x" })!;
    expect((await plan.executeWith(plan.probes[0]!.script)).exitCode).toBe(0);
    expect(host[FORGED_MARK]).toBeUndefined();
  });
});

describe("the forged context's settings", () => {
  it("the forged context has code generation from strings turned off (the context's own settings report it)", async () => {
    const { FORGED_CONTEXT_OPTIONS, forgedContextReport } = await import("./forged-context-masked.js");
    expect(FORGED_CONTEXT_OPTIONS.codeGeneration).toEqual({ strings: false, wasm: false });
    const impl = compileImplementation(MARK);
    expect(impl).not.toBeNull();
    expect(forgedContextReport(impl)).toEqual({ codeGenerationFromStrings: false, wasmCodeGeneration: false });
    expect(forgedContextReport((input: JsonObject) => input)).toBeUndefined(); // only a forged body has a forged context
  });
});

describe("the names a forged body lacks are the ones the reference lists", () => {
  // Every global node 22 defines that the forged context lacks (a typeof read of each one there), and CommonJS's
  // module names. tool-forge-options.md ("Where forged code runs") lists exactly these, so the page cannot drift.
  const ABSENT = [
    "process", "require", "module", "exports", "__filename", "__dirname", "global", "fetch",
    "setTimeout", "setInterval", "setImmediate", "clearTimeout", "clearInterval", "clearImmediate",
    "URL", "URLSearchParams", "Buffer", "TextEncoder", "TextDecoder", "TextEncoderStream", "TextDecoderStream",
    "atob", "btoa", "structuredClone", "queueMicrotask", "crypto", "Crypto", "CryptoKey", "SubtleCrypto",
    "performance", "Performance", "PerformanceEntry", "PerformanceMark", "PerformanceMeasure", "PerformanceObserver",
    "PerformanceObserverEntryList", "PerformanceResourceTiming",
    "AbortController", "AbortSignal", "Blob", "File", "FormData", "Headers", "Request", "Response", "WebSocket",
    "EventTarget", "Event", "CustomEvent", "MessageChannel", "MessagePort", "MessageEvent", "BroadcastChannel", "DOMException",
    "ReadableStream", "WritableStream", "TransformStream", "CompressionStream", "DecompressionStream",
    "ReadableByteStreamController", "ReadableStreamBYOBReader", "ReadableStreamBYOBRequest", "ReadableStreamDefaultController",
    "ReadableStreamDefaultReader", "TransformStreamDefaultController", "WritableStreamDefaultController",
    "WritableStreamDefaultWriter", "ByteLengthQueuingStrategy", "CountQueuingStrategy",
    "navigator", "Navigator"
  ];

  it("tool-forge-options.md lists exactly these names, with 'including'", () => {
    const page = readFileSync(new URL("../../../docs/public-docs/components/tool-forge-options.md", import.meta.url), "utf8");
    const paragraphs = page.split(/\n\s*\n/);
    const paragraphIndex = paragraphs.findIndex((paragraph) => paragraph.startsWith("In your process, a forged tool's JavaScript runs"));
    expect(paragraphIndex).toBeGreaterThan(-1);
    const paragraph = paragraphs[paragraphIndex] ?? "";
    expect(paragraph).toContain("and none of Node's other globals, including the following.");
    const framingIndex = paragraph.indexOf("A body has no ");
    expect(framingIndex).toBeGreaterThan(-1);
    expect(paragraph.slice(framingIndex)).not.toMatch(/`[^`]+`/);
    const list = paragraphs[paragraphIndex + 1] ?? "";
    expect(list.split("\n").every((line) => line.startsWith("- "))).toBe(true);
    expect([...list.matchAll(/`([^`]+)`/g)].map((match) => match[1]).sort()).toEqual([...ABSENT].sort());
  });

  it("a forged body finds none of them (typeof of each name as an identifier of its own code)", () => {
    const seen = compileImplementation(`function seen(input) { return { ${ABSENT.map((name) => `${name}: typeof ${name}`).join(", ")} }; }`);
    expect(seen).not.toBeNull();
    const types = seen!({}) as Record<string, string>;
    expect(Object.keys(types)).toHaveLength(ABSENT.length);
    expect(ABSENT.filter((name) => types[name] !== "undefined")).toEqual([]);
  });

  // Lead rulings 375 and 426: forged JavaScript starts without WebAssembly in both runtimes, differently, so it is not in
  // ABSENT (the context keeps the built-in). The page says what each runtime does, that the sandbox's is a start flag, where
  // Node denies child_process and where it does not, the --jitless sentence of ruling 426 (2), and node 22 and 23's fetch
  // limit once (426 (4)).
  it("WebAssembly: in process the built-in is there and compiling throws; a sandboxed node body has none; the page says both", async () => {
    const page = readFileSync(new URL("../../../docs/public-docs/components/tool-forge-options.md", import.meta.url), "utf8");
    const lines = page.split("\n");
    const start = lines.findIndex((line) => line.startsWith("Forged JavaScript starts without WebAssembly in both places the forge runs it."));
    expect(start).toBeGreaterThan(-1);
    const section = lines.slice(start, start + 9).join("\n");
    expect(section).toContain("In your process the context keeps the `WebAssembly` built-in, but compiling a module throws");
    expect(section).toContain("A forged `node` body in a sandbox also starts with `--no-expose-wasm`, so `WebAssembly` is not defined when the body starts");
    expect(section).toContain("\nOn Node 24 and later, forged node bodies run with `--jitless` (interpreter only, slower). ");
    expect(section).toContain("These are start flags, not a boundary. A sandboxed `node` body still has node's modules, and `node:v8`, `vm` and `child_process` can bring WebAssembly back");
    expect(section).toContain("Node does not deny `child_process` to such a body: the forge starts its node without Node's permission model");
    expect(section).toContain("a team-written tool starts with `--permission` and without `--allow-child-process`, so a call or a test that starts a process fails with `ERR_ACCESS_DENIED`");
    expect(section).toContain("**Known limit.** On node 22 and 23, `--no-expose-wasm` breaks node's `fetch` and `WebSocket` in a sandboxed `node` body, because undici's HTTP parser is WebAssembly. A sandboxed `node` body reaches the network with `node:http` or `node:https`.");
    expect(page.split("undici").length - 1).toBe(1);
    expect(page).not.toContain("`fetch` works");
    expect(section).not.toContain("in a new `vm` context either");
    expect(ABSENT).not.toContain("WebAssembly");

    const inProcess = compileImplementation(
      "function wasm(input) { let compiled = 'compiled'; try { new WebAssembly.Module(new Uint8Array(input.bytes)); } catch (error) { compiled = error.name; } return { type: typeof WebAssembly, compiled }; }"
    )!;
    expect(inProcess({ bytes: [0, 97, 115, 109, 1, 0, 0, 0] })).toEqual({ type: "object", compiled: "CompileError" });

    const root = mkdtempSync(join(tmpdir(), "omega-forged-context-"));
    try {
      const previous = process.env["PATH"];
      process.env["PATH"] = `${dirname(process.execPath)}${delimiter}${previous ?? ""}`;
      try {
        const sandbox = new LocalSandbox({ mode: "local", root, inheritEnv: false } as never);
        expect(await executeForgedToolInSandbox(sandbox, { runtime: "sandbox", language: "node" }, "function tool(input) { return { type: typeof WebAssembly }; }", {})).toEqual({ type: "undefined" });
      } finally {
        process.env["PATH"] = previous;
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("values cross the boundary as JSON text", () => {
  const GROW = "function grow(input) { input.items.push(input.items.length + 1); input.seen = true; return { count: input.items.length }; }";
  const GROW_TESTS: ForgedTest[] = [
    { name: "two", input: { items: [1, 2] }, assertion: "equals", expected: { count: 3 } },
    { name: "none", input: { items: [] }, assertion: "equals", expected: { count: 1 } }
  ];

  it("a forged tool receives a plain copy of its input (mutating it inside does not change the caller's object)", async () => {
    const direct = { items: [1, 2, 3] };
    expect(compileImplementation(GROW)!(direct)).toEqual({ count: 4 });
    expect(direct).toEqual({ items: [1, 2, 3] });

    const forge = new RuntimeToolForge({ codegen: writer(GROW, GROW_TESTS, { items: { type: "array", items: { type: "number" } } }) });
    expect((await forge.forge({ capability: "grow", reason: "x", turn: 1 })).adopted).toBe(true);
    const viaTool = { items: [5] };
    expect(await forge.getRegisteredTool("grow")!.execute(viaTool, ctx)).toEqual({ count: 2 });
    expect(viaTool).toEqual({ items: [5] });
  });

  it("a result that is not JSON-serialisable is reported as a tool error, not passed through", async () => {
    const WIDEN = "function widen(input) { const n = Number(input.n); return input.wide === true ? { n: BigInt(n) } : { n: n * 2 }; }";
    const WITH_METHOD = "function shaped(input) { return { n: input.n, read() { return 1; } }; }";
    expect(() => compileImplementation(WIDEN)!({ n: 2, wide: true })).toThrow(/not JSON-serialisable/);
    expect(() => compileImplementation(WITH_METHOD)!({ n: 2 })).toThrow(/not JSON-serialisable/);

    const restored = compileForgedToolDefinition(record("widen", WIDEN, { n: { type: "number" } }))!;
    expect(await restored.execute({ n: 2, wide: true }, ctx)).toMatchObject({ ok: false, error: expect.stringMatching(/not JSON-serialisable/) });

    const forge = new RuntimeToolForge({
      codegen: writer(WIDEN, [
        { name: "2", input: { n: 2 }, assertion: "equals", expected: { n: 4 } },
        { name: "3", input: { n: 3 }, assertion: "equals", expected: { n: 6 } }
      ], { n: { type: "number" } })
    });
    expect((await forge.forge({ capability: "widen", reason: "x", turn: 1 })).adopted).toBe(true);
    const tool = forge.getRegisteredTool("widen")!;
    expect(await tool.execute({ n: 5 }, ctx)).toEqual({ n: 10 });
    await expect(Promise.resolve(tool.execute({ n: 5, wide: true }, ctx))).rejects.toThrow(/not JSON-serialisable/);
  });

  it("what a body throws is thrown again as an Error with its name and message, whatever the name", () => {
    const fail = compileImplementation("function fail(input) { const e = new Error('m:' + input.name); e.name = input.name; throw e; }")!;
    const caught = (name: string): unknown => {
      try {
        fail({ name });
      } catch (error) {
        return error;
      }
      return undefined;
    };
    expect(caught("RangeError")).toBeInstanceOf(RangeError);
    // Names that are also keys of every object (Object.prototype) come back by name too, not as that key's value.
    for (const name of ["RangeError", "Custom", "constructor", "toString", "__proto__", "hasOwnProperty"]) {
      const error = caught(name);
      expect(error instanceof Error, name).toBe(true);
      expect({ name: (error as Error).name, message: (error as Error).message }, name).toEqual({ name, message: `m:${name}` });
    }
  });
});

describe("a forged node body in the sandbox starts with --disallow-code-generation-from-strings and --no-expose-wasm", () => {
  const FLAG = "--disallow-code-generation-from-strings";
  const NO_WASM = "--no-expose-wasm";
  const recording = (stdout: (cmd: SandboxRunCommand) => string): { sandbox: Sandbox; runs: SandboxRunCommand[] } => {
    const runs: SandboxRunCommand[] = [];
    const sandbox: Sandbox = {
      mode: "local",
      async run(cmd) {
        runs.push(cmd);
        return { exitCode: 0, stdout: stdout(cmd), stderr: "", timedOut: false };
      },
      async writeFile() {},
      async readFile() {
        throw new Error("not used");
      },
      async listFiles() {
        return [];
      }
    };
    return { sandbox, runs };
  };
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });
  const NODE_SPEC = { runtime: "sandbox", language: "node" } as const;
  /** The node running these tests, first on the sandbox's PATH (an env-less LocalSandbox keeps PATH). */
  const withThisNode = async <T>(run: () => Promise<T>): Promise<T> => {
    const previous = process.env["PATH"];
    process.env["PATH"] = `${dirname(process.execPath)}${delimiter}${previous ?? ""}`;
    try {
      return await run();
    } finally {
      process.env["PATH"] = previous;
    }
  };
  const realSandbox = (): LocalSandbox => {
    const root = mkdtempSync(join(tmpdir(), "omega-forged-context-"));
    roots.push(root);
    return new LocalSandbox({ mode: "local", root, inheritEnv: false } as never);
  };

  it("the sandbox's recorded command line for a forged node body carries both flags", async () => {
    const node = recording(() => '{"sum":3}');
    await executeForgedToolInSandbox(node.sandbox, { runtime: "sandbox", language: "node" }, "function tool(i) { return { sum: i.a + i.b }; }", { a: 1, b: 2 });
    const bodies = node.runs.filter((run) => run.args?.includes("-e") !== true);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.command).toBe("node");
    expect(bodies[0]!.args?.[0]).toBe(FLAG);
    expect(bodies[0]!.args?.[1]).toBe(NO_WASM);
    expect(bodies[0]!.args?.[2]).toMatch(/^__omega_forge_tool-[0-9a-f]{16}\.mjs$/);

    // A pure body moved out of process (pureBodiesInSandbox): every node run of its tests, its probe and its calls.
    const pure = recording((cmd) => (cmd.env?.["OMEGA_FORGE_INPUT"] ?? "").includes('"ab"') ? '{"text":"AB","hostMark":"undefined"}' : '{"text":"XYZ","hostMark":"undefined"}');
    const forge = new RuntimeToolForge({ codegen: writer(MARK, MARK_TESTS, MARK_SCHEMA), sandbox: pure.sandbox, pureBodiesInSandbox: true, maxIterations: 1 });
    await forge.forge({ capability: "tag_text", reason: "x", turn: 1 });
    expect(pure.runs.length).toBeGreaterThan(0);
    expect(pure.runs.every((run) => run.command === "node" && run.args?.[0] === FLAG && run.args?.[1] === NO_WASM)).toBe(true);
  });

  it("a real sandbox's node starts with both flags (with --jitless for the second on node 24+); a python body's command line does not change", async () => {
    const flags = await withThisNode(() => executeForgedToolInSandbox(realSandbox(), NODE_SPEC, "function tool(input) { return { flags: process.execArgv }; }", {}));
    const major = Number(process.versions.node.split(".")[0]);
    expect(flags).toEqual({ flags: [FLAG, major >= 24 ? "--jitless" : NO_WASM] });

    const python = recording(() => "1");
    await executeForgedToolInSandbox(python.sandbox, { runtime: "sandbox", language: "python" }, "def tool(input):\n    return 1", {});
    expect(python.runs[0]!.command).toBe("python3");
    expect(python.runs[0]!.args).toHaveLength(1);
    expect(python.runs[0]!.args?.[0]).toMatch(/^__omega_forge_tool-[0-9a-f]{16}\.py$/);
  }, 60_000);

  // Lead ruling 375. Before (b1541e0f73): node started with the first flag only, and the body below compiled its
  // module and answered { compiled: true }.
  it("a forged node body in a real sandbox that compiles WebAssembly from bytes is refused; an ordinary body still runs (control)", async () => withThisNode(async () => {
    const sandbox = realSandbox();
    const compile = "function tool(input) { new WebAssembly.Module(new Uint8Array(input.bytes)); return { compiled: true }; }";
    const bytes = { bytes: [0, 97, 115, 109, 1, 0, 0, 0] };
    await expect(executeForgedToolInSandbox(sandbox, NODE_SPEC, compile, bytes)).rejects.toThrow(/WebAssembly is not defined/);
    expect(await runForgedTestInSandbox(sandbox, NODE_SPEC, compile, { name: "compiles", input: bytes, assertion: "equals", expected: { compiled: true } })).toBe(false);
    expect(await executeForgedToolInSandbox(sandbox, NODE_SPEC, "function tool(input) { return { sum: input.a + input.b }; }", { a: 1, b: 2 })).toEqual({ sum: 3 });
  }), 60_000);

  it("a forge does not adopt a sandboxed node body whose tests need WebAssembly; it adopts an ordinary one (control)", async () => withThisNode(async () => {
    const sandbox = realSandbox();
    const forgeWith = (code: string, tests: ForgedTest[]) =>
      new RuntimeToolForge({ codegen: { generate: () => ({ code, description: "d", tests, inputSchema: { n: { type: "number" } }, runtime: "sandbox", language: "node" }) }, sandbox, maxIterations: 1 });
    const tests: ForgedTest[] = [
      { name: "2", input: { n: 2 }, assertion: "equals", expected: { n: 4 } },
      { name: "3", input: { n: 3 }, assertion: "equals", expected: { n: 6 } }
    ];
    const viaWasm = "function tool(input) { new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])); return { n: input.n * 2 }; }";
    expect((await forgeWith(viaWasm, tests).forge({ capability: "double", reason: "x", turn: 1 })).adopted).toBe(false);
    expect((await forgeWith("function tool(input) { return { n: input.n * 2 }; }", tests).forge({ capability: "double", reason: "x", turn: 1 })).adopted).toBe(true);
  }), 60_000);

  /** Where this test's own node rejects --no-expose-wasm, the sandbox's node is asked before the first body. */
  const asksFirst = Number(process.versions.node.split(".")[0]) >= 24;
  /** A node 24+ stand-in: it rejects --no-expose-wasm as node does; `jitlessProbe` is what its WebAssembly probe prints. */
  const rejectingNode = (jitlessProbe: string): { sandbox: Sandbox; runs: SandboxRunCommand[] } => {
    const runs: SandboxRunCommand[] = [];
    const sandbox: Sandbox = {
      mode: "local",
      async run(cmd) {
        runs.push(cmd);
        // What node prints, and its exit code, for a flag it does not know; it stops before it reads the script.
        if (cmd.args?.includes(NO_WASM) === true) return { exitCode: 9, stdout: "", stderr: `${cmd.command}: bad option: ${NO_WASM}\n`, timedOut: false };
        if (cmd.args?.includes("-e") === true) return { exitCode: 0, stdout: jitlessProbe, stderr: "", timedOut: false };
        return { exitCode: 0, stdout: '{"ran":true}', stderr: "", timedOut: false };
      },
      async writeFile() {},
      async readFile() {
        throw new Error("not used");
      },
      async listFiles() {
        return [];
      }
    };
    return { sandbox, runs };
  };
  const probes = (runs: SandboxRunCommand[]) => runs.filter((run) => run.args?.includes("-e") === true).map((run) => run.args!.slice(0, 2));
  const bodyRuns = (runs: SandboxRunCommand[]) => runs.filter((run) => /\.mjs$/.test(run.args?.at(-1) ?? "")).map((run) => run.args!.slice(0, -1));

  it("a node that rejects --no-expose-wasm runs the body with --jitless once its probe shows no WebAssembly, asked once per sandbox", async () => {
    const node = rejectingNode("undefined,undefined");
    const body = "function tool(input) { return { ran: true }; }";
    expect(await executeForgedToolInSandbox(node.sandbox, NODE_SPEC, body, {})).toEqual({ ran: true });
    expect(await executeForgedToolInSandbox(node.sandbox, NODE_SPEC, body, {})).toEqual({ ran: true });
    // One start for each call where the sandbox was asked first; else the first call also has the start node refused.
    expect(bodyRuns(node.runs)).toEqual([...(asksFirst ? [] : [[FLAG, NO_WASM]]), [FLAG, "--jitless"], [FLAG, "--jitless"]]);
    expect(probes(node.runs)).toEqual([[FLAG, NO_WASM], [FLAG, "--jitless"]]);
  });

  it("asks once for a sandbox whose calls each carry a stop signal", async () => {
    const node = rejectingNode("undefined,undefined");
    const runner = createSandboxCapabilityRunner(node.sandbox);
    const code = { toolName: "t", description: "t", inputSchema: { type: "object" }, tests: [], code: "function run(){ return { ran: true }; }" };
    for (let i = 0; i < 3; i++) expect(await runner.run(code, {}, { signal: new AbortController().signal })).toEqual({ ran: true });
    expect(probes(node.runs)).toEqual([[FLAG, NO_WASM], [FLAG, "--jitless"]]);
    expect(bodyRuns(node.runs)).toHaveLength(asksFirst ? 3 : 4);
  });

  it("a body in a real sandbox runs once, also when it ends with node's exit code and words for a flag it does not know", async () => withThisNode(async () => {
    for (const [end, answer] of [
      ["return 1;", /^1$/],
      [`process.stderr.write("node: bad option: ${NO_WASM}\\n"); process.exit(9);`, /tool exited 9: node: bad option/],
    ] as const) {
      const sandbox = realSandbox();
      const log = join(roots.at(-1)!, "ran.txt");
      const body = `import fs from "node:fs"; function tool(input) { fs.appendFileSync(input.log, "ran\\n"); ${end} }`;
      const got = await executeForgedToolInSandbox(sandbox, NODE_SPEC, body, { log }).then(String, (error: Error) => error.message);
      expect(readFileSync(log, "utf8")).toBe("ran\n");
      expect(got).toMatch(answer);
    }
  }), 60_000);

  it("a sandbox that refuses Omega's question still runs each body once, and is not asked again", async () => {
    const node = recording(() => '{"ran":true}');
    const runs: SandboxRunCommand[] = [];
    let asked = 0;
    const refusing: Sandbox = { ...node.sandbox, async run(cmd) {
      if (cmd.args?.includes("-e") === true) {
        asked++;
        throw new Error("not allowed here");
      }
      runs.push(cmd);
      return node.sandbox.run(cmd);
    } };
    for (let i = 0; i < 2; i++) expect(await executeForgedToolInSandbox(refusing, NODE_SPEC, "function tool(input) { return { ran: true }; }", {})).toEqual({ ran: true });
    expect(bodyRuns(runs)).toEqual([[FLAG, NO_WASM], [FLAG, NO_WASM]]);
    expect(asked).toBe(asksFirst ? 1 : 0);
  });

  /** `inner`, but the question that carries `flag` gets `answer` instead. */
  const answering = (inner: Sandbox, flag: string, answer: (cmd: SandboxRunCommand) => Promise<SandboxCommandResult>): Sandbox => ({
    ...inner,
    run: (cmd) => (cmd.args?.includes("-e") === true && cmd.args.includes(flag) ? answer(cmd) : inner.run(cmd)),
  });
  const RAN = "function tool(input) { return { ran: true }; }";

  it("a refusal is not kept: the next call asks again and runs the body", async () => {
    const node = rejectingNode("undefined,undefined");
    const warnings = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    try {
      let keeps = true;
      const sandbox = answering(node.sandbox, "--jitless", (cmd) => (keeps ? Promise.resolve({ exitCode: 0, stdout: "object,object", stderr: "", timedOut: false }) : node.sandbox.run(cmd)));
      await expect(executeForgedToolInSandbox(sandbox, NODE_SPEC, RAN, {})).rejects.toThrow(/^forge-sandbox: refused: .*the body did not run\./);
      keeps = false;
      expect(await executeForgedToolInSandbox(sandbox, NODE_SPEC, RAN, {})).toEqual({ ran: true });
      expect(bodyRuns(node.runs).filter((args) => args[1] === "--jitless")).toHaveLength(1);
    } finally {
      warnings.mockRestore();
    }
  });

  it.each([
    ["was stopped with its call", { cancelled: true, timedOut: false }],
    ["ran out of time", { timedOut: true }],
  ])("a question that %s is no answer for the call beside it", async (_how, end) => {
    const node = rejectingNode("undefined,undefined");
    const stop = new AbortController();
    let questions = 0;
    let asked = (): void => {};
    const isAsked = new Promise<void>((resolve) => { asked = resolve; });
    // The first question about --jitless hangs until its call is stopped; every later one is answered.
    const questioned = answering(node.sandbox, "--jitless", async (cmd) => {
      if (++questions > 1) return node.sandbox.run(cmd);
      asked();
      await new Promise((resolve) => cmd.signal!.addEventListener("abort", resolve, { once: true }));
      return { exitCode: null, stdout: "", stderr: "", ...end };
    });
    let starts = 0;
    const sandbox: Sandbox = { ...questioned, async run(cmd) {
      if (cmd.signal?.aborted === true) return { exitCode: null, stdout: "", stderr: "", timedOut: false, cancelled: true };
      const result = await questioned.run(cmd);
      // Where the body starts first, both calls start it before one of them asks.
      if (cmd.args?.includes("-e") !== true && ++starts === 2) await isAsked;
      return result;
    } };
    const runner = createSandboxCapabilityRunner(sandbox);
    const code = { toolName: "t", description: "t", inputSchema: { type: "object" }, tests: [], code: "function run(){ return { ran: true }; }" };
    const stopped = runner.run(code, {}, { signal: stop.signal }).then(() => "answered", () => "ended");
    const beside = runner.run(code, {}, { signal: new AbortController().signal }).then(JSON.stringify, String);
    await isAsked;
    await new Promise((resolve) => setTimeout(resolve, 20)); // the call beside it now waits for the same question
    expect(questions).toBe(1);
    stop.abort();
    expect(await beside).toBe('{"ran":true}');
    expect(await stopped).toBe("ended");
    // The call that goes on asked for itself, so there is no further start that node refuses.
    expect(bodyRuns(node.runs)).toEqual([...(asksFirst ? [] : [[FLAG, NO_WASM], [FLAG, NO_WASM]]), [FLAG, "--jitless"]]);
  });

  it("node rejects --no-expose-wasm and the question about --jitless gets no answer: refused, and the body did not run", async () => {
    const node = rejectingNode("undefined,undefined");
    const warnings = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    try {
      const sandbox = answering(node.sandbox, "--jitless", () => Promise.reject(new Error("not allowed here")));
      await expect(executeForgedToolInSandbox(sandbox, NODE_SPEC, RAN, {})).rejects.toThrow(/^forge-sandbox: refused: the sandbox's node rejects --no-expose-wasm .*and the body did not run\./);
      expect(bodyRuns(node.runs)).toEqual([[FLAG, NO_WASM]]); // node refused this start
    } finally {
      warnings.mockRestore();
    }
  });

  it("a start that ends like node's refusal, in a sandbox that answers no question: says that it is not known whether the body ran, and starts it once", async () => {
    const node = rejectingNode("undefined,undefined");
    const warnings = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    try {
      const silent = answering(answering(node.sandbox, "--jitless", () => Promise.reject(new Error("no"))), NO_WASM, () => Promise.reject(new Error("no")));
      const message = await executeForgedToolInSandbox(silent, NODE_SPEC, RAN, {}).then(String, (error: Error) => error.message);
      expect(message).toMatch(/^forge-sandbox: refused: .*it is not known whether the forged body ran\. It was not started again\./);
      expect(message).not.toContain("did not run");
      expect(warnings.mock.calls.map(([warning]) => warning)).toEqual([message]);
      expect(bodyRuns(node.runs)).toEqual([[FLAG, NO_WASM]]);
      expect(await runForgedTestInSandbox(silent, NODE_SPEC, RAN, { name: "throws", input: {}, assertion: "throws", expected: null })).toBe(false);
    } finally {
      warnings.mockRestore();
    }
  });

  it("a body that ran and failed with node's flag words on stderr is its own failure: it runs once, never again with --jitless", async () => {
    const runs: SandboxRunCommand[] = [];
    const ran: Sandbox = {
      ...rejectingNode("undefined,undefined").sandbox,
      async run(cmd) {
        runs.push(cmd);
        // This node accepts both flags (and would pass a --jitless probe); the body itself exits 1 with those words.
        if (cmd.args?.includes("-e") === true) return { exitCode: 0, stdout: "undefined,undefined", stderr: "", timedOut: false };
        return { exitCode: 1, stdout: "", stderr: `Error: bad option: ${NO_WASM}\n`, timedOut: false };
      }
    };
    await expect(executeForgedToolInSandbox(ran, NODE_SPEC, "function tool(input) { return input; }", {})).rejects.toThrow(/^forge-sandbox: tool exited 1: Error: bad option/);
    expect(bodyRuns(runs)).toEqual([[FLAG, NO_WASM]]);
    expect(probes(runs)).toEqual(asksFirst ? [[FLAG, NO_WASM]] : []);
  });

  it("a node that rejects --no-expose-wasm and keeps WebAssembly with --jitless runs no forged body: refused by name, no test passes (a throws test too), one warning", async () => {
    const node = rejectingNode("object,object");
    const throwing = "function tool(input) { throw new Error('no ' + input.n); }";
    const warnings = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    try {
      await expect(executeForgedToolInSandbox(node.sandbox, NODE_SPEC, "function tool(input) { return input.n; }", { n: 1 })).rejects.toThrow(
        /^forge-sandbox: refused: the sandbox's node rejects --no-expose-wasm and does not show WebAssembly turned off with --jitless, so it cannot run a forged node body without WebAssembly, and the body did not run\./
      );
      expect(await runForgedTestInSandbox(node.sandbox, NODE_SPEC, throwing, { name: "throws", input: { n: 1 }, assertion: "throws", expected: null })).toBe(false);
      expect(await runForgedTestInSandbox(node.sandbox, NODE_SPEC, "function tool(input) { return input.n; }", { name: "one", input: { n: 1 }, assertion: "equals", expected: 1 })).toBe(false);
      // No body ever started without one of the two flags.
      expect(bodyRuns(node.runs).every((args) => args.join(" ") === `${FLAG} ${NO_WASM}`)).toBe(true);
      // A forge's test sees only a fail, so the process is told why, once per sandbox.
      expect(warnings.mock.calls.map(([message]) => String(message).split(",")[0])).toEqual([
        "forge-sandbox: refused: the sandbox's node rejects --no-expose-wasm and does not show WebAssembly turned off with --jitless"
      ]);
    } finally {
      warnings.mockRestore();
    }
    // Control: a body that really ran and threw still passes its throws test.
    const ran: Sandbox = { ...node.sandbox, async run() { return { exitCode: 1, stdout: "", stderr: "Error: no 1", timedOut: false }; } };
    expect(await runForgedTestInSandbox(ran, NODE_SPEC, throwing, { name: "throws", input: { n: 1 }, assertion: "throws", expected: null })).toBe(true);
  });
});

describe("control: a hand-written tool never runs through the forged context", () => {
  it("a person's tool, an Omega built-in identity and a local-provenance tool run as written, beside a forge", async () => {
    const seen: string[] = [];
    const handWritten = (name: string, annotations?: ToolAnnotations) =>
      defineTool({
        name,
        description: `${name}: hand-written`,
        inputSchema: { type: "object", properties: { text: { type: "string" } } },
        ...(annotations !== undefined ? { annotations } : {}),
        execute: () => {
          seen.push(name); // a closure the author's code holds
          return { name, calls: seen.length, hostMark: typeof host[HOST_MARK] };
        }
      });
    const tools = [
      handWritten("person_tool"),
      handWritten("file_read", withBuiltInToolIdentity("file_read", { readOnly: true })),
      handWritten("local_tool", { provenance: { kind: "local", source: "this test" } })
    ];
    const names = tools.map((tool) => tool.name);
    const callsOf = (request: ModelRequest) => request.messages.filter((m) => m.role === "assistant").flatMap((m) => m.toolCalls ?? []);
    const model = functionModel({
      id: "scripted-agent",
      respond: (request) => {
        const next = names[callsOf(request).length];
        return next !== undefined ? { toolCalls: [{ id: `c-${next}`, name: next, arguments: { text: "x" } }] } : "done";
      }
    });
    const forge = new RuntimeToolForge({ codegen: writer(MARK, MARK_TESTS, MARK_SCHEMA), store: new InMemoryForgedToolStore([record("tag_text", MARK)]) });
    const app = createOmega({
      agents: [agent({ name: "Hand", instructions: "Use tools.", model: "scripted-agent", tools: names })],
      providers: [model],
      tools,
      toolForgeEngine: forge,
      maxTurns: 6
    });
    const result = await app.run("Call each tool once.");
    expect(result.toolResults.map((r) => [r.ok, r.content])).toEqual([
      [true, { name: "person_tool", calls: 1, hostMark: "string" }],
      [true, { name: "file_read", calls: 2, hostMark: "string" }],
      [true, { name: "local_tool", calls: 3, hostMark: "string" }]
    ]);
    expect(seen).toEqual(names);
  });
});
