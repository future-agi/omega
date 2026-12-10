// Continue and breakpoints over the real HTTP routes, in one process: the real runner, core's stores and
// claims, and Studio's dev store. The model is a function model (deterministic) gated by the test.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  claimWaitingWorkflowRun, InMemoryWorkflowRunStore, OmegaRuntime, ProviderRegistry, releaseWorkflowRunClaim,
  workflowApprovalQueue, workflowRunClaimId, type AgentWorkflow
} from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { startStudioServer, type StudioServerHandle, type StudioWorkflowFixture } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { withStudioToken } from "@omega/studio-protocol";

// The server refuses API requests without its start token; tests start it with this one and send it.
const TOKEN = "studio_unit_test_token_00000000000000000000";
const fetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, withStudioToken(TOKEN, init));

const handles: StudioServerHandle[] = [];
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  await Promise.allSettled(handles.splice(0).map((handle) => handle.close()));
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const workflow: AgentWorkflow = {
  id: "review-answer", name: "Review then answer", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [
    { id: "input", kind: "input" },
    { id: "review", kind: "approval", config: { approvalId: "release", reason: "Check first" } },
    { id: "answer", kind: "agent", config: { agentId: "agent" } },
    { id: "final", kind: "output", config: { inputFrom: "nodes.answer.content" } }
  ],
  edges: [
    { id: "input-review", source: "input", target: "review" },
    { id: "review-answer", source: "review", target: "answer" },
    { id: "answer-final", source: "answer", target: "final" }
  ]
};

/** A function model (deterministic): the first call waits for `release()`, later calls answer at once. */
function gatedFixture(): { fixture: StudioWorkflowFixture; model: ReturnType<typeof functionModel>; entered: Promise<void>; release: () => void } {
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
  const model = functionModel({
    id: "gated-function-deterministic",
    respond: async (_request, { call }) => { if (call === 1) { entered(); await gate; } return `Answer ${call}`; }
  });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model) });
  const fixture = { workflow, runnerOptions: { runtime, agents: [{ id: "agent", name: "Agent", model: model.id, instructions: "Answer", tools: [] }] } };
  return { fixture, model, entered: enteredPromise, release };
}

const post = (server: StudioServerHandle, route: string, body: unknown, async = false) => fetch(server.url + route, {
  method: "POST", headers: { "content-type": "application/json", ...(async ? { prefer: "respond-async" } : {}) }, body: JSON.stringify(body)
});
const get = (server: StudioServerHandle, route: string) => fetch(server.url + route).then((response) => response.json());
const ids = (text: string) => [...text.matchAll(/^id: (\d+)$/gm)].map((match) => Number(match[1]));
const approve = (checkpointId: string) => ({ checkpointId, approval: { nodeId: "review", approved: true } });

describe("Studio Continue and breakpoints (function model (deterministic))", () => {
  it("function model (deterministic): a run paused at a breakpoint is never an approval, refuses resume, and Continue finishes it", async () => {
    const { fixture, model, release } = gatedFixture();
    release();
    const store = new InMemoryWorkflowRunStore();
    const server = await startStudioServer({ token: TOKEN, fixture, store });
    handles.push(server);
    const paused = await post(server, "/studio/v1/runs", { input: "go", breakpoints: { before: ["final"] } }).then((response) => response.json());
    expect(paused.status).toBe("waiting"); // the approval comes first: breakpoints never replace it
    const runId = paused.id as string;
    const atBreakpoint = await post(server, `/studio/v1/runs/${runId}/resume`, approve(paused.lastCheckpointId)).then((response) => response.json());
    expect(atBreakpoint).toMatchObject({ id: runId, status: "paused", pause: { kind: "breakpoint", before: ["final"] } });
    const record = (await store.get(runId))!;
    expect(record.status).toBe("waiting");
    expect(workflowApprovalQueue([record])).toEqual([]);
    expect(atBreakpoint.approvals).toBeUndefined();

    const route = `/studio/v1/runs/${runId}/continue`;
    expect((await post(server, `/studio/v1/runs/${runId}/resume`, { checkpointId: atBreakpoint.lastCheckpointId })).status).toBe(409);
    expect((await post(server, route, { checkpointId: "stale" })).status).toBe(409);
    const extra = await post(server, route, { input: "replaced" });
    expect(extra.status).toBe(400);
    expect((await extra.json()).error).toMatchObject({ code: "invalid_run", details: { field: "input" } });
    const unknown = await post(server, route, { breakpoints: { after: ["absent"] } });
    expect(unknown.status).toBe(400);
    expect((await unknown.json()).error).toMatchObject({ code: "invalid_breakpoint", details: { reason: "breakpoint_unknown_node", nodeId: "absent" } });
    const calls = model.calls;

    const stored = await fetch(`${server.url}/studio/v1/runs/${runId}/stream`).then((response) => response.text());
    // An entry breakpoint is valid on Continue, but cannot rewind this final-node checkpoint.
    const accepted = await post(server, route, { checkpointId: atBreakpoint.lastCheckpointId, breakpoints: { before: ["input"] } }, true);
    expect(accepted.status).toBe(202);
    const live = await accepted.json();
    expect(live).toMatchObject({ id: runId, status: "running" });
    const streamed = await fetch(`${server.url}/studio/v1/runs/${runId}/stream`).then((response) => response.text());
    expect(ids(streamed)).toEqual(ids(streamed).map((_, index) => index + 1));
    expect(ids(streamed).length).toBeGreaterThan(ids(stored).length);
    const done = await vi.waitFor(async () => {
      const run = await get(server, `/studio/v1/runs/${runId}`);
      expect(run.status).toBe("succeeded");
      return run;
    });
    expect(done).toMatchObject({ id: runId, output: "Answer 1", metadata: { resumedFromCheckpointId: atBreakpoint.lastCheckpointId } });
    expect(model.calls).toBe(calls); // the answer ran before the pause; Continue only ran `final`
    // A replay afterwards has the same events (the early stream marked the end of its stored part sooner).
    const eventFrames = (text: string) => text.split("\n\n").filter((frame) => frame.startsWith("id: "));
    expect(eventFrames(await fetch(`${server.url}/studio/v1/runs/${runId}/stream`).then((response) => response.text()))).toEqual(eventFrames(streamed));
    const again = await post(server, route, {});
    expect(again.status).toBe(409);
    expect((await again.json()).error.message).toContain("already ended");
    expect((await post(server, "/studio/v1/runs/missing/continue", {})).status).toBe(404);
    const waiting = await post(server, "/studio/v1/runs", { input: "go" }).then((response) => response.json());
    const refused = await post(server, `/studio/v1/runs/${waiting.id}/continue`, {});
    expect(refused.status).toBe(409);
    expect((await refused.json()).error.message).toContain("answer it with resume");
  });

  it("refuses Continue after a pre-event approval claim and accepts the decision after offline claim recovery", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-stranded-claim-"));
    const location = path.join(dir, "studio.sqlite");
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const { fixture, model, release } = gatedFixture();
    release();
    const firstStore = await StudioDevStore.open({ location });
    let runId: string;
    let checkpointId: string;
    try {
      const first = await startStudioServer({ token: TOKEN, fixture, devStore: firstStore });
      try {
        const parked = await post(first, "/studio/v1/runs", { input: "go" }).then((response) => response.json());
        expect(parked.status).toBe("waiting");
        runId = parked.id;
        checkpointId = parked.lastCheckpointId;
        const eventCount = firstStore.events.count(runId);
        // A worker can persist the core claim before it records the approval attempt's first event.
        await claimWaitingWorkflowRun(firstStore.runs, runId, { source: "omega-studio", expectedCheckpointId: checkpointId });
        expect(firstStore.index.get(runId)?.status).toBe("waiting");
        const path = `/studio/v1/runs/${runId}`;
        const continued = await post(first, `${path}/continue`, { checkpointId });
        expect(continued.status).toBe(409);
        expect((await continued.json()).error.message).toContain("answer it with resume");
        const resumed = await post(first, `${path}/resume`, approve(checkpointId));
        expect(resumed.status).toBe(409);
        expect((await resumed.json()).error.message).toContain("already being resumed");
        expect(firstStore.events.count(runId)).toBe(eventCount);
        expect(model.calls).toBe(0);
      } finally {
        await first.close();
      }
    } finally {
      await firstStore.close();
    }

    const offlineStore = await StudioDevStore.open({ location });
    try {
      const claimId = workflowRunClaimId(await offlineStore.runs.get(runId));
      expect(claimId).toBeDefined();
      expect(await releaseWorkflowRunClaim(offlineStore.runs, runId, claimId!)).toBe(true);
    } finally {
      await offlineStore.close();
    }
    const replacementStore = await StudioDevStore.open({ location });
    cleanups.push(() => replacementStore.close());
    const replacement = await startStudioServer({ token: TOKEN, fixture, devStore: replacementStore });
    handles.push(replacement);
    const retried = await post(replacement, `/studio/v1/runs/${runId}/resume`, approve(checkpointId));
    expect(retried.status).toBe(200);
    expect(await retried.json()).toMatchObject({ id: runId, status: "succeeded", output: "Answer 1" });
    expect(model.calls).toBe(1);
  });

  it("function model (deterministic): Continue after an owner takeover recovers the dead attempt's core claim; the old attempt can write nothing", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-takeover-"));
    const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
    cleanups.push(() => rm(dir, { recursive: true, force: true }), () => devStore.close());
    const { fixture, model, entered, release } = gatedFixture();
    const first = await startStudioServer({ token: TOKEN, fixture, devStore });
    handles.push(first);
    const parked = await post(first, "/studio/v1/runs", { input: "go" }).then((response) => response.json());
    const accepted = await post(first, `/studio/v1/runs/${parked.id}/resume`, approve(parked.lastCheckpointId), true);
    expect(accepted.status).toBe(202);
    expect(await accepted.json()).toMatchObject({ id: parked.id, status: "running" });
    await entered;
    // The resumed attempt's own runner id: the run id its events carry while it executes.
    const superseded = String(devStore.events.list(parked.id).at(-1)!.event.workflowRunId);
    expect(superseded).not.toBe(parked.id);
    const owned = devStore.index.get(parked.id)!;
    expect(owned).toMatchObject({ status: "running", lastCheckpointId: expect.any(String) });
    expect(owned.coreClaimId).toBe(workflowRunClaimId(await devStore.runs.get(parked.id)));
    // What startup recovery does when the owning process is gone (here it is not, so its writes must be refused).
    expect(devStore.index.interrupt(parked.id, owned.owner!.attempt, new Date().toISOString())).toBe(true);
    const logged = devStore.events.count(parked.id);

    const second = await startStudioServer({ token: TOKEN, fixture, devStore });
    handles.push(second);
    expect(await get(second, `/studio/v1/runs/${parked.id}`)).toMatchObject({ status: "interrupted", lastCheckpointId: owned.lastCheckpointId });
    expect((await post(second, `/studio/v1/runs/${parked.id}/continue`, {})).status).toBe(200);
    const done = await get(second, `/studio/v1/runs/${parked.id}`);
    expect(done).toMatchObject({ id: parked.id, status: "succeeded", output: "Answer 2" });
    expect(model.calls).toBe(2);

    release();
    await vi.waitFor(async () => expect((await fetch(`${first.url}/studio/v1/runs/${parked.id}`)).status).toBe(500));
    const record = (await devStore.runs.get(parked.id))!;
    expect(record.status).toBe("succeeded");
    expect(workflowRunClaimId(record)).toBeUndefined();
    const events = devStore.events.list(parked.id);
    expect(events.map((item) => item.seq)).toEqual(events.map((_, index) => index + 1));
    // Nothing the superseded attempt did after the takeover reached the log, and the record holds the whole log.
    expect(events.slice(0, logged).some((item) => item.event.workflowRunId === superseded)).toBe(true);
    expect(events.slice(logged).some((item) => item.event.workflowRunId === superseded)).toBe(false);
    expect(record.streamEvents).toEqual(events.map((item) => item.event));
  });
});
