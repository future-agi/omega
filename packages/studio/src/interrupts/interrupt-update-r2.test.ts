// Resolving an interrupt WITH a state update, repair round 2 (lens #4176): the run that carries on never re-runs a node
// that already finished in the waiting step, inherits the waiting run's webhook and policy, and the waiting run says it was
// superseded (not a plain cancel); a failed start releases the waiting run; a resume that lands while the update is planned
// is never applied twice. Real /studio/v1 routes in process, file-backed dev store, deterministic native workflows (no
// model). The run-execution and thread-state modules are wrapped (not replaced) only to inject a failed start and a race.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createOmega, decisionStep, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, waitStep, workflowEdge, type AgentWorkflow, type WorkflowEdge } from "@omega/core";
import { StudioClient, listInterrupts, type StudioInterrupt, type StudioRunView } from "@omega/studio-protocol/client";
import type { StudioProject, StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const hooks = vi.hoisted(() => ({ throwOnStart: false, beforePlan: undefined as undefined | (() => Promise<void>) }));
vi.mock("../run-execution.js", async (original) => {
  const actual = await original<typeof import("../run-execution.js")>();
  return { ...actual, startStudioExecution: (...args: Parameters<typeof actual.startStudioExecution>) => {
    if (hooks.throwOnStart) { hooks.throwOnStart = false; throw new Error("deterministic synchronous start failure"); }
    return actual.startStudioExecution(...args);
  } };
});
vi.mock("../fork/thread-state.js", async (original) => {
  const actual = await original<typeof import("../fork/thread-state.js")>();
  return { ...actual, planStateWrite: async (...args: Parameters<typeof actual.planStateWrite>) => {
    const before = hooks.beforePlan;
    hooks.beforePlan = undefined;
    if (before !== undefined) await before();
    return actual.planStateWrite(...args);
  } };
});

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { hooks.throwOnStart = false; hooks.beforePlan = undefined; for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const answerSchema = { type: "string" };
function entry(id: string, steps: Parameters<typeof defineWorkflow>[0]["steps"], edges: WorkflowEdge[]): StudioProjectEntry {
  const definition = defineWorkflow({ id, name: id, steps, edges });
  const app = createOmega({ providers: [], trace: new InMemoryTraceSink() });
  const workflow: AgentWorkflow = definition.workflow;
  return {
    id, kind: "workflow", label: id, source: { module: `./entries/${id}.ts`, export: "workflow" },
    body: { workflow, agents: [], tools: [], fixture: { workflow, app: app as never, definition: definition as never } }
  };
}
const wait = (id: string) => waitStep(id, { resumeKey: id, config: { answerSchema } });
const ENTRIES = [
  entry("ask", [inputStep("input"), decisionStep("draft"), wait("ask"), outputStep("final")],
    [workflowEdge("input", "draft"), workflowEdge("draft", "ask"), workflowEdge("ask", "final")]),
  // `side` finishes in the same step `ask` waits in.
  entry("sibling", [inputStep("input"), decisionStep("draft"), decisionStep("side"), wait("ask"), outputStep("final")],
    [workflowEdge("input", "draft"), workflowEdge("draft", "side"), workflowEdge("draft", "ask"), workflowEdge("side", "final"), workflowEdge("ask", "final")]),
  entry("twice", [inputStep("input"), decisionStep("draft"), wait("first"), decisionStep("mid"), wait("second"), outputStep("final")],
    [workflowEdge("input", "draft"), workflowEdge("draft", "first"), workflowEdge("first", "mid"), workflowEdge("mid", "second"), workflowEdge("second", "final")])
];

async function start() {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-interrupt-update-r2-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite"), runEvents: { environment: "test", revision: 1 } });
  const project: StudioProject = { name: "interrupt-update-r2", root: dir, source: "manifest", secretValues: [], entries: ENTRIES };
  const server = await startStudioServer({ project, devStore });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const post = async (pathname: string, body: unknown) => {
    const response = await fetch(`${server.url}${pathname}`, {
      method: "POST", headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" }, body: JSON.stringify(body)
    });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  const waiting = async (entryId: string, request: Record<string, unknown> = {}) => {
    const thread = await client.createThread({ entryId });
    const run = await client.runOnThread(thread.id, { input: { question: "which plan?" }, ...request });
    expect(run.status).toBe("waiting");
    const rows = (await listInterrupts(client, { runId: run.id })).interrupts;
    return { thread, run, rows };
  };
  const stream = async (runId: string) => {
    const frames: Array<{ event?: string; data: string }> = [];
    await client.streamRun(runId, { lastEventId: "0", onFrame: (frame) => frames.push(frame) }).done;
    return frames;
  };
  return { client, post, waiting, stream };
}

const resolvePath = (row: StudioInterrupt) => `/studio/v1/interrupts/${encodeURIComponent(row.id)}/resolve`;
const ran = (run: StudioRunView, nodeId: string) => run.steps.filter((step) => step.nodeId === nodeId && step.status === "succeeded").length;

describe("interrupt update r2 (deterministic native workflows)", () => {
  it("refuses an update when a sibling already finished in the waiting step (it would run again): 422, still waiting, a plain answer works", async () => {
    const { client, post, waiting } = await start();
    const { run, rows } = await waiting("sibling");
    expect(ran(run, "side")).toBe(1);
    const refused = await post(resolvePath(rows[0]!), { decision: "answer", answer: "yes", update: { plan: "B" } });
    expect(refused.status).toBe(422);
    expect(refused.body).toMatchObject({ error: { code: "invalid_decision", details: { field: "update" } } });
    expect((await client.getRun(run.id)).status).toBe("waiting");
    const answered = await post(resolvePath(rows[0]!), { decision: "answer", answer: "yes" });
    expect(answered.status).toBe(200);
    expect(answered.body.run).toMatchObject({ id: run.id, status: "succeeded" });
    expect(ran(answered.body.run as StudioRunView, "side")).toBe(1);
  });

  it("the run that carries on inherits the webhook and policy; the waiting run says it was superseded by it, with no plain-cancel notice", async () => {
    const { client, post, waiting, stream } = await start();
    const { run, rows } = await waiting("ask", { webhook: "https://hooks.example.test/runs", durability: "exit", multitaskStrategy: "enqueue" });
    const resolved = await post(resolvePath(rows[0]!), { decision: "answer", answer: "yes", update: { plan: "B" } });
    expect(resolved.status).toBe(200);
    const carried = resolved.body.run as StudioRunView;
    expect(carried.id).not.toBe(run.id);
    expect(carried.policy).toMatchObject({ durability: "exit", multitaskStrategy: "enqueue", webhook: true });
    const superseded = await client.getRun(run.id);
    expect(superseded.status).toBe("cancelled");
    expect(superseded.policy).toMatchObject({ cancellationReason: "superseded", supersededBy: carried.id });
    // Its notices never report the decision as a cancel; the run that carries on reports how it ended.
    expect((superseded.policy?.runEvents ?? []).filter((event) => event.event !== "run.waiting")).toEqual([]);
    expect((await client.getRun(carried.id)).policy?.runEvents?.map((event) => event.event)).toContain("run.completed");
    const end = (await stream(run.id)).at(-1)!;
    expect(end.event).toBe("studio.end");
    expect(JSON.parse(end.data)).toMatchObject({ runId: run.id, status: "cancelled", supersededBy: carried.id });
  });

  it("a start that throws synchronously releases the waiting run: no receipt, still waiting, and a later answer resumes it", async () => {
    const { client, post, waiting } = await start();
    const { run, rows } = await waiting("ask");
    hooks.throwOnStart = true;
    const failed = await post(resolvePath(rows[0]!), { decision: "answer", answer: "yes", update: { plan: "B" } });
    expect(failed.status).toBeGreaterThanOrEqual(500);
    expect((await client.getRun(run.id)).status).toBe("waiting");
    const answered = await post(resolvePath(rows[0]!), { decision: "answer", answer: "yes" });
    expect(answered.status).toBe(200);
    expect(answered.body.run).toMatchObject({ id: run.id, status: "succeeded" });
  });

  it("a resume that lands while the update is planned refuses the update (409): the first wait is never answered twice", async () => {
    const { client, post, waiting } = await start();
    const { run, rows } = await waiting("twice");
    const first = rows.find((row) => row.nodeId === "first")!;
    hooks.beforePlan = async () => {
      const resumed = await client.resume(run.id, { checkpointId: run.checkpoints.at(-1)!.id, metadata: { workflowResumes: { first: "direct" } } });
      expect(resumed.status).toBe("waiting");
    };
    const raced = await post(resolvePath(first), { decision: "answer", answer: "via-update", update: { plan: "B" } });
    expect(raced.status, JSON.stringify(raced.body)).toBe(409);
    const after = await client.getRun(run.id);
    expect(after.status).toBe("waiting");
    expect((await client.threadRuns(after.threadId!)).runs.map((item) => item.id)).toEqual([run.id]);
  });
});
