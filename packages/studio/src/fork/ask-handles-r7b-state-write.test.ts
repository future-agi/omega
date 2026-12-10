import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { agent, agentStep, ASK_AGENT_RESULT_TOOL_NAME, ASK_AGENT_TOOL_NAME, createOmega, defineWorkflow, inputStep,
  waitStep, workflowEdge, type JsonObject, type ModelResponse } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { listInterrupts, resolveInterrupt, StudioClient, type StudioRunView } from "@omega/studio-protocol/client";
import { loadWorkflowEntry } from "../project/kinds/workflow.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

// Under omega serve the front decides the preset of every run start; these runs use none.
const PRESET_DECISION = JSON.stringify([{ id: null, readable: true }]);
const OWNER = "a".repeat(64), OTHER = "b".repeat(64);
const ANSWER = "Answer from the desk.";
const clients = { owner: OWNER, other: OTHER };
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function fixture(wait: boolean) {
  let handle: string | undefined;
  const call = (name: string, args: JsonObject): ModelResponse => ({ content: "", toolCalls: [{ id: name, name, arguments: args }] });
  const model = functionModel({ id: "ask-state-write-fixture", respond: (request) => {
    if (request.agent.id === "desk") return ANSWER;
    const input = request.messages.filter((message) => message.role === "user").at(-1)?.content;
    const tool = request.messages.findLast((message) => message.role === "tool");
    if (input === "Send") {
      if (tool === undefined) return call(ASK_AGENT_TOOL_NAME, { agent: "desk", request: "Check the desk.", wait: "handle" });
      const result = (typeof tool.content === "string" ? JSON.parse(tool.content) : tool.content) as JsonObject;
      if (result.status === "running" && typeof result.askId === "string") handle = result.askId;
    } else if (input === "Collect" && tool === undefined && handle !== undefined) {
      return call(ASK_AGENT_RESULT_TOOL_NAME, { askId: handle, timeoutMs: 1000 });
    }
    return "Fixture completed.";
  } });
  const caller = agent({ id: "caller", name: "Caller", instructions: "Ask the desk.", model: model.id, memory: false });
  const desk = agent({ id: "desk", name: "Desk", instructions: "Reply.", model: model.id, memory: false });
  const definition = defineWorkflow({ id: "ask-state-write", name: "Ask across a state write",
    steps: [inputStep(), agentStep("send", caller, { config: { inputFrom: "input" } }),
      ...(wait ? [waitStep("answer", { resumeKey: "answer", config: { answerSchema: { type: "string" } } })] : []),
      agentStep("collect", caller, { config: { input: "Collect" } })],
    edges: [workflowEdge("input", "send"), ...(wait ? [workflowEdge("send", "answer"), workflowEdge("answer", "collect")]
      : [workflowEdge("send", "collect")])]
  });
  const app = createOmega({ providers: [model], agents: [caller, desk], autoTracing: false });
  const entry = { id: definition.workflow.id, kind: "workflow" as const, label: "Ask and collect", source: { module: "./workflow.ts", export: "workflow" },
    body: loadWorkflowEntry(definition, { module: { app }, where: "./workflow.ts#workflow" }) };
  const devStore = await StudioDevStore.open({ location: ":memory:" });
  cleanups.push(() => devStore.close());
  const server = await startStudioServer({ project: { name: "ask-state-write", root: fileURLToPath(new URL("../..", import.meta.url)), source: "manifest", secretValues: [], entries: [entry] },
    devStore, identity: { mode: "serve", deployment: null, authHandlers: false }, privateAskPrincipal: true });
  cleanups.push(() => server.close());
  const client = (principal: string) => new StudioClient({ baseUrl: server.url, token: server.token, fetch: (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set("x-omega-ask-principal", principal);
    headers.set("x-omega-checkpoint-read", "1");
    headers.set("x-omega-preset-decision", PRESET_DECISION);
    return fetch(input, { ...init, headers });
  } });
  const owner = client(OWNER), other = client(OTHER);
  const thread = await owner.createThread({ entryId: entry.id });
  const parent = await owner.runOnThread(thread.id, { input: "Send" });
  expect(handle).toEqual(expect.any(String));
  return { owner, other, devStore, thread, parent };
}

function expectCollection(run: StudioRunView, allowed: boolean) {
  expect(run.status).toBe("succeeded");
  const call = run.askCalls?.find((row) => row.toolName === ASK_AGENT_RESULT_TOOL_NAME);
  expect({ status: call?.ask?.status, code: call?.ask?.code }).toEqual(allowed ? { status: "done", code: null } : { status: "refused", code: "ask_unknown_handle" });
  if (allowed) expect(call?.result).toMatchObject({ answer: ANSWER });
  else expect(call?.result).not.toHaveProperty("answer");
}

it.each(["owner", "other"] as const)("an interrupt answer with an update forks as the %s caller", async (writer) => {
  const f = await fixture(true);
  const { interrupts } = await listInterrupts(f.owner, { runId: f.parent.id });
  const result = await resolveInterrupt(f[writer], interrupts[0]!.id, { decision: "answer", answer: "Proceed", update: { note: "edited" } });
  const run = await f[writer].getRun(result.run!.id);
  expect(run.id).not.toBe(f.parent.id);
  expect(run.threadId).toBe(f.thread.id);
  expectCollection(run, writer === "owner");
  expect(f.devStore.policies.get(run.id)?.askPrincipal).toBe(clients[writer]);
});

it.each([["owner", "owner"], ["other", "other"], ["owner", "other"]] as const)(
  "a state write by %s continued by %s respects the ask principal", async (writer, continuer) => {
    const f = await fixture(false);
    const checkpointId = f.parent.checkpoints.findLast((point) => point.nextNodeIds.includes("collect"))!.id;
    const result = await f[writer].updateThreadState(f.thread.id, { checkpointId, asNode: "send", values: { note: "edited" } });
    expect(result.run.status).toBe("paused");
    expect(result.run.threadId).toBe(f.thread.id);
    await f[continuer].continueRun(result.run.id);
    const run = await f[continuer].getRun(result.run.id);
    expectCollection(run, writer === "owner" && continuer === "owner");
    expect(f.devStore.policies.get(run.id)?.askPrincipal).toBe(clients[writer]);
  }
);
