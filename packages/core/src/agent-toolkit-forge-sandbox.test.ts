import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { createFullAccessAgentToolkit } from "./agent-toolkit.js";
import { sandboxedForgeBody } from "./agent-toolkit-forge.js";
import { InMemoryForgedToolStore, makeForgedToolRecord } from "./forged-tool-persistence.js";
import { createReversibleToolRegistry } from "./tool-self-extension.js";
import { createOmega } from "./framework.js";
import { ToolRegistry } from "./tools.js";
import type {
  AgentSpec,
  JsonObject,
  ModelProvider,
  ModelRequest,
  ModelResponse,
  Sandbox,
  SandboxCommand,
  SandboxCommandResult,
  ToolExecutionContext
} from "./types.js";

/** A sandbox port that records what it was asked to run and answers like the forged script would. */
function recordingSandbox(answer: (input: JsonObject) => unknown) {
  const written: Array<{ path: string; content: string }> = [];
  const runs: SandboxCommand[] = [];
  const sandbox = {
    async writeFile(path: string, content: string) {
      written.push({ path, content });
    },
    async run(command: SandboxCommand): Promise<SandboxCommandResult> {
      // Omega's own question about node's flags is no run of a tool; this sandbox gives it no useful answer.
      if (command.args?.includes("-e") !== true) runs.push(command);
      const input = JSON.parse(command.env?.OMEGA_FORGE_INPUT ?? "{}") as JsonObject;
      return { exitCode: 0, stdout: `\n${JSON.stringify(answer(input))}`, stderr: "", timedOut: false } as SandboxCommandResult;
    }
  } as unknown as Sandbox;
  return { sandbox, written, runs };
}

const ctx = {} as unknown as ToolExecutionContext;
const DOUBLE = "function double(input) { return { doubled: input.x * 2 }; }";
/** forge_tool requires a smoke test (ForgeNoTestsError without one); this one passes for DOUBLE. */
const DOUBLE_SMOKE = { input: { x: 2 }, expected: { doubled: 4 } };

describe("forge_tool with a forge sandbox", () => {
  it("runs the smoke test and the forged tool in the sandbox, not in-process", async () => {
    const port = recordingSandbox((input) => ({ doubled: Number(input.x) * 2 }));
    const kit = createFullAccessAgentToolkit({ forgeSandbox: port.sandbox, enableToolSearch: false });
    const forge = kit.registry.get("forge_tool")!;
    const forged = await forge.execute(
      { name: "double", code: DOUBLE, smokeTest: { input: { x: 2 }, expected: { doubled: 4 } } },
      ctx
    );
    expect(forged).toMatchObject({ ok: true, attached: true, sandboxed: true });
    expect(port.runs.map((run) => run.command)).toEqual(["node"]);
    expect(port.written[0]?.content).toContain(DOUBLE);

    const result = await kit.registry.get("double")!.execute({ x: 21 }, ctx);
    expect(result).toEqual({ doubled: 42 });
    expect(port.runs).toHaveLength(2);
    expect(JSON.parse(port.runs[1]!.env!.OMEGA_FORGE_INPUT!)).toEqual({ x: 21 });
  });

  it("still rejects a forged tool whose sandboxed smoke test fails", async () => {
    const port = recordingSandbox(() => ({ doubled: 0 }));
    const kit = createFullAccessAgentToolkit({ forgeSandbox: port.sandbox });
    const forged = await kit.registry.get("forge_tool")!.execute(
      { name: "double", code: DOUBLE, smokeTest: { input: { x: 2 }, expected: { doubled: 4 } } },
      ctx
    );
    expect(forged).toMatchObject({ ok: false });
    expect(kit.registry.get("double")).toBeUndefined();
  });
});

describe("forgeSandbox covers tools synced from a shared store", () => {
  // A record forged in-process (by a teammate without a sandbox, or before forgeSandbox existed): no
  // runtime spec. In-process it answers "in-process"; the recording sandbox answers "sandboxed".
  const legacy = () =>
    makeForgedToolRecord({ name: "legacy", description: "a pure forged tool", code: 'function legacy(input) { return { where: "in-process" }; }' });

  it("runs a pure record from the store in the sandbox when the toolkit is built", async () => {
    const port = recordingSandbox(() => ({ where: "sandboxed" }));
    const store = new InMemoryForgedToolStore([legacy()]);
    const kit = createFullAccessAgentToolkit({ forgedToolStore: store, forgeSandbox: port.sandbox, enableToolSearch: false });
    expect(await kit.registry.get("legacy")!.execute({ x: 1 }, ctx)).toEqual({ where: "sandboxed" });
    expect(port.runs).toHaveLength(1);
    expect(port.written[0]?.content).toContain("function legacy(input)");
    // The shared record is left as it was, so a teammate without a sandbox can still load it.
    expect(store.load()[0]?.runtime).toBeUndefined();
  });

  it("runs a pure record pulled in by sync_tools in the sandbox", async () => {
    const port = recordingSandbox(() => ({ where: "sandboxed" }));
    const store = new InMemoryForgedToolStore();
    const kit = createFullAccessAgentToolkit({ forgedToolStore: store, forgeSandbox: port.sandbox, enableToolSearch: false });
    store.save([legacy()]);
    expect(await kit.registry.get("sync_tools")!.execute({}, ctx)).toMatchObject({ ok: true, added: ["legacy"] });
    expect(await kit.registry.get("legacy")!.execute({}, ctx)).toEqual({ where: "sandboxed" });
    expect(port.runs).toHaveLength(1);
  });

  it("skips a pure record that defines no function instead of running it in-process", async () => {
    const port = recordingSandbox(() => ({ where: "sandboxed" }));
    const broken = makeForgedToolRecord({ name: "broken", description: "no function", code: "42" });
    const store = new InMemoryForgedToolStore([broken]);
    const kit = createFullAccessAgentToolkit({ forgedToolStore: store, forgeSandbox: port.sandbox, enableToolSearch: false });
    expect(kit.registry.get("broken")).toBeUndefined();
    expect(await kit.registry.get("sync_tools")!.execute({}, ctx)).toMatchObject({ ok: true, added: [], skipped: ["broken"] });
  });

  it("calls a function of several parameters with the input's values, as in-process", () => {
    const body = sandboxedForgeBody("function add(a, b) { return a + b; }")!;
    // eslint-disable-next-line no-new-func
    const tool = new Function(`${body}\nreturn tool;`)() as (input: JsonObject) => unknown;
    expect(tool({ a: 2, b: 3 })).toBe(5);
    const single = new Function(`${sandboxedForgeBody("const double = (input) => input.x * 2;")!}\nreturn tool;`)() as (input: JsonObject) => unknown;
    expect(single({ x: 4 })).toBe(8);
  });
});

describe("attachTo follows a rollback", () => {
  it.each(["toolkit", "standard"])("removes a rolled-back forged tool from a %s attachTo registry", async (kind) => {
    const app = kind === "toolkit" ? createReversibleToolRegistry() : new ToolRegistry();
    const own = { name: "mine", description: "the app's own", inputSchema: { type: "object", properties: {} }, execute: () => "mine" };
    app.register(own);
    const kit = createFullAccessAgentToolkit({ attachTo: app, enableToolSearch: false });
    await kit.registry.get("forge_tool")!.execute({ name: "double", code: DOUBLE, smokeTest: DOUBLE_SMOKE }, ctx);
    expect(app.get("double")).toBeDefined();
    expect(kit.registry.unregister("double")).toBe(true);
    expect(app.get("double")).toBeUndefined();
    // A name the app registered itself is never pulled by the toolkit's rollback.
    kit.registry.register({ ...own, execute: () => "kit" });
    kit.registry.unregister("mine");
    expect(app.get("mine")).toBe(own);
  });

  it("leaves an attachTo target without unregister alone", async () => {
    const appTools = new ToolRegistry();
    const attachTo = { get: appTools.get.bind(appTools), register: appTools.register.bind(appTools) };
    const kit = createFullAccessAgentToolkit({ attachTo, enableToolSearch: false });
    await kit.registry.get("forge_tool")!.execute({ name: "double", code: DOUBLE, smokeTest: DOUBLE_SMOKE }, ctx);
    expect(kit.registry.unregister("double")).toBe(true);
    expect(kit.registry.get("double")).toBeUndefined();
    expect(appTools.get("double")).toBeDefined();
  });
});

describe("toolkit tools reach the app", () => {
  it("toolkit.tools is a live view that includes tools forged later", async () => {
    const kit = createFullAccessAgentToolkit({ enableToolSearch: false });
    expect(kit.tools.some((tool) => tool.name === "double")).toBe(false);
    await kit.registry.get("forge_tool")!.execute({ name: "double", code: DOUBLE, smokeTest: DOUBLE_SMOKE }, ctx);
    expect(kit.tools.some((tool) => tool.name === "double")).toBe(true);
  });

  it("with attachTo, an app built on that registry can call a tool forged mid-run", async () => {
    const appTools = new ToolRegistry({ validateInput: true });
    const kit = createFullAccessAgentToolkit({ attachTo: appTools, enableToolSearch: false });
    for (const tool of kit.tools) appTools.register(tool);
    let turn = 0;
    const scripted: ModelProvider = {
      id: "scripted",
      supports: ["text"],
      async generate(_request: ModelRequest): Promise<ModelResponse> {
        turn += 1;
        if (turn === 1) {
          return { content: "", toolCalls: [{ id: "c1", name: "forge_tool", arguments: { name: "double", code: DOUBLE, smokeTest: DOUBLE_SMOKE } }] };
        }
        if (turn === 2) return { content: "", toolCalls: [{ id: "c2", name: "double", arguments: { x: 21 } }] };
        return { content: "42" };
      }
    };
    const agent: AgentSpec = { id: "maker", name: "Maker", instructions: "Make tools.", model: "scripted" };
    const app = createOmega({ providers: [scripted], memory: new InMemoryMemoryStore(), tools: appTools, agents: [agent] });
    const out = await app.run("maker", "double 21");
    expect(out.toolResults.find((result) => result.name === "double")).toMatchObject({ ok: true, content: { doubled: 42 } });
  });
});
