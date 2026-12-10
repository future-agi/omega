import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { agent, agentStep, ASK_AGENT_RESULT_TOOL_NAME, ASK_AGENT_TOOL_NAME, createOmega, defineWorkflow, inputStep,
  waitStep, workflowEdge, type JsonObject, type ModelResponse } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { listInterrupts, resolveInterrupt, resolveInterrupts, StudioClient, type StudioRunView } from "@omega/studio-protocol/client";
import { StudioRunRegistry } from "../active-runs.js";
import { loadWorkflowEntry } from "../project/kinds/workflow.js";
import { startStudioExecution } from "../run-execution.js";
import { startStudioServer, type StudioServerOptions } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";

// Under omega serve the front decides the preset of every run start; these runs use none.
const PRESET_DECISION = JSON.stringify([{ id: null, readable: true }]);
const OWNER = "a".repeat(64), OTHER = "b".repeat(64);
const ANSWER = "Answer from the desk.";
const SERVE = { mode: "serve", deployment: null, authHandlers: false } as const;
const REFUSED = { status: "refused", code: "ask_unknown_handle" };
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

async function fixture(wait: "single" | "batch" | false = false) {
  let handle: string | undefined;
  let sent: JsonObject | undefined;
  let sends = 0;
  const call = (name: string, args: JsonObject): ModelResponse => ({ content: "", toolCalls: [{ id: name, name, arguments: args }] });
  const model = functionModel({ id: "ask-reentry-fixture", respond: (request) => {
    if (request.agent.id === "desk") { sends++; return ANSWER; }
    const input = request.messages.filter((message) => message.role === "user").at(-1)?.content;
    const tool = request.messages.filter((message) => message.role === "tool").at(-1);
    const result = tool === undefined ? undefined : (typeof tool.content === "string" ? JSON.parse(tool.content) : tool.content) as JsonObject;
    if (input === "Send") {
      if (result === undefined) return call(ASK_AGENT_TOOL_NAME, { agent: "desk", request: "Check the desk.", wait: "handle" });
      sent = result;
      if (result.status === "running" && typeof result.askId === "string") handle = result.askId;
    } else if (input === "Collect" && result === undefined && handle !== undefined) {
      return call(ASK_AGENT_RESULT_TOOL_NAME, { askId: handle, timeoutMs: 1000 });
    }
    return "Fixture completed.";
  } });
  const caller = agent({ id: "caller", name: "Caller", instructions: "Ask the desk.", model: model.id, memory: false });
  const desk = agent({ id: "desk", name: "Desk", instructions: "Reply.", model: model.id, memory: false });
  const pause = (id: string) => waitStep(id, { resumeKey: id, config: { answerSchema: { type: "string" } } });
  const definition = defineWorkflow({ id: "ask-reentry", name: "Ask across an attempt boundary",
    steps: [inputStep(), agentStep("send", caller, { config: { inputFrom: "input" } }),
      ...(wait ? [pause("answer")] : []), ...(wait === "batch" ? [pause("confirm")] : []),
      agentStep("collect", caller, { config: { input: "Collect" } })],
    edges: [workflowEdge("input", "send"), ...(wait ? [workflowEdge("send", "answer"), workflowEdge("answer", "collect")]
      : [workflowEdge("send", "collect")]), ...(wait === "batch" ? [workflowEdge("send", "confirm"), workflowEdge("confirm", "collect")] : [])]
  });
  const app = createOmega({ providers: [model], agents: [caller, desk], autoTracing: false });
  const entry = { id: definition.workflow.id, kind: "workflow" as const, label: "Ask and collect", source: { module: "./workflow.ts", export: "workflow" },
    body: loadWorkflowEntry(definition, { module: { app }, where: "./workflow.ts#workflow" }) };
  const root = await mkdtemp(path.join(tmpdir(), "omega-studio-ask-r7-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const location = path.join(root, "studio.sqlite");
  async function boot(options: Partial<StudioServerOptions> = {}, prepare?: (store: StudioDevStore) => void) {
    const devStore = await StudioDevStore.open({ location });
    let closed = false;
    cleanups.push(() => { if (!closed) { closed = true; devStore.close(); } });
    prepare?.(devStore);
    const server = await startStudioServer({ project: { name: "ask-reentry", root, source: "manifest", secretValues: [], entries: [entry] },
      devStore, identity: SERVE, privateAskPrincipal: true, ...options });
    const close = async () => { if (!closed) { await server.close(); closed = true; devStore.close(); } };
    cleanups.push(close);
    const client = (principal: string) => new StudioClient({ baseUrl: server.url, token: server.token, fetch: (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set("x-omega-ask-principal", principal);
      headers.set("x-omega-checkpoint-read", "1");
      headers.set("x-omega-preset-decision", PRESET_DECISION);
      return fetch(input, { ...init, headers });
    } });
    return { owner: client(OWNER), other: client(OTHER), close, devStore };
  }
  return { entry, location, boot, sent: () => sent, sends: () => sends };
}

const collection = (run: StudioRunView) => run.askCalls?.find((row) => row.toolName === ASK_AGENT_RESULT_TOOL_NAME)?.ask;
const assertRefused = (run: StudioRunView) => {
  expect(collection(run)).toMatchObject(REFUSED);
  expect(run.askCalls?.find((row) => row.toolName === ASK_AGENT_RESULT_TOOL_NAME)?.result).not.toHaveProperty("answer");
};

it("refuses body scope fields when a Serve execution has no explicit handle binding", async () => {
  const f = await fixture();
  const store = await StudioDevStore.open({ location: f.location });
  try {
    const identity = { serve: true };
    const attempt = startStudioExecution({ ...identity, fixture: f.entry.body.fixture!, runs: store.runs,
      index: store.runStore.index, events: store.runStore.events, registry: new StudioRunRegistry(), server: "fixture" }, {
      kind: "run", request: { input: "Send", sessionId: "body-thread", userId: "body-user", workspaceId: "body-workspace" }
    });
    await attempt.completed;
    expect(f.sent()).toMatchObject({ status: "refused", code: "ask_invalid_request" });
    expect(f.sends()).toBe(0);
  } finally { store.close(); }
});

it("a native fork collects only as the authenticated principal on its recorded thread", async () => {
  const f = await fixture();
  const { owner, other } = await f.boot();
  const thread = await owner.createThread({ entryId: f.entry.id });
  const started = await owner.runOnThread(thread.id, { input: "Send" });
  const parent = await owner.getRun(started.id);
  expect(collection(parent)).toMatchObject({ status: "done" });
  const checkpointId = parent.checkpoints.findLast((point) => point.nextNodeIds.includes("collect"))!.id;
  const fork = await owner.fork(parent.id, { checkpointId });
  expect(fork.run.threadId).toBe(thread.id);
  expect(collection(await owner.getRun(fork.run.id))).toMatchObject({ status: "done" });
  const foreign = await other.fork(parent.id, { checkpointId });
  assertRefused(await other.getRun(foreign.run.id));
});

it.each(["single", "batch", "resume", "continue"] as const)("a %s decision does not switch a running workflow to its decider's ask partition", async (kind) => {
  const f = await fixture(kind === "batch" ? "batch" : kind === "continue" ? false : "single");
  const { owner, other } = await f.boot();
  const { id } = await owner.createThread({ entryId: f.entry.id });
  const foreignAsk = await other.runOnThread(id, { input: "Send" });
  expect(f.sent()).toMatchObject({ status: "running" });
  if (foreignAsk.status === "waiting") await other.cancel(foreignAsk.id);
  const ownerRun = await owner.runOnThread(id, { input: "Skip", ...(kind === "continue" ? { breakpoints: { before: ["collect"] } } : {}) });
  expect(ownerRun.status).toBe(kind === "continue" ? "paused" : "waiting");
  const { interrupts } = await listInterrupts(owner, { runId: ownerRun.id });
  const answer = { decision: "answer", answer: "Proceed" } as const;
  if (kind === "batch") await resolveInterrupts(other, { resolutions: interrupts.map(({ id }) => ({ interruptId: id, ...answer })) });
  else if (kind === "single") await resolveInterrupt(other, interrupts[0]!.id, answer);
  else if (kind === "resume") await other.resume(ownerRun.id, { checkpointId: interrupts[0]!.checkpointId, metadata: { workflowResumes: { [interrupts[0]!.key]: "Proceed" } } });
  else await other.continueRun(ownerRun.id, { breakpoints: { before: [], after: [] } });
  const result = await owner.getRun(ownerRun.id);
  expect(result.status).toBe("succeeded");
  assertRefused(result);
});

it.each(["boot", "revision"] as const)("a %s-restored queue collects as each run's recorded principal on the current server", async (kind) => {
  const f = await fixture();
  const oldRuntime = { deploymentId: "ask-r7", revision: 1, runtimeId: "runtime", incarnation: "old" } as const;
  const newRuntime: RuntimeIdentity = { ...oldRuntime, incarnation: "new" };
  const managed = kind === "revision";
  const launch = (runtime: RuntimeIdentity) => managed ? { runtime, revisionDigest: "sha256:ask-r7" } : {};
  const first = await f.boot(launch(oldRuntime), (store) => {
    if (managed) { store.revisionOwnership.register(oldRuntime, 300_000); expect(store.revisionOwnership.activate(oldRuntime, 0, 1)).toBe(1); }
  });
  const { id } = await first.owner.createThread({ entryId: f.entry.id });
  const oldAsk = await first.owner.runOnThread(id, { input: "Send" });
  expect(collection(await first.owner.getRun(oldAsk.id))).toMatchObject({ status: "done" });
  const request = { input: "Skip", afterSeconds: 2 };
  const oldHandleRun = await first.owner.runOnThread(id, { ...request, afterSeconds: 1 }, { background: true });
  const ownerRun = await first.owner.runOnThread(id, request, { background: true });
  const otherRun = await first.other.runOnThread(id, request, { background: true });
  for (const run of [oldHandleRun, ownerRun, otherRun]) expect(run.status).toBe("queued");
  await first.close();
  const second = await f.boot(launch(newRuntime), (store) => {
    if (managed) {
      store.sqlite.prepare("UPDATE studio_runtime_leases SET expires_at = 0 WHERE identity = ?").run(runtimeKey(oldRuntime));
      store.revisionOwnership.register(newRuntime, 300_000);
      expect(store.revisionOwnership.activate(newRuntime, 1, 1)).toBe(2);
    }
  });
  const settle = (run: StudioRunView) => expect.poll(() => second.devStore.index.get(run.id)?.status, { timeout: 8_000 }).toBe("succeeded");
  await settle(oldHandleRun);
  assertRefused(await second.owner.getRun(oldHandleRun.id));
  const current = await second.owner.runOnThread(id, { input: "Send" });
  expect(collection(await second.owner.getRun(current.id))).toMatchObject({ status: "done" });
  await settle(ownerRun);
  await settle(otherRun);
  expect(collection(await second.owner.getRun(ownerRun.id))).toMatchObject({ status: "done" });
  assertRefused(await second.other.getRun(otherRun.id));
}, 15_000);
