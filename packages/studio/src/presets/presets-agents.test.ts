// Run presets on entries built in this test: an agent with two model providers (a preset's model choice
// reaches the provider that answers) and a workflow with two agent nodes (a top-level setting is refused
// because it would be ambiguous; a node's declared field changes only that node's agent). Every model is
// a function model (scripted, deterministic) that records what it was sent.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, workflowEdge, type ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, StudioClientError } from "@omega/studio-protocol";
import { loadChatAgentEntry } from "../chat/agent-kind.js";
import { loadWorkflowEntry } from "../project/kinds/workflow.js";
import type { StudioProject } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const systemOf = (request: ModelRequest) => String(request.messages.find((message) => message.role === "system")?.content ?? "");

function models() {
  const seen: Array<{ readonly provider: string; readonly agent: string; readonly system: string }> = [];
  const make = (id: string) => functionModel({
    id, respond: (request) => { seen.push({ provider: id, agent: request.agent.id, system: systemOf(request) }); return `${id} answered`; }
  });
  return { seen, quick: make("quick-scripted"), careful: make("careful-scripted") };
}

function project(dir: string, providers: ReturnType<typeof models>): StudioProject {
  const helper = agent({ id: "helper", name: "Helper", model: "quick-scripted", instructions: "Help.", memory: false });
  const app = createOmega({ providers: [providers.quick, providers.careful], agents: [helper], trace: new InMemoryTraceSink() });
  const drafter = agent({ id: "drafter", name: "Drafter", model: "quick-scripted", instructions: "Draft.", memory: false });
  const checker = agent({ id: "checker", name: "Checker", model: "quick-scripted", instructions: "Check.", memory: false });
  const pair = defineWorkflow({
    id: "pair", name: "Pair",
    steps: [inputStep("input"), agentStep("draft", drafter), agentStep("check", checker), outputStep("output")],
    edges: [workflowEdge("input", "draft"), workflowEdge("draft", "check"), workflowEdge("check", "output")]
  });
  return {
    name: "presets-agents", root: dir, source: "manifest", secretValues: [],
    entries: [
      { id: "helper", kind: "agent", label: "Helper", source: { module: "./helper.ts", export: "helper" },
        body: loadChatAgentEntry(helper, { module: { app }, where: "./helper.ts#helper" }) },
      { id: "pair", kind: "workflow", label: "Pair", source: { module: "./pair.ts", export: "pair" },
        presetDeclarations: {
          configurable: {
            draft: { type: "object", properties: { instructions: { type: "string", title: "Prompt" } } },
            gone: { type: "object", properties: { x: { type: "string" } } }
          }
        },
        body: loadWorkflowEntry(pair, { module: { app }, where: "./pair.ts#pair" }) }
    ]
  };
}

/** The dev store of the server `start` started last (a test reads a run's stored input from it). */
let lastStore: StudioDevStore;

async function start(providers: ReturnType<typeof models>) {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-presets-agents-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  lastStore = store;
  const server = await startStudioServer({ project: project(dir, providers), devStore: store });
  cleanups.push(() => store.close(), () => server.close());
  return new StudioClient({ baseUrl: server.url, token: server.token });
}

async function refusal(promise: Promise<unknown>): Promise<StudioClientError> {
  try { await promise; } catch (error) { if (error instanceof StudioClientError) return error; throw error; }
  throw new Error("expected a refusal");
}

describe("Run presets: models and multi-agent workflows (function models, scripted, deterministic)", () => {
  it("a preset's model is the provider that answers; the source's model answers without it", async () => {
    const providers = models();
    const api = await start(providers);
    const careful = await api.createPreset("helper", { name: "Careful", config: { model: "careful-scripted" } });
    expect((await api.run({ entry: "helper", input: "hi", preset: { id: careful.id } })).output).toBe("careful-scripted answered");
    expect((await api.run({ entry: "helper", input: "hi" })).output).toBe("quick-scripted answered");
    expect(providers.seen.map((call) => call.provider)).toEqual(["careful-scripted", "quick-scripted"]);
    // A preset naming a model no provider serves is refused before a run is created (model_unknown).
    const missing = await api.createPreset("helper", { name: "Missing", config: { model: "nobody-scripted" } });
    const before = (await api.listRuns()).runs.length;
    const error = await refusal(api.run({ entry: "helper", input: "hi", preset: { id: missing.id } }));
    expect([error.status, error.code]).toEqual([400, "model_unknown"]);
    expect((await api.listRuns()).runs).toHaveLength(before);
    expect(providers.seen).toHaveLength(2);
  });

  it("on two agent nodes a top-level setting is refused; a node's declared field changes only that node's agent", async () => {
    const providers = models();
    const api = await start(providers);
    const catalog = await api.presets("pair");
    expect(catalog.options.agents.map((item) => [item.nodeId, item.agentId])).toEqual([["draft", "drafter"], ["check", "checker"]]);
    expect(catalog.options.nodes.map((item) => item.nodeId)).toEqual(["draft"]);
    expect(catalog.options.problems).toEqual(['configurable names node "gone", which this entry\'s graph does not have']);
    expect(catalog.options.contextSchema).toBeNull();
    const ambiguous = await refusal(api.createPreset("pair", { name: "Both", config: { instructions: "Hmm." } }));
    expect([ambiguous.status, ambiguous.code, ambiguous.details?.path]).toEqual([422, "invalid_preset", "$.config.instructions"]);
    expect(ambiguous.message).toContain("runs 2 agents");
    const noContext = await refusal(api.createPreset("pair", { name: "Ctx", config: { context: { a: 1 } } }));
    expect([noContext.status, noContext.code, noContext.details?.path]).toEqual([422, "invalid_context", "$.config.context"]);
    const gear = await api.createPreset("pair", { name: "Draft tone", config: { nodes: { draft: { instructions: "Draft tersely." } } } });
    const run = await api.run({ entry: "pair", input: "topic", preset: { id: gear.id } });
    expect(run.status).toBe("succeeded");
    expect(providers.seen.map((call) => [call.agent, call.system])).toEqual([["drafter", "Draft tersely."], ["checker", "Check."]]);
    expect(run.metadata ?? {}).not.toHaveProperty("studioPreset");
    expect(run.preset).toEqual({ id: gear.id, name: "Draft tone", version: 1 });
    // A preset of one entry cannot run another.
    const elsewhere = await refusal(api.run({ entry: "helper", input: "x", preset: { id: gear.id } }));
    expect([elsewhere.status, elsewhere.code]).toEqual([400, "invalid_request"]);
  });

  it("each agent node takes its own model, instructions and tools with no declaration (§6.11); other fields still need one", async () => {
    const providers = models();
    const api = await start(providers);
    // `check` declares nothing: its agent's settings are still its own to change, one agent per node.
    const both = await api.createPreset("pair", {
      name: "Both agents",
      config: { nodes: { draft: { instructions: "Draft in French." }, check: { instructions: "Check twice.", model: "careful-scripted" } } }
    });
    const run = await api.run({ entry: "pair", input: "topic", preset: { id: both.id } });
    expect(run.status).toBe("succeeded");
    expect(providers.seen.map((call) => [call.agent, call.provider, call.system])).toEqual([
      ["drafter", "quick-scripted", "Draft in French."], ["checker", "careful-scripted", "Check twice."]
    ]);
    // A field that is not one of the four, on a node that declares nothing, is refused at its path.
    const other = await refusal(api.createPreset("pair", { name: "Other", config: { nodes: { check: { tone: "warm" } } } }));
    expect([other.status, other.code, other.details?.path]).toEqual([422, "invalid_preset", "$.config.nodes.check.tone"]);
    // A node that runs no agent still needs a declaration for anything.
    const input = await refusal(api.createPreset("pair", { name: "Input", config: { nodes: { input: { instructions: "x" } } } }));
    expect([input.status, input.code, input.details?.path]).toEqual([422, "invalid_preset", "$.config.nodes.input"]);
    // Tools stay a subset of the agent's own.
    const tools = await refusal(api.createPreset("pair", { name: "Tools", config: { nodes: { check: { tools: ["rm_rf"] } } } }));
    expect([tools.status, tools.details?.path]).toEqual([422, "$.config.nodes.check.tools[0]"]);
  });

  it("a node that declares configurable fields still takes its agent's other settings with no declaration (what Try this call keeps)", async () => {
    const providers = models();
    const api = await start(providers);
    // `draft` declares only `instructions`; a setting Try this call writes may add the agent's model and temperature.
    const tried = await api.createPreset("pair", {
      name: "Draft as tried", config: { nodes: { draft: { instructions: "Draft tersely.", model: "careful-scripted", temperature: 0.3 } } }
    });
    const run = await api.run({ entry: "pair", input: "topic", preset: { id: tried.id } });
    expect(run.status).toBe("succeeded");
    expect(providers.seen.map((call) => [call.agent, call.provider, call.system])).toEqual([
      ["drafter", "careful-scripted", "Draft tersely."], ["checker", "quick-scripted", "Check."]
    ]);
    // The node's own values are only what it declares: the agent's settings are not passed to its code as node values.
    expect((await lastStore.runs.get(run.id))!.input.metadata?.configurable).toEqual({ draft: { instructions: "Draft tersely." } });
    // Only the agent's settings: no node values at all, as on a node that declares nothing.
    const warm = await api.createPreset("pair", { name: "Warm draft", config: { nodes: { draft: { temperature: 0.7 } } } });
    const warmRun = await api.run({ entry: "pair", input: "topic", preset: { id: warm.id } });
    expect(warmRun.status).toBe("succeeded");
    expect((await lastStore.runs.get(warmRun.id))!.input.metadata).not.toHaveProperty("configurable");
    // A field that is neither declared nor one of the agent's four is still refused, and an agent setting is still checked.
    const other = await refusal(api.createPreset("pair", { name: "Tone", config: { nodes: { draft: { tone: "warm" } } } }));
    expect([other.status, other.code, other.details?.path]).toEqual([422, "invalid_preset", "$.config.nodes.draft.tone"]);
    const hot = await refusal(api.createPreset("pair", { name: "Hot", config: { nodes: { draft: { temperature: "hot" } } } }));
    expect([hot.status, hot.details?.path]).toEqual([422, "$.config.nodes.draft.temperature"]);
  });
});
