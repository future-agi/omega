import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import {
  agent, agentStep, ASK_AGENT_RESULT_TOOL_NAME, ASK_AGENT_TOOL_NAME, createOmega, defineWorkflow, inputStep,
  outputStep, waitStep, workflowEdge, type JsonObject, type ModelResponse
} from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { listInterrupts, resolveInterrupt, resolveInterrupts, StudioClient, type StudioRunView } from "@omega/studio-protocol/client";
import { loadWorkflowEntry } from "../project/kinds/workflow.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

// Under omega serve the front decides the preset of every run start; these runs use none.
const PRESET_DECISION = JSON.stringify([{ id: null, readable: true }]);
const OWNER = "a".repeat(64), DECIDER = "b".repeat(64);
const ANSWER = "Answer from the desk.";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function fixture(mode: "single" | "batch") {
  const handles = new Map<string, string>();
  const call = (name: string, args: JsonObject): ModelResponse => ({ content: "", toolCalls: [{ id: name, name, arguments: args }] });
  const model = functionModel({ id: "ask-decision-update-fixture", respond: (request) => {
    if (request.agent.id === "desk") return ANSWER;
    const input = request.messages.filter((message) => message.role === "user").at(-1)?.content;
    const tool = request.messages.filter((message) => message.role === "tool").at(-1);
    if (input === "owner" || input === "decider") {
      if (tool === undefined) return call(ASK_AGENT_TOOL_NAME, { agent: "desk", request: "Check the desk.", wait: "handle" });
      const result = (typeof tool.content === "string" ? JSON.parse(tool.content) : tool.content) as JsonObject;
      if (result.status === "running" && typeof result.askId === "string") handles.set(input, result.askId);
    } else if (tool === undefined && (input === "Collect decider" || input === "Collect owner")) {
      const handle = handles.get(input === "Collect decider" ? "decider" : "owner");
      if (handle !== undefined) return call(ASK_AGENT_RESULT_TOOL_NAME, { askId: handle, timeoutMs: 2000 });
    }
    return "Fixture completed.";
  } });
  const caller = agent({ id: "caller", name: "Caller", instructions: "Ask the desk.", model: model.id, memory: false });
  const desk = agent({ id: "desk", name: "Desk", instructions: "Reply.", model: model.id, memory: false });
  const wait = (id: string) => waitStep(id, { resumeKey: id, config: { answerSchema: { type: "string" } } });
  const waits = mode === "batch" ? ["answer", "confirm"] : ["answer"];
  const definition = defineWorkflow({ id: "ask-decision-update", name: "Ask across an interrupt decision",
    steps: [inputStep(), agentStep("send", caller, { config: { inputFrom: "input" } }), ...waits.map(wait),
      agentStep("collect-decider", caller, { config: { input: "Collect decider" } }), wait("followup"),
      agentStep("collect-owner", caller, { config: { input: "Collect owner" } }), outputStep("side")],
    edges: [workflowEdge("input", "send"), ...waits.flatMap((id) => [workflowEdge("send", id), workflowEdge(id, "collect-decider")]),
      workflowEdge("collect-decider", "followup"), workflowEdge("followup", "collect-owner")]
  });
  const app = createOmega({ providers: [model], agents: [caller, desk], autoTracing: false });
  const entry = { id: definition.workflow.id, kind: "workflow" as const, label: "Ask and collect", source: { module: "./workflow.ts", export: "workflow" },
    body: loadWorkflowEntry(definition, { module: { app }, where: "./workflow.ts#workflow" }) };
  const devStore = await StudioDevStore.open({ location: ":memory:" });
  cleanups.push(() => devStore.close());
  const server = await startStudioServer({
    project: { name: entry.id, root: fileURLToPath(new URL("../..", import.meta.url)), source: "manifest", secretValues: [], entries: [entry] },
    devStore, identity: { mode: "serve", deployment: null, authHandlers: false }, privateAskPrincipal: true
  });
  cleanups.push(() => server.close());
  const client = (principal: string) => new StudioClient({ baseUrl: server.url, token: server.token, fetch: (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set("x-omega-ask-principal", principal);
    headers.set("x-omega-checkpoint-read", "1");
    headers.set("x-omega-preset-decision", PRESET_DECISION);
    return fetch(input, { ...init, headers });
  } });
  const owner = client(OWNER), decider = client(DECIDER);
  const thread = await owner.createThread({ entryId: entry.id });
  const seed = await decider.runOnThread(thread.id, { input: "decider" });
  expect(seed.status).toBe("waiting");
  expect(handles.get("decider")).toMatch(/^ask_/);
  await decider.cancel(seed.id);
  const original = await owner.runOnThread(thread.id, { input: "owner" });
  expect(original.status).toBe("waiting");
  expect(handles.get("owner")).toMatch(/^ask_/);
  expect(handles.get("owner")).not.toBe(handles.get("decider"));
  expect(devStore.policies.get(original.id)?.askPrincipal).toBe(OWNER);
  return { owner, decider, devStore, thread, original, waits, handles };
}

function expectCollection(run: StudioRunView, handle: string | undefined, allowed: boolean) {
  const collected = run.askCalls?.find((row) => row.toolName === ASK_AGENT_RESULT_TOOL_NAME && row.result?.askId === handle);
  expect.soft({ status: collected?.ask.status, code: collected?.ask.code, answer: collected?.result?.answer }).toEqual(allowed
    ? { status: "done", code: null, answer: ANSWER }
    : { status: "refused", code: "ask_unknown_handle", answer: undefined });
}

const answer = { decision: "answer", answer: "Proceed" } as const;
const cases = [
  ["single", "update"], ["batch", "update"], ["single", "goto"], ["batch", "goto"], ["single", "plain"], ["batch", "plain"]
] as const;

it.each(cases)("a %s interrupt decision with %s uses the expected ask principal", async (mode, change) => {
  const { owner, decider, devStore, thread, original, waits, handles } = await fixture(mode);
  const { interrupts } = await listInterrupts(owner, { runId: original.id, status: "pending" });
  expect(interrupts.map(({ nodeId }) => nodeId).sort()).toEqual(waits);

  const stateWrite = change !== "plain";
  let carriedId: string;
  if (change === "goto") {
    // Native thread commands carry goto. A resume map answering two waits takes the batch decision path.
    const resume = mode === "batch" ? Object.fromEntries(interrupts.map(({ id }) => [id, answer.answer])) : answer.answer;
    const path = `/studio/v1/threads/${encodeURIComponent(thread.id)}/runs`;
    carriedId = (await decider.send<StudioRunView>("POST", path, { command: { resume, goto: "side" } })).id;
  } else {
    const decision = { ...answer, ...(change === "update" ? { update: { note: "edited" } } : {}) };
    if (mode === "batch") {
      const { receipts } = await resolveInterrupts(decider, { resolutions: interrupts.map(({ id }, index) => ({
        interruptId: id, ...(index === 0 ? decision : answer)
      })) });
      expect(receipts.map(({ interruptId }) => interruptId)).toEqual(interrupts.map(({ id }) => id));
      carriedId = (await decider.threadState(thread.id)).runId!;
    } else {
      carriedId = (await resolveInterrupt(decider, interrupts[0]!.id, decision)).run.id;
    }
  }
  const carried = await decider.getRun(carriedId);
  if (change === "goto") expect(carried.steps).toContainEqual(expect.objectContaining({ nodeId: "side", status: "succeeded" }));
  if (stateWrite) {
    expect(carried.lineage).toMatchObject({ relation: "fork", parentRunId: original.id });
    expect(carried.id).not.toBe(original.id);
  } else {
    expect(carried.id).toBe(original.id);
  }
  expect(carried.threadId).toBe(thread.id);
  expect(carried.status).toBe("waiting");
  expect.soft(devStore.policies.get(carried.id)?.askPrincipal).toBe(stateWrite ? DECIDER : OWNER);
  expectCollection(carried, handles.get("decider"), stateWrite);

  // The original caller resumes the same run to try their own handle, with no new state write.
  const followup = await listInterrupts(owner, { runId: carried.id, status: "pending" });
  expect(followup.interrupts.map(({ nodeId }) => nodeId)).toEqual(["followup"]);
  const { run: finished } = await resolveInterrupt(owner, followup.interrupts[0]!.id, answer);
  expect(finished).toMatchObject({ id: carried.id, status: "succeeded" });
  expectCollection(await owner.getRun(finished.id), handles.get("owner"), !stateWrite);
});
