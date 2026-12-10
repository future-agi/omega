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

describe("Studio Chat around an ordinary thread run", () => {
  it("keeps the thread's default Chat branch on Chat replies after an ordinary run", async () => {
    const { api, run, threadId } = await completedThreadRun();
    const view = await api.chat(threadId);
    expect(view.leaf).not.toBe(run.id);
    expect(view.transcript).toEqual([]);
  });

  it("does not retry an ordinary run as a Chat reply, so its subagent model choice is not dropped", async () => {
    const { api, run, threadId } = await completedThreadRun();
    await expect(api.retryChatReply(threadId, run.id)).rejects.toMatchObject({ code: "not_found" });
  });
});
