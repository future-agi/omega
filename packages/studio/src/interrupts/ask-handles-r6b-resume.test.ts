import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import {
  agent, agentStep, ASK_AGENT_RESULT_TOOL_NAME, ASK_AGENT_TOOL_NAME, createOmega, defineWorkflow, inputStep,
  waitStep, workflowEdge, type JsonObject, type ModelResponse
} from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { listInterrupts, resolveInterrupt, resolveInterrupts, StudioClient } from "@omega/studio-protocol/client";
import { loadWorkflowEntry } from "../project/kinds/workflow.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

// Under omega serve the front decides the preset of every run start; these runs use none.
const PRESET_DECISION = JSON.stringify([{ id: null, readable: true }]);
const OWNER = "a".repeat(64);
const OTHER = "b".repeat(64);
const ANSWER = "Answer from the desk.";

function fixture(batch: boolean) {
  let askId: string | undefined;
  const results: JsonObject[] = [];
  const call = (name: string, args: JsonObject): ModelResponse => ({ content: "", toolCalls: [{ id: name, name, arguments: args }] });
  const model = functionModel({ id: "ask-resume-fixture", respond: (request) => {
    if (request.agent.id === "desk") return ANSWER;
    const input = request.messages.filter((message) => message.role === "user").at(-1)?.content;
    const tool = request.messages.filter((message) => message.role === "tool").at(-1);
    const result = tool === undefined ? undefined : (typeof tool.content === "string" ? JSON.parse(tool.content) : tool.content) as JsonObject;
    if (input === "Send") {
      if (result === undefined) return call(ASK_AGENT_TOOL_NAME, { agent: "desk", request: "Check the desk.", wait: "handle" });
      if (typeof result.askId === "string") askId = result.askId;
    } else if (input === "Collect") {
      if (result === undefined) return call(ASK_AGENT_RESULT_TOOL_NAME, { askId: askId!, timeoutMs: 2000 });
      results.push(result);
    }
    return "Fixture completed.";
  } });
  const caller = agent({ id: "caller", name: "Caller", instructions: "Ask the desk.", model: model.id, memory: false });
  const desk = agent({ id: "desk", name: "Desk", instructions: "Reply.", model: model.id, memory: false });
  const wait = (id: string) => waitStep(id, { resumeKey: id, config: { answerSchema: { type: "string" } } });
  const definition = defineWorkflow({
    id: "ask-resume", name: "Ask and collect across a wait",
    steps: [inputStep(), agentStep("send", caller, { config: { inputFrom: "input" } }), wait("answer"),
      ...(batch ? [wait("confirm")] : []), agentStep("collect", caller, { config: { input: "Collect" } })],
    edges: [workflowEdge("input", "send"), workflowEdge("send", "answer"), workflowEdge("answer", "collect"),
      ...(batch ? [workflowEdge("send", "confirm"), workflowEdge("confirm", "collect")] : [])]
  });
  const app = createOmega({ providers: [model], agents: [caller, desk], autoTracing: false });
  const entry = { id: "ask-resume", kind: "workflow" as const, label: "Ask and collect", source: { module: "./workflow.ts", export: "workflow" },
    body: loadWorkflowEntry(definition, { module: { app }, where: "./workflow.ts#workflow" }) };
  return { entry, results, handle: () => askId };
}

it.each(["single", "batch"] as const)("collects after a %s interrupt resolution only on the recorded thread and resolving principal", async (mode) => {
  const batch = mode === "batch";
  const { entry, results, handle } = fixture(batch);
  const root = await mkdtemp(path.join(tmpdir(), "omega-studio-ask-resume-"));
  const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  try {
    const project = { name: "ask-resume", root, source: "manifest" as const, secretValues: [], entries: [entry] };
    // This fixture calls the private Studio listener as the front: the Studio bearer token and the front's principal stamp.
    const server = await startStudioServer({ project, devStore, identity: { mode: "serve", deployment: null, authHandlers: false }, privateAskPrincipal: true });
    try {
      const client = (principal: string) => new StudioClient({ baseUrl: server.url, token: server.token, fetch: (input, init) => {
        const headers = new Headers(init?.headers);
        headers.set("x-omega-ask-principal", principal);
        headers.set("x-omega-preset-decision", PRESET_DECISION);
        return fetch(input, { ...init, headers });
      } });
      const owner = client(OWNER), other = client(OTHER);
      const original = await owner.createThread({ entryId: entry.id });
      const foreign = await owner.createThread({ entryId: entry.id });
      const start = async (threadId: string, input: string) => {
        const run = await owner.runOnThread(threadId, { input });
        expect(run.status, JSON.stringify(run)).toBe("waiting");
        return run.id;
      };
      const resolve = async (runId: string, resolver: StudioClient) => {
        const { interrupts } = await listInterrupts(owner, { runId });
        expect(interrupts).toHaveLength(batch ? 2 : 1);
        const answer = { decision: "answer", answer: "Proceed" } as const;
        if (batch) {
          const { receipts } = await resolveInterrupts(resolver, { resolutions: interrupts.map(({ id }) => ({ interruptId: id, ...answer })) });
          expect(receipts.map((receipt) => receipt.runId)).toEqual([runId, runId]);
        } else {
          const response = await resolveInterrupt(resolver, interrupts[0]!.id, answer);
          expect(response.run).toMatchObject({ id: runId, status: "succeeded" });
        }
        expect((await owner.getRun(runId)).status).toBe("succeeded");
        return results.at(-1);
      };
      const sendingRun = await start(original.id, "Send");
      expect(handle()).toMatch(/^ask_/);
      expect(results).toHaveLength(0);
      expect(await resolve(sendingRun, owner)).toMatchObject({ status: "done", askId: handle(), answer: ANSWER });

      const refusals = [await resolve(await start(original.id, "Skip"), other), await resolve(await start(foreign.id, "Skip"), owner)];
      expect(results).toHaveLength(3);
      for (const refusal of refusals) {
        expect(refusal).toMatchObject({ status: "refused", code: "ask_unknown_handle" });
        for (const key of ["answer", "runId", "traceId"]) expect(refusal).not.toHaveProperty(key);
      }
    } finally { await server.close(); }
  } finally {
    devStore.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
