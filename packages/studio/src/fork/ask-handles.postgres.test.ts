import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { agent, agentStep, ASK_AGENT_RESULT_TOOL_NAME, ASK_AGENT_TOOL_NAME, createOmega, defineWorkflow, inputStep,
  waitStep, workflowEdge, type JsonObject, type ModelResponse } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { listInterrupts, resolveInterrupt, StudioClient, type StudioRunView } from "@omega/studio-protocol/client";
import { loadWorkflowEntry } from "../project/kinds/workflow.js";
import { dropPostgresStudioRunStoreSchema } from "../runs/postgres-run-store.js";
import { openStudioRunStoreUrl } from "../runs/run-store-url.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const OWNER = "a".repeat(64), OTHER = "b".repeat(64);
const ANSWER = "Answer from the desk.";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function fixture(withWaits = false) {
  let handle: string | undefined;
  const call = (name: string, args: JsonObject): ModelResponse => ({ content: "", toolCalls: [{ id: name, name, arguments: args }] });
  const model = functionModel({ id: "postgres-ask-fixture", respond: (request) => {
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
  const pause = (id: string) => waitStep(id, { resumeKey: id, config: { answerSchema: { type: "string" } } });
  const definition = defineWorkflow({ id: "postgres-ask", name: "Ask across Studio replicas",
    steps: [inputStep(), agentStep("prepare", caller, { config: { inputFrom: "input" } }),
      ...(withWaits ? [pause("first"), pause("second")] : []), agentStep("collect", caller, { config: { input: "Collect" } })],
    edges: [workflowEdge("input", "prepare"), ...(withWaits ? [workflowEdge("prepare", "first"), workflowEdge("first", "second"),
      workflowEdge("second", "collect")] : [workflowEdge("prepare", "collect")])]
  });
  const app = createOmega({ providers: [model], agents: [caller, desk], autoTracing: false });
  const entry = { id: definition.workflow.id, kind: "workflow" as const, label: "Ask and collect", source: { module: "./workflow.ts", export: "workflow" },
    body: loadWorkflowEntry(definition, { module: { app }, where: "./workflow.ts#workflow" }) };
  const schema = `omega_ask_${randomUUID().replaceAll("-", "")}`;
  cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
  async function boot() {
    const external = await openStudioRunStoreUrl(url!, { schema, masks: { key: Buffer.alloc(32, 7), deployment: "postgres-ask" } });
    cleanups.push(() => external.close());
    const devStore = await StudioDevStore.open({ location: ":memory:", runs: external.runs, runStore: external.store });
    cleanups.push(() => devStore.close());
    const server = await startStudioServer({ project: { name: "postgres-ask", root: fileURLToPath(new URL("../..", import.meta.url)),
      source: "manifest", secretValues: [], entries: [entry] }, devStore, sharedMasks: external.masks!,
      identity: { mode: "serve", deployment: null, authHandlers: false }, privateAskPrincipal: true });
    cleanups.push(() => server.close());
    const client = (principal: string, checkpointRead = "1", threadScope?: string) => new StudioClient({ baseUrl: server.url, token: server.token,
      fetch: (input, init) => {
        const headers = new Headers(init?.headers);
        headers.set("x-omega-ask-principal", principal);
        // As the front of omega serve sends it with every start: the run uses no preset.
        headers.set("x-omega-preset-decision", JSON.stringify([{ id: null, readable: true }]));
        headers.set("x-omega-checkpoint-read", checkpointRead);
        if (threadScope !== undefined) headers.set("x-omega-thread-scope", threadScope);
        return fetch(input, { ...init, headers });
      } });
    return { client, owner: client(OWNER), other: client(OTHER), devStore, shared: external.store };
  }
  const a = await boot(), b = await boot();
  const thread = await a.owner.createThread({ entryId: entry.id });
  // Handles belong to the current server's partition. Issue this one where the continuation will execute.
  const seed = await b.owner.runOnThread(thread.id, { input: "Send" });
  expect(handle).toEqual(expect.any(String));
  if (withWaits) await b.owner.cancel(seed.id);
  return { a, b, threadId: thread.id };
}

function expectCollection(run: StudioRunView, allowed: boolean) {
  expect(run.status).toBe("succeeded");
  const call = run.askCalls?.find((row) => row.toolName === ASK_AGENT_RESULT_TOOL_NAME);
  expect(call?.ask).toMatchObject(allowed ? { status: "done" } : { status: "refused", code: "ask_unknown_handle" });
  if (allowed) expect(call?.result).toMatchObject({ answer: ANSWER });
  else expect(call?.result).not.toHaveProperty("answer");
}

describe.skipIf(url === undefined || url === "")("ask principals on the Postgres run store", { timeout: 30_000 }, () => {
  it.each(["owner", "other", "missing", "invalid"] as const)("a peer Continue enforces the %s principal case on a forked state write", async (kind) => {
    const { a, b, threadId } = await fixture();
    const parent = await a.owner.runOnThread(threadId, { input: "Skip" });
    const checkpointId = parent.checkpoints.findLast((point) => point.nextNodeIds.includes("collect"))!.id;
    const { run } = await a.owner.updateThreadState(threadId, { checkpointId, asNode: "prepare", values: { note: "edited" } });
    expect(run).toMatchObject({ threadId, status: "paused" });
    expect(run.id).not.toBe(parent.id);
    expect(run.policy).not.toHaveProperty("askPrincipal");
    expect(b.devStore.policies.get(run.id)).toBeUndefined();
    expect((await b.shared.policies.get(run.id))?.askPrincipal).toBe(OWNER);
    if (kind === "missing" || kind === "invalid") {
      await b.shared.policies.set({ runId: run.id, createdAt: run.createdAt, ...(kind === "invalid" ? { askPrincipal: "invalid" } : {}) });
    }
    const continuer = kind === "other" ? b.other : b.owner;
    await continuer.continueRun(run.id);
    expectCollection(await continuer.getRun(run.id), kind === "owner");
  });

  it("a state write checks its thread scope and earlier checkpoint permissions on Postgres", async () => {
    const { a, threadId } = await fixture();
    const parent = await a.owner.runOnThread(threadId, { input: "Skip" });
    const checkpointId = parent.checkpoints.findLast((point) => point.nextNodeIds.includes("collect"))!.id;
    const edit = { checkpointId, asNode: "prepare", values: { note: "edited" } };
    const before = await a.shared.threads.runsOf(threadId);
    await expect(a.client(OWNER, "1", '{"owner":"unmatched"}').updateThreadState(threadId, edit)).rejects.toMatchObject({ status: 404, code: "not_found" });
    await expect(a.client(OWNER, "403").updateThreadState(threadId, edit)).rejects.toMatchObject({ status: 403, code: "invalid_request" });
    expect(await a.shared.threads.runsOf(threadId)).toEqual(before);
  });

  it("an interrupt decision with an update records the decider's principal for a peer", async () => {
    const { a, b, threadId } = await fixture(true);
    const parent = await a.other.runOnThread(threadId, { input: "Skip", durability: "exit" });
    await a.shared.notices.setWebhook(parent.id, { webhook: "https://example.invalid/notice", webhookContext: null });
    const first = (await listInterrupts(a.owner, { runId: parent.id })).interrupts[0]!;
    const { run } = await resolveInterrupt(a.owner, first.id, { decision: "answer", answer: "Proceed", update: { note: "edited" } });
    expect(run).toMatchObject({ threadId, status: "waiting" });
    expect(run!.id).not.toBe(parent.id);
    expect(b.devStore.policies.get(run!.id)).toBeUndefined();
    expect(await b.shared.policies.get(run!.id)).toMatchObject({ askPrincipal: OWNER, durability: "exit", webhook: true });
    const second = (await listInterrupts(b.owner, { runId: run!.id })).interrupts[0]!;
    await resolveInterrupt(b.owner, second.id, { decision: "answer", answer: "Proceed" });
    expectCollection(await b.owner.getRun(run!.id), true);
  });
});
