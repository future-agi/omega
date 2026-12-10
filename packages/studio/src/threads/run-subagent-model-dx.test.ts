import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { agent, createAgentTool, createOmega, InMemoryTraceSink } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import { getRunCalls, getRunTotals, getRunTraceTree, StudioClient } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const parentModel = "lead-model";
const defaultChildModel = "researcher-model";
const chosenChildModel = "cheap-model";
const question = "What did you find?";
const reply = "I asked the researcher.";
const usage = (inputTokens: number, outputTokens: number) => ({ inputTokens, outputTokens, totalTokens: inputTokens + outputTokens });
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function serve() {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-subagent-model-dx-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, "lead.mjs"), "export {};\n");
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "lead", kind: "agent", module: "./lead.mjs", export: "lead" }]
  }));

  const leadProvider = scriptedModel({ id: parentModel, stream: true, turns: [
    { toolCalls: [{ id: "research-call", name: "ask_researcher", arguments: { question } }], usage: usage(10, 2) },
    { content: reply, usage: usage(14, 4) }
  ] });
  const defaultProvider = scriptedModel({ id: defaultChildModel, turns: ["Default model."] });
  const chosenProvider = scriptedModel({ id: chosenChildModel, stream: true, turns: [
    { content: "The researcher answered.", usage: usage(20, 7) }
  ] });
  const researcher = agent({ id: "researcher", name: "Researcher", model: defaultChildModel, instructions: "Answer.", memory: false });
  const childApp = createOmega({ providers: [defaultProvider, chosenProvider], agents: [researcher], autoTracing: false });
  const askResearcher = createAgentTool({
    app: childApp, agentId: "researcher", name: "ask_researcher", description: "Ask the researcher.",
    inputSchema: { type: "object", properties: { question: { type: "string" } }, required: ["question"] },
    mapInput: (input) => String(input.question), selectOutput: (output) => String(output.content)
  });
  const lead = agent({ id: "lead", name: "Lead", model: parentModel, instructions: "Delegate.", memory: false, tools: [askResearcher] });
  const app = createOmega({ providers: [leadProvider, chosenProvider], agents: [lead], trace: new InMemoryTraceSink() });
  const { project } = await loadStudioProject(discoverStudioProject(dir), { importModule: async () => ({ lead, app }) });
  expect(project.entries[0]?.loadError).toBeUndefined();
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  cleanups.push(async () => { await store.close(); });
  const server = await startStudioServer({ project, devStore: store });
  cleanups.push(() => server.close());
  return { api: new StudioClient({ baseUrl: server.url, token: server.token }), leadProvider, defaultProvider, chosenProvider };
}

const fixed = { subagentModelPolicy: { mode: "fixed" }, subagentModelId: chosenChildModel } as const;

async function completedThreadRun() {
  const { api, leadProvider, defaultProvider, chosenProvider } = await serve();
  const thread = await api.createThread({ entryId: "lead" });
  const run = await api.runOnThread(thread.id, { input: question, ...fixed });
  expect(run).toMatchObject({ status: "succeeded", subagentModel: { effective: chosenChildModel } });
  expect([leadProvider.calls, chosenProvider.calls, defaultProvider.calls]).toEqual([2, 1, 0]);
  return { api, threadId: thread.id, run };
}

describe("Studio subagent model errors and run views", () => {
  it.each([
    { label: "a whitespace-containing id", modelIds: [chosenChildModel, "bad id"] },
    { label: "an empty list", modelIds: [] }
  ])("returns HTTP 400 subagent_model_invalid for $label", async ({ modelIds }) => {
    const { api, leadProvider, chosenProvider } = await serve();
    await expect(api.run({ entry: "lead", input: question, subagentModelPolicy: { mode: "allowed-list", modelIds } }))
      .rejects.toMatchObject({ status: 400, code: "subagent_model_invalid", details: { field: "subagentModelPolicy" } });
    expect((await api.listRuns()).runs).toHaveLength(0);
    expect([leadProvider.calls, chosenProvider.calls]).toEqual([0, 0]);
  });

  it("lists the agent tool's call with its effective model in the run's Calls data", async () => {
    const { api, run } = await completedThreadRun();
    const step = run.steps.find((item) => item.kind === "agent");
    expect(step).toBeDefined();
    const { calls } = await getRunCalls(api, run.id, step!.nodeId);
    const models = calls.filter((item) => item.kind === "model").map(({ call }) => call.model);
    expect(models).toEqual([parentModel, chosenChildModel, parentModel]);
  });

  it("includes the agent tool's model call in the trace tree used by Timing", async () => {
    const { api, run } = await completedThreadRun();
    const tree = await getRunTraceTree(api, run.id);
    const models = tree.nodes.filter((item) => item.kind === "model").map(({ call }) => call.model);
    expect(models).toHaveLength(3);
    expect(models).toContain(chosenChildModel);
  });

  it("includes the agent tool's model call and usage in run totals", async () => {
    const { api, run } = await completedThreadRun();
    const totals = await getRunTotals(api, run.id);
    expect(totals).toMatchObject({ modelCalls: 3, tokens: { input: 44, output: 13, total: 57, reportedCalls: 3 } });
    expect(totals.byModel).toEqual(expect.arrayContaining([
      expect.objectContaining({ model: chosenChildModel, calls: 1, tokens: { input: 20, output: 7, reasoning: 0, total: 27, reportedCalls: 1 } })
    ]));
  });

  it("loads the thread Chat view at the run that called the researcher", async () => {
    const { api, run, threadId } = await completedThreadRun();
    // Chat links to the run as a leaf; a normal thread-run request does not carry a chat.turn input.
    await expect(api.chat(threadId, run.id)).resolves.toMatchObject({
      threadId, leaf: run.id,
      transcript: [{ role: "user", text: question }, { role: "agent", runId: run.id, text: reply }]
    });
  });
});
