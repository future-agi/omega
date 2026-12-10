/**
 * A forged tool is offered from a run's first request (SW-TOOLS-01), and `improve_tool` is offered only where a repair
 * can act (SW-TOOLS-08, core half).
 *
 * Before (8b6271a28): the runtime's per-run set of offered forged tools was filled only after a tool-bearing turn, so
 * the first request of every run lacked the tools the forge had restored from its store or adopted in an earlier run
 * of the same runtime. The model re-forged a tool it already had, the writer was asked again, and the forge answered
 * that the registry refused it. `improve_tool` was offered whenever a forge was set, and with no health ledger, store
 * and `selfHeal` its pass could never repair anything.
 *
 * Scripted models only (`functionModel`), through the public SDK; the store is a `FileForgedToolStore` in a temp dir.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FileForgedToolStore,
  InMemoryForgedToolStore,
  RuntimeToolForge,
  ToolHealthLedger,
  agent,
  createIterativeCodegenFromProvider,
  createOmega,
  runAgent,
  type ModelRequest
} from "./index.js";
import { functionModel, type ScriptedModel } from "./testing.js";

const P95_REPLY = JSON.stringify({
  code: "function p95_latency(input) { const s = [...input.samples].sort((a, b) => a - b); return { p95: s[Math.ceil(0.95 * s.length) - 1] }; }",
  description: "The 95th percentile of latency samples, by nearest rank.",
  tests: [
    { name: "ten samples", input: { samples: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] }, assertion: "equals", expected: { p95: 10 } },
    { name: "one sample", input: { samples: [42] }, assertion: "equals", expected: { p95: 42 } }
  ],
  inputSchema: { samples: { type: "array", items: { type: "number" } } }
});
const WRITER_PROMPT = "You are a tool-forging codegen engine";

function lastUserText(request: ModelRequest): string {
  for (let i = request.messages.length - 1; i >= 0; i -= 1) {
    const message = request.messages[i]!;
    if (message.role === "user") return typeof message.content === "string" ? message.content : JSON.stringify(message.content);
  }
  return "";
}
const offered = (request: ModelRequest | undefined): string[] => (request?.tools ?? []).map((tool) => tool.name);
const calledBefore = (request: ModelRequest, name: string): boolean =>
  request.messages.some((m) => m.role === "assistant" && (m.toolCalls ?? []).some((call) => call.name === name));

/**
 * One scripted provider for the agent and the tool writer: the agent calls an offered p95 tool once, forges one when
 * none is offered, then answers; the writer always returns the p95 tool.
 */
function scripted(samples: number[]): { model: ScriptedModel; writerCalls: () => number; agentRequests: () => ModelRequest[] } {
  let writer = 0;
  const model = functionModel({
    id: "scripted-agent",
    respond: (request) => {
      if (lastUserText(request).startsWith(WRITER_PROMPT)) {
        writer += 1;
        return P95_REPLY;
      }
      if (offered(request).includes("p95_latency") && !calledBefore(request, "p95_latency")) {
        return { toolCalls: [{ id: `p95-${model.calls}`, name: "p95_latency", arguments: { samples } }] };
      }
      if (!offered(request).includes("p95_latency") && !calledBefore(request, "forge_tool")) {
        return { toolCalls: [{ id: `forge-${model.calls}`, name: "forge_tool", arguments: { capability: "p95_latency", reason: "No tool computes a percentile." } }] };
      }
      return "done";
    }
  });
  return {
    model,
    writerCalls: () => writer,
    agentRequests: () => model.requests.filter((request) => !lastUserText(request).startsWith(WRITER_PROMPT))
  };
}

const writerSpec = { id: "tool-writer", name: "Tool writer", instructions: "Write tools.", model: "scripted-agent" };
const forgeFor = (model: ScriptedModel, store: FileForgedToolStore | InMemoryForgedToolStore): RuntimeToolForge =>
  new RuntimeToolForge({ codegen: createIterativeCodegenFromProvider(model, writerSpec), store });
const analyst = (tools?: []) => ({
  id: "latency-analyst",
  name: "Latency analyst",
  instructions: "Answer with numbers a tool computed. If no tool computes it, call forge_tool.",
  model: "scripted-agent",
  ...(tools !== undefined ? { tools } : {})
});

const dirs: string[] = [];
function tempStoreFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "omega-soc-f1-offer-"));
  dirs.push(dir);
  return join(dir, "forged-tools.json");
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("a tool the forge restored from its store is offered on the first request of a new runtime's run", () => {
  it.each([
    ["an explicit tool list (tools: [])", [] as []],
    ["no tool list (every registered tool)", undefined]
  ])("with %s, run 2 calls p95_latency on request 1, with no forge_tool call and no writer call", async (_label, tools) => {
    const storeFile = tempStoreFile();
    const run1 = scripted([120, 95, 310, 101, 99, 250, 102, 97, 400, 110]);
    const out1 = await runAgent(analyst(tools), "Latency samples: 120, 95, 310, 101, 99, 250, 102, 97, 400, 110 ms. What is the p95?", {
      providers: [run1.model],
      toolForgeEngine: forgeFor(run1.model, new FileForgedToolStore(storeFile))
    });
    expect(run1.writerCalls()).toBe(1);
    expect(out1.toolResults.map((r) => r.name)).toEqual(["forge_tool", "p95_latency"]);

    // Run 2: a new forge and a new runtime on the same store file, as a new process builds them.
    const run2 = scripted([5, 1, 9, 3, 7]);
    const out2 = await runAgent(analyst(tools), "New samples: 5, 1, 9, 3, 7 ms. What is the 95th percentile?", {
      providers: [run2.model],
      toolForgeEngine: forgeFor(run2.model, new FileForgedToolStore(storeFile))
    });
    expect(offered(run2.agentRequests()[0])).toContain("p95_latency");
    expect(out2.toolResults.map((r) => r.name)).toEqual(["p95_latency"]);
    expect(out2.toolResults[0]).toMatchObject({ ok: true, content: { p95: 9 } });
    expect(run2.writerCalls()).toBe(0);
  });
});

describe("a tool adopted in one run is offered on the first request of the next run of the same runtime", () => {
  it("app.run twice on one createOmega app: run 2 calls p95_latency on request 1 and never forges", async () => {
    const session = scripted([120, 95, 310, 101, 99, 250, 102, 97, 400, 110]);
    const app = createOmega({
      agents: [agent(analyst([]))],
      providers: [session.model],
      toolForgeEngine: forgeFor(session.model, new InMemoryForgedToolStore())
    });
    const out1 = await app.run("Samples 120, 95, 310, 101, 99, 250, 102, 97, 400, 110 ms. What is the p95?");
    expect(out1.toolResults.map((r) => r.name)).toEqual(["forge_tool", "p95_latency"]);
    const before = session.agentRequests().length;
    const out2 = await app.run("Samples 5, 1, 9, 3, 7 ms. What is the p95?");
    expect(offered(session.agentRequests()[before])).toContain("p95_latency");
    expect(out2.toolResults.map((r) => r.name)).toEqual(["p95_latency"]);
    expect(session.writerCalls()).toBe(1);
  });
});

describe("improve_tool is offered only when the forge can repair (canRepair)", () => {
  const firstOffer = async (forge: RuntimeToolForge): Promise<string[]> => {
    const model = functionModel({ id: "scripted-agent", respond: () => "done" });
    await runAgent(analyst([]), "hello", { providers: [model], toolForgeEngine: forge });
    return offered(model.requests[0]);
  };
  const codegen = { generate: () => null as never };

  it("a forge with no health ledger offers forge_tool and no improve_tool", async () => {
    const forge = new RuntimeToolForge({ codegen });
    expect(await firstOffer(forge)).toEqual(["forge_tool"]);
    expect(forge.canRepair()).toBe(false);
  });

  it("a health ledger and a store without selfHeal: still no improve_tool, since its pass repairs nothing", async () => {
    const forge = new RuntimeToolForge({ codegen, health: new ToolHealthLedger(), store: new InMemoryForgedToolStore() });
    expect(await firstOffer(forge)).toEqual(["forge_tool"]);
    expect(forge.canRepair()).toBe(false);
  });

  it("selfHeal with a health ledger and a store: improve_tool is offered", async () => {
    const forge = new RuntimeToolForge({ codegen, health: new ToolHealthLedger(), store: new InMemoryForgedToolStore(), selfHeal: true });
    expect(await firstOffer(forge)).toEqual(["forge_tool", "improve_tool"]);
    expect(forge.canRepair()).toBe(true);
  });
});
