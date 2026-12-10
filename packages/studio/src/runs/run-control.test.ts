// Run control (`omega.run-control/v1`) on Studio's run routes, over real HTTP in one process: cancel with a reason, the
// record each control route answers under `control`, the last control a run view carries (control, recordStatus,
// statusReason), bulk cancel's record, and pause at the next step boundary with its control resume. Function models
// (deterministic): the `draft` step waits for the test to let it go, so a pause lands while a step is in flight.
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryWorkflowRunStore, OmegaRuntime, ProviderRegistry, RUN_CONTROL_SCHEMA, type AgentWorkflow } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, StudioClientError, type StudioReceiptList, type StudioRunView } from "@omega/studio-protocol";
import { app as reviewApp, workflow as review } from "../../fixtures/studio-fixture/entries/review-gate.js";
import { STUDIO_PRESET_DECISION_HEADER } from "../presets/decision.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";

const handles: StudioServerHandle[] = [];
const releases: Array<() => void> = [];
afterEach(async () => {
  for (const release of releases.splice(0)) release();
  await Promise.allSettled(handles.splice(0).map((handle) => handle.close()));
  vi.restoreAllMocks();
});

const workflow: AgentWorkflow = {
  id: "drafted", name: "Draft then answer", entryNodeIds: ["input"],
  nodes: [
    { id: "input", kind: "input" },
    { id: "draft", kind: "agent", config: { agentId: "drafter" } },
    { id: "final", kind: "output" }
  ],
  edges: [{ id: "input-draft", source: "input", target: "draft" }, { id: "draft-final", source: "draft", target: "final" }]
};

/** A server whose `draft` step holds till `release()`; `drafting` resolves each time a draft starts. */
async function server(options: { readonly serve?: boolean } = {}) {
  let release!: () => void;
  let gate = new Promise<void>((resolve) => { release = resolve; });
  releases.push(() => release());
  let started!: () => void;
  let drafting = new Promise<void>((resolve) => { started = resolve; });
  const drafter = functionModel({ id: "drafter-function-deterministic", respond: async () => { started(); await gate; return "Draft"; } });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(drafter) });
  const handle = await startStudioServer({
    store: new InMemoryWorkflowRunStore(),
    fixture: { workflow, runnerOptions: { runtime, agents: [{ id: "drafter", name: "Drafter", model: drafter.id, instructions: "Draft", tools: [] }] } },
    ...(options.serve === true ? { identity: { mode: "serve" as const, deployment: { name: "dep-a", revision: 1 }, authHandlers: false } } : {})
  });
  handles.push(handle);
  const client = new StudioClient({ baseUrl: handle.url, token: handle.token });
  return {
    handle, client,
    drafting: () => drafting,
    release: () => {
      release();
      // The next draft holds again.
      gate = new Promise<void>((resolve) => { release = resolve; });
      drafting = new Promise<void>((resolve) => { started = resolve; });
    },
    open: () => release()
  };
}

async function post(handle: StudioServerHandle, route: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(`${handle.url}${route}`, {
    method: "POST", headers: { authorization: `Bearer ${handle.token}`, "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) })
  });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

async function refusal(promise: Promise<unknown>): Promise<StudioClientError> {
  try { await promise; } catch (error) { if (error instanceof StudioClientError) return error; throw error; }
  throw new Error("expected a refusal");
}

const you = { kind: "user", display: "you" };

describe("cancel with a reason answers the view plus its control record", () => {
  it("a running run: applied, actor from the identity, affected running -> cancelled, and the view keeps the control", async () => {
    const { client, handle, drafting } = await server();
    const run = await client.run({ input: "go" }, { background: true });
    await drafting();
    const answer = await post(handle, `/studio/v1/runs/${run.id}/cancel`, { reason: "wrong prompt" });
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ id: run.id, status: "cancelled" });
    expect(answer.body.control).toEqual({
      schema: RUN_CONTROL_SCHEMA, scope: "run", target: run.id, action: "cancel", actor: you, reason: "wrong prompt",
      at: expect.any(String), result: { status: "applied", affected: [{ runId: run.id, from: "running", to: "cancelled" }] }
    });
    const view = await client.getRun(run.id) as StudioRunView & Record<string, unknown>;
    expect(view.control).toEqual({ action: "cancel", actor: you, reason: "wrong prompt", at: (answer.body.control as { at: string }).at });
    expect(view.recordStatus).toBe("stopped");
    expect(view.statusReason).toBe("cancelled_by_user");
    // The join answers the same view.
    expect(await client.join(run.id)).toMatchObject({ control: { action: "cancel", reason: "wrong prompt" }, recordStatus: "stopped" });
  });

  it("an empty body keeps working, and the same cancel twice is a noop that keeps the first control", async () => {
    const { client, handle, drafting } = await server();
    const run = await client.run({ input: "go" }, { background: true });
    await drafting();
    const first = await fetch(`${handle.url}/studio/v1/runs/${run.id}/cancel`, { method: "POST", headers: { authorization: `Bearer ${handle.token}` } });
    expect(first.status).toBe(200);
    const firstBody = await first.json() as Record<string, unknown>;
    expect(firstBody.control).toMatchObject({ action: "cancel", result: { status: "applied" } });
    expect(firstBody.control).not.toHaveProperty("reason");
    const again = await post(handle, `/studio/v1/runs/${run.id}/cancel`, { reason: "again" });
    expect(again.status).toBe(200);
    expect(again.body.control).toMatchObject({ action: "cancel", reason: "again", result: { status: "noop" } });
    expect(again.body.control).not.toHaveProperty("result.affected");
    const view = await client.getRun(run.id) as StudioRunView & Record<string, unknown>;
    expect(view.control).toMatchObject({ action: "cancel" });
    expect(view.control).not.toHaveProperty("reason");
  });

  it("a succeeded run keeps 409 run_not_cancellable and adds details.refusal RUNCTL_ALREADY_SETTLED", async () => {
    const { client, handle, open } = await server();
    open();
    const run = await client.run({ input: "go" });
    expect(run.status).toBe("succeeded");
    const refused = await post(handle, `/studio/v1/runs/${run.id}/cancel`, { reason: "late" });
    expect(refused.status).toBe(409);
    expect(refused.body).toEqual({ error: {
      code: "run_not_cancellable", message: `Run ${run.id} already ended (succeeded).`,
      details: { status: "succeeded", refusal: { kind: "state", code: "RUNCTL_ALREADY_SETTLED",
        message: `Run ${run.id} already ended (succeeded); start a new run to try again.` } }
    } });
    const view = await client.getRun(run.id) as StudioRunView & Record<string, unknown>;
    expect(view.recordStatus).toBe("done");
    expect(view).not.toHaveProperty("control");
    expect(view).not.toHaveProperty("statusReason");
  });

  it("refuses a reason that is not bounded printable text with 400 invalid_request naming the field", async () => {
    const { client, handle, drafting } = await server();
    const run = await client.run({ input: "go" }, { background: true });
    await drafting();
    for (const reason of ["x".repeat(281), "two\nlines", 7]) {
      const refused = await post(handle, `/studio/v1/runs/${run.id}/cancel`, { reason });
      expect(refused.status).toBe(400);
      expect(refused.body.error).toMatchObject({ code: "invalid_request", details: { field: "reason" } });
    }
    // The new pause route is strict about its body; cancel keeps ignoring a body that is not a control body, as before.
    expect((await post(handle, `/studio/v1/runs/${run.id}/pause`, { nope: 1 })).body.error).toMatchObject({ code: "invalid_request", details: { field: "nope" } });
    expect((await post(handle, `/studio/v1/runs/${run.id}/pause`, "[1]")).status).toBe(400);
    expect((await client.getRun(run.id)).status).toBe("running");
    const ignored = await post(handle, `/studio/v1/runs/${run.id}/cancel`, "not json");
    expect([ignored.status, ignored.body.status, (ignored.body.control as { result: unknown }).result]).toEqual([200, "cancelled",
      { status: "applied", affected: [{ runId: run.id, from: "running", to: "cancelled" }] }]);
  });

  it("a body actor is dropped and logged once; the actor is the authenticated identity", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { handle, drafting } = await server({ serve: true });
    const started = await post(handle, "/studio/v1/runs", { input: "go" },
      { prefer: "respond-async", [STUDIO_PRESET_DECISION_HEADER]: JSON.stringify([{ id: null, readable: true }]), "x-omega-actor": "user:alice" });
    expect(started.status).toBe(202);
    const run = started.body as unknown as StudioRunView;
    await drafting();
    const answer = await post(handle, `/studio/v1/runs/${run.id}/cancel`, { reason: "mine", actor: { kind: "operator", display: "root" }, by: "root" },
      { "x-omega-actor": "user:alice" });
    expect(answer.status).toBe(200);
    expect((answer.body.control as { actor: unknown }).actor).toEqual({ kind: "user", display: "alice", id: "alice" });
    expect(warn.mock.calls.filter(([message]) => message === "run_control_body_actor_ignored")).toEqual([["run_control_body_actor_ignored", { operationId: "cancelRun" }]]);
  });

  it("the cancel receipt carries the control record in its detail", async () => {
    const { client, handle, drafting } = await server();
    const run = await client.run({ input: "go" }, { background: true });
    await drafting();
    await post(handle, `/studio/v1/runs/${run.id}/cancel`, { reason: "audit me" });
    const receipts = await client.send<StudioReceiptList>("GET", "/studio/v1/receipts");
    const receipt = receipts.receipts.find((item) => item.action === "run.cancel" && item.runId === run.id);
    expect(receipt?.detail).toMatchObject({ status: "cancelled", control: { schema: RUN_CONTROL_SCHEMA, action: "cancel", reason: "audit me" } });
  });
});

describe("bulk cancel answers {cancelled, skipped, control}", () => {
  it("run ids: scope run, target batch, affected for the cancelled and skipped with why for the ended", async () => {
    const { client, handle, drafting, open } = await server();
    const busy = await client.run({ input: "go" }, { background: true });
    await drafting();
    const answer = await post(handle, "/studio/v1/runs/cancel", { runIds: [busy.id], reason: "clean up" });
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({
      cancelled: [busy.id], skipped: [],
      control: { schema: RUN_CONTROL_SCHEMA, scope: "run", target: "batch", action: "cancel", actor: you, reason: "clean up", at: expect.any(String),
        result: { status: "applied", affected: [{ runId: busy.id, from: "running", to: "cancelled" }], skipped: [] } }
    });
    open();
    const done = await client.run({ input: "go" });
    const again = await post(handle, "/studio/v1/runs/cancel", { runIds: [busy.id, done.id] });
    expect(again.body).toMatchObject({
      cancelled: [], skipped: [busy.id, done.id],
      control: { scope: "run", target: "batch", result: { status: "noop", affected: [],
        skipped: [{ runId: busy.id, why: "cancelled" }, { runId: done.id, why: "succeeded" }] } }
    });
    expect(await client.getRun(busy.id)).toMatchObject({ control: { action: "cancel", reason: "clean up" }, statusReason: "cancelled_by_user" });
  });

  it("a thread selection: scope thread, target the thread id", async () => {
    const { client, handle, drafting } = await server();
    const thread = await client.createThread({});
    const busy = await client.runOnThread(thread.id, { input: "go" }, { background: true });
    await drafting();
    const answer = await post(handle, "/studio/v1/runs/cancel", { threadId: thread.id, status: "all" });
    expect(answer.body).toMatchObject({ cancelled: [busy.id], skipped: [],
      control: { scope: "thread", target: thread.id, action: "cancel", result: { status: "applied", affected: [{ runId: busy.id, from: "running", to: "cancelled" }] } } });
  });
});

describe("pause parks a run at its next step boundary; resume with a control body continues it", () => {
  it("pause a running run, then resume it: each answers the view plus control, and the view keeps the last control", async () => {
    const { client, handle, drafting, release } = await server();
    const run = await client.run({ input: "go" }, { background: true });
    await drafting();
    const pausing = post(handle, `/studio/v1/runs/${run.id}/pause`, { reason: "check the draft" });
    // The draft step in flight finishes; the run parks before `final`.
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    const paused = await pausing;
    expect(paused.status).toBe(200);
    expect(paused.body).toMatchObject({ id: run.id, status: "paused" });
    expect(paused.body.control).toEqual({
      schema: RUN_CONTROL_SCHEMA, scope: "run", target: run.id, action: "pause", actor: you, reason: "check the draft", at: expect.any(String),
      result: { status: "applied", affected: [{ runId: run.id, from: "running", to: "paused" }] }
    });
    const view = await client.getRun(run.id) as StudioRunView & Record<string, unknown>;
    expect(view).toMatchObject({ status: "paused", recordStatus: "paused", control: { action: "pause", actor: you, reason: "check the draft" } });
    expect(view).not.toHaveProperty("statusReason");
    // The pause's own breakpoints are gone once it parked: the run keeps the breakpoints it had.
    expect(await client.send("GET", `/studio/v1/runs/${run.id}/breakpoints`)).toMatchObject({ breakpoints: { before: [], after: [] } });
    // A second pause is a noop.
    const again = await post(handle, `/studio/v1/runs/${run.id}/pause`, {});
    expect([again.status, (again.body.control as { result: unknown }).result]).toEqual([200, { status: "noop" }]);

    const resumed = await post(handle, `/studio/v1/runs/${run.id}/resume`, { reason: "looks fine" });
    expect(resumed.status).toBe(200);
    expect(resumed.body).toMatchObject({ id: run.id, status: "succeeded" });
    expect(resumed.body.control).toMatchObject({
      schema: RUN_CONTROL_SCHEMA, scope: "run", target: run.id, action: "resume", actor: you, reason: "looks fine",
      result: { status: "applied", affected: [{ runId: run.id, from: "paused", to: "running" }] }
    });
    expect(await client.getRun(run.id)).toMatchObject({ status: "succeeded", recordStatus: "done", control: { action: "resume", reason: "looks fine" } });
    const receipts = await client.send<StudioReceiptList>("GET", "/studio/v1/receipts");
    expect(receipts.receipts.filter((item) => item.runId === run.id).map((item) => item.action)).toEqual(expect.arrayContaining(["run.pause", "run.resume"]));
  });

  it("pause and a control resume on an ended run are 409 with RUNCTL_ALREADY_SETTLED; an unknown run is 404", async () => {
    const { client, handle, open } = await server();
    open();
    const run = await client.run({ input: "go" });
    const refused = await post(handle, `/studio/v1/runs/${run.id}/pause`, {});
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatchObject({ code: "invalid_run", details: { status: "succeeded", refusal: { kind: "state", code: "RUNCTL_ALREADY_SETTLED" } } });
    const resume = await post(handle, `/studio/v1/runs/${run.id}/resume`, {});
    expect(resume.status).toBe(409);
    expect(resume.body.error).toMatchObject({ code: "invalid_run", details: { status: "succeeded", refusal: { kind: "state", code: "RUNCTL_ALREADY_SETTLED" } } });
    expect((await post(handle, "/studio/v1/runs/no-such-run/pause", {})).status).toBe(404);
    expect((await post(handle, `/studio/v1/runs/${run.id}/pause`, { reason: "a\u0000b" })).body.error).toMatchObject({ code: "invalid_request", details: { field: "reason" } });
  });

  it("a run that waits for an answer: pause and a control resume are 409 RUNCTL_NOT_ALLOWED saying what to do; the decision resume works as before", async () => {
    const handle = await startStudioServer({ store: new InMemoryWorkflowRunStore(), fixture: { workflow: review.workflow, app: reviewApp, definition: review } });
    handles.push(handle);
    const client = new StudioClient({ baseUrl: handle.url, token: handle.token });
    const run = await client.run({ input: { note: "check" } });
    expect(run.status).toBe("waiting");
    for (const route of ["pause", "resume"]) {
      const refused = await post(handle, `/studio/v1/runs/${run.id}/${route}`, { reason: "hold" });
      expect(refused.status).toBe(409);
      expect(refused.body.error).toMatchObject({ code: "invalid_run", details: { status: "waiting", refusal: { kind: "policy", code: "RUNCTL_NOT_ALLOWED",
        message: expect.stringMatching(/answer/) } } });
    }
    const decided = await client.resume(run.id, { checkpointId: run.checkpoints.at(-1)!.id, approval: { nodeId: "review", approved: true } });
    expect(decided.status).toBe("succeeded");
    expect(decided).not.toHaveProperty("control");
  });

  it("a control resume on a running run with no pause pending is a noop", async () => {
    const { client, handle, drafting } = await server();
    const run = await client.run({ input: "go" }, { background: true });
    await drafting();
    const answer = await post(handle, `/studio/v1/runs/${run.id}/resume`, {});
    expect([answer.status, answer.body.status, (answer.body.control as { result: unknown }).result]).toEqual([200, "running", { status: "noop" }]);
  });

  it("a resume body with a checkpointId keeps the decision resume exactly (its refusals included)", async () => {
    const { client, handle, open } = await server();
    open();
    const run = await client.run({ input: "go" });
    const refused = await post(handle, `/studio/v1/runs/${run.id}/resume`, { checkpointId: "no-such-checkpoint" });
    expect(refused.status).toBe(409);
    expect(refused.body.error).not.toHaveProperty("details.refusal");
    expect(refused.body).not.toHaveProperty("control");
  });
});

describe("an emergency deployment stop shows on the views of the runs it cancelled", () => {
  it("control action stop, statusReason deployment_emergency_stop", async () => {
    const { client, drafting } = await server();
    const run = await client.run({ input: "go" }, { background: true });
    await drafting();
    await client.stopDeployment({ cancelInFlight: true, reason: "incident" });
    await expect.poll(async () => (await client.getRun(run.id)).status).toBe("cancelled");
    const view = await client.getRun(run.id) as StudioRunView & Record<string, unknown>;
    expect(view).toMatchObject({ recordStatus: "stopped", statusReason: "deployment_emergency_stop", control: { action: "stop", actor: you } });
    await client.resumeDeployment();
  });
});

describe("an emergency stop keeps its control on the run it cancelled after the deployment resumes", () => {
  it("the view keeps action stop with the stop's reason through a resume and a later stop with another reason", async () => {
    const { client, drafting } = await server();
    const run = await client.run({ input: "go" }, { background: true });
    await drafting();
    await client.stopDeployment({ cancelInFlight: true, reason: "incident" });
    await expect.poll(async () => (await client.getRun(run.id)).status).toBe("cancelled");
    await client.resumeDeployment();
    const resumed = await client.getRun(run.id) as StudioRunView & Record<string, unknown>;
    expect(resumed).toMatchObject({ recordStatus: "stopped", statusReason: "deployment_emergency_stop", control: { action: "stop", actor: you, reason: "incident" } });
    await client.stopDeployment({ cancelInFlight: true, reason: "second drill" });
    await client.resumeDeployment();
    const later = await client.getRun(run.id) as StudioRunView & Record<string, unknown>;
    expect(later).toMatchObject({ statusReason: "deployment_emergency_stop", control: { action: "stop", actor: you, reason: "incident" } });
    expect(later.control).toEqual(resumed.control);
  });
});
