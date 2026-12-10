// Resolving an interrupt WITH a state update (LangGraph's Command(resume=..., update=...)) through the real /studio/v1
// routes, in process, on a file-backed dev store, with a deterministic native workflow (no model) that waits for an
// answer. The update is written exactly as `POST /threads/{id}/state` writes it (a node's output at the newest
// writable checkpoint, through the fork planner, as a new run on the thread), and that run takes the decision in the
// same admission: both land or neither does.
//
// Fake-detector: the answered run's `draft` output carries the written key and its `ask` step carries the answer; a
// resolve that dropped the update, or applied it without the answer, fails one of the two.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  claimWaitingWorkflowRun, createOmega, decisionStep, defineWorkflow, InMemoryTraceSink, inputStep, mapStep, outputStep, subworkflowStep, tool, toolStep, waitStep, workflowEdge, type AgentWorkflow
} from "@omega/core";
import {
  StudioClient, listInterrupts, type StudioInterrupt, type StudioInterruptResolved, type StudioInterruptsResolved, type StudioRunView
} from "@omega/studio-protocol/client";
import type { StudioProject, StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

// r3 (lens #4422 N3): the run that carries on may be held at its start, so a cancel can arrive while the update holds R1.
// `before` holds the next start before it begins (no event, no link: the pre-event gap); `tool` holds the `slow` entry's tool.
const hold = vi.hoisted(() => ({
  start: undefined as undefined | Promise<void>, before: undefined as undefined | Promise<void>, tool: undefined as undefined | Promise<void>, hooks: [] as unknown[],
  // Runs once inside the decision update's own busy read (inside its thread admission), before that read.
  busy: undefined as undefined | (() => Promise<void>)
}));
vi.mock("../runs/multitask.js", async (original) => {
  const actual = await original<typeof import("../runs/multitask.js")>();
  return { ...actual, busyRunsOf: async (...args: Parameters<typeof actual.busyRunsOf>) => {
    const during = hold.busy;
    if (during !== undefined && (new Error().stack ?? "").includes("decision-update")) { hold.busy = undefined; await during(); }
    return actual.busyRunsOf(...args);
  } };
});
vi.mock("../run-execution.js", async (original) => {
  const actual = await original<typeof import("../run-execution.js")>();
  return { ...actual, startStudioExecution: (...args: Parameters<typeof actual.startStudioExecution>) => {
    hold.hooks.push(args[2]);
    const before = hold.before;
    if (before !== undefined) {
      hold.before = undefined;
      let execution!: ReturnType<typeof actual.startStudioExecution>;
      const started = before.then(() => (execution = actual.startStudioExecution(...args)).started);
      return { started, completed: started.then(() => execution.completed, () => execution === undefined ? Promise.reject(new Error("not started")) : execution.completed) };
    }
    const execution = actual.startStudioExecution(...args), gate = hold.start;
    hold.start = undefined;
    return gate === undefined ? execution : { completed: execution.completed, started: gate.then(() => execution.started) };
  } };
});

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { hold.start = undefined; hold.before = undefined; hold.tool = undefined; hold.hooks = []; hold.busy = undefined; for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const answerSchema = { type: "string" };
function entry(id: string, waits: readonly string[]): StudioProjectEntry {
  const definition = defineWorkflow({
    id, name: id,
    steps: [inputStep("input"), decisionStep("draft"), ...waits.map((wait) => waitStep(wait, { resumeKey: wait, config: { answerSchema } })), outputStep("final")],
    edges: [workflowEdge("input", "draft"), ...waits.flatMap((wait) => [workflowEdge("draft", wait), workflowEdge(wait, "final")])]
  });
  const app = createOmega({ providers: [], trace: new InMemoryTraceSink() });
  const workflow: AgentWorkflow = definition.workflow;
  return {
    id, kind: "workflow", label: id, source: { module: `./entries/${id}.ts`, export: "workflow" },
    body: { workflow, agents: [], tools: [], fixture: { workflow, app: app as never, definition: definition as never } }
  };
}

// Waits at `ask`; the run that carries on then runs `slow`, whose tool waits for `hold.tool`, so it stays executing.
function slowEntry(): StudioProjectEntry {
  const slow = tool({
    name: "slow_effect", description: "Wait until the test lets the step finish.", inputSchema: { label: "string" },
    execute: async () => { await (hold.tool ?? Promise.resolve()); return { done: true }; }
  });
  const definition = defineWorkflow({
    id: "slow", name: "slow",
    steps: [inputStep("input"), decisionStep("draft"), waitStep("ask", { resumeKey: "ask", config: { answerSchema } }), toolStep("slow", slow, { arguments: { label: "slow" } }), outputStep("final")],
    edges: [workflowEdge("input", "draft"), workflowEdge("draft", "ask"), workflowEdge("ask", "slow"), workflowEdge("slow", "final")]
  });
  const app = createOmega({ providers: [], trace: new InMemoryTraceSink() });
  const workflow: AgentWorkflow = definition.workflow;
  return {
    id: "slow", kind: "workflow", label: "slow", source: { module: "./entries/slow.ts", export: "workflow" },
    body: { workflow, agents: [], tools: [], fixture: { workflow, app: app as never, definition: definition as never } }
  };
}

async function start(extra: readonly StudioProjectEntry[] = []) {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-interrupt-update-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const project: StudioProject = {
    name: "interrupt-update-unit", root: dir, source: "manifest", secretValues: [], entries: [entry("ask", ["ask"]), entry("pair", ["left", "right"]), ...extra]
  };
  const server = await startStudioServer({ project, devStore });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const post = async (pathname: string, body: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${server.url}${pathname}`, {
      method: "POST", headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json", ...headers }, body: JSON.stringify(body)
    });
    return { status: response.status, headers: response.headers, body: await response.json() as Record<string, any> };
  };
  const waiting = async (entryId: string, input: unknown = { question: "which plan?" }) => {
    const thread = await client.createThread({ entryId });
    const run = await client.runOnThread(thread.id, { input });
    expect(run.status).toBe("waiting");
    const rows = (await listInterrupts(client, { runId: run.id })).interrupts;
    return { thread, run, rows };
  };
  const receipts = async () => (await client.send<{ receipts: Array<{ action: string; runId: string; detail: Record<string, unknown> }> }>("GET", "/studio/v1/receipts"))
    .receipts.filter((receipt) => receipt.action === "interrupt.resolve");
  return { client, post, waiting, receipts, devStore };
}

const outputOf = (run: StudioRunView, nodeId: string) => run.steps.filter((step) => step.nodeId === nodeId && step.status === "succeeded").at(-1)?.output;
const resolvePath = (row: StudioInterrupt) => `/studio/v1/interrupts/${encodeURIComponent(row.id)}/resolve`;

describe("resolve an interrupt with a state update (Command(resume, update)), deterministic native workflow", () => {
  it("answers and writes the state in one admission: the run that carries on has both, and the receipt names only the keys", async () => {
    const { client, post, waiting, receipts } = await start();
    const { thread, run, rows } = await waiting("ask");
    expect(rows.map((row) => [row.kind, row.nodeId, row.status])).toEqual([["wait", "ask", "pending"]]);
    const resolved = await post(resolvePath(rows[0]!), { decision: "answer", answer: "yes", update: { plan: "B-secret-value" } });
    expect(resolved.status).toBe(200);
    const answer = resolved.body as unknown as StudioInterruptResolved;
    expect(answer.interrupt).toMatchObject({ id: rows[0]!.id, status: "resolved" });
    // The run that carries on is the thread's newest: a fork of the waiting run, from the checkpoint after `draft`.
    expect(answer.run.id).not.toBe(run.id);
    expect(answer.run.status).toBe("succeeded");
    expect(answer.run.lineage).toMatchObject({ relation: "fork", parentRunId: run.id, editedNodeIds: ["draft"] });
    expect(outputOf(answer.run, "draft")).toMatchObject({ plan: "B-secret-value" });
    expect(outputOf(answer.run, "ask")).toMatchObject({ resumed: true, value: "yes" });
    // Its next checkpoint after the edited step carries the written value in its state.
    const after = answer.run.checkpoints.find((item) => item.phase === "after_superstep" && item.completedNodeIds.includes("ask"))!;
    expect(JSON.stringify(after.state)).toContain("B-secret-value");
    expect((await client.getThread(thread.id)).runCount).toBe(2);
    expect((await client.threadState(thread.id)).runId).toBe(answer.run.id);
    // One decision receipt: it records the update by its keys, never its values.
    const decided = await receipts();
    expect(decided).toHaveLength(1);
    expect(decided[0]!.detail).toMatchObject({ decision: "answer", update: { keys: ["plan"], runId: answer.run.id, asNode: "draft" } });
    expect(JSON.stringify(decided[0])).not.toContain("B-secret-value");
    expect(resolved.headers.get("studio-receipt-id")).toBe(answer.receipt.id);
    expect((await listInterrupts(client, { status: "pending" })).interrupts).toEqual([]);
    // The waiting run was superseded: it ends cancelled, a forced sync never reopens its gate, and nothing resumes it.
    expect((await client.getRun(run.id)).status).toBe("cancelled");
    expect((await client.send<StudioInterrupt>("GET", `/studio/v1/interrupts/${encodeURIComponent(rows[0]!.id)}`)).status).toBe("resolved");
    expect((await listInterrupts(client, { status: "pending" })).interrupts).toEqual([]);
    const resumed = await post(`/studio/v1/runs/${encodeURIComponent(run.id)}/resume`, { checkpointId: run.lastCheckpointId, metadata: { workflowResumes: { ask: "no" } } });
    expect(resumed.status).toBeGreaterThanOrEqual(400);
    expect(await receipts()).toHaveLength(1);
  }, 20_000);

  it("refuses an update the state write refuses (422 with details): no decision, no receipt, no new run, still waiting", async () => {
    const { client, post, waiting, receipts } = await start();
    // A string input: `draft` outputs a string, which has no field to write.
    const { thread, run, rows } = await waiting("ask", "which plan?");
    const refused = await post(resolvePath(rows[0]!), { decision: "answer", answer: "yes", update: { plan: "B" } });
    expect(refused.status).toBe(422);
    expect(refused.body.error).toMatchObject({ code: "patch_invalid_pointer", details: { nodeId: "draft" } });
    expect((await listInterrupts(client, { runId: run.id })).interrupts.map((row) => row.status)).toEqual(["pending"]);
    expect((await client.getRun(run.id)).status).toBe("waiting");
    expect(await receipts()).toEqual([]);
    expect((await client.getThread(thread.id)).runCount).toBe(1);
    // The same decision without the update is taken as before.
    const plain = await post(resolvePath(rows[0]!), { decision: "answer", answer: "yes" });
    expect(plain.status).toBe(200);
    expect(plain.body.run).toMatchObject({ id: run.id, status: "succeeded" });
    expect(plain.body.receipt.detail).not.toHaveProperty("update");
  }, 20_000);

  it("refuses an update for a run no state write reaches (not on a thread): 422 invalid_decision, nothing changes", async () => {
    const { client, post, receipts } = await start();
    const run = await client.send<{ id: string; status: string }>("POST", "/studio/v1/runs", { entry: "ask", input: { question: "which plan?" } });
    expect(run.status).toBe("waiting");
    const rows = (await listInterrupts(client, { runId: run.id })).interrupts;
    const refused = await post(resolvePath(rows[0]!), { decision: "answer", answer: "yes", update: { plan: "B" } });
    expect([refused.status, refused.body.error.code]).toEqual([422, "invalid_decision"]);
    expect(refused.body.error.details).toMatchObject({ field: "update" });
    expect((await client.getRun(run.id)).status).toBe("waiting");
    expect(await receipts()).toEqual([]);
  }, 20_000);

  it("a batch with one refused update applies nothing; a batch whose updates fit answers every wait in one new run", async () => {
    const { client, post, waiting, receipts } = await start();
    const { thread, run, rows } = await waiting("pair");
    expect(rows).toHaveLength(2);
    const [left, right] = ["left", "right"].map((nodeId) => rows.find((row) => row.nodeId === nodeId)!);
    const bad = await post("/studio/v1/interrupts/resolve", { resolutions: [
      { interruptId: left!.id, decision: "answer", answer: "L", update: { plan: "B" } },
      { interruptId: right!.id, decision: "answer", answer: "R", update: { plan: "C" } }
    ] });
    expect(bad.status).toBe(422);
    const many = (prefix: string) => Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`${prefix}${i}`, i]));
    const tooMany = await post("/studio/v1/interrupts/resolve", { resolutions: [
      { interruptId: left!.id, decision: "answer", answer: "L", update: many("l") },
      { interruptId: right!.id, decision: "answer", answer: "R", update: many("r") }
    ] });
    expect([tooMany.status, tooMany.body.error.code]).toEqual([422, "invalid_decision"]);
    expect((await listInterrupts(client, { runId: run.id })).interrupts.map((row) => row.status)).toEqual(["pending", "pending"]);
    expect(await receipts()).toEqual([]);
    expect((await client.getThread(thread.id)).runCount).toBe(1);
    const good = await post("/studio/v1/interrupts/resolve", { resolutions: [
      { interruptId: left!.id, decision: "answer", answer: "L", update: { plan: "B" } },
      { interruptId: right!.id, decision: "answer", answer: "R", update: { owner: "ops" } }
    ] });
    expect(good.status).toBe(200);
    const decided = (good.body as unknown as StudioInterruptsResolved).receipts;
    expect(decided.map((receipt) => receipt.interruptId)).toEqual([left!.id, right!.id]);
    const forkId = (decided[0]!.detail as { update: { runId: string } }).update.runId;
    expect(decided.map((receipt) => (receipt.detail as { update: { keys: string[] } }).update.keys)).toEqual([["plan"], ["owner"]]);
    const fork = await client.getRun(forkId);
    expect(fork.status).toBe("succeeded");
    expect(outputOf(fork, "draft")).toMatchObject({ plan: "B", owner: "ops" });
    expect(outputOf(fork, "left")).toMatchObject({ value: "L" });
    expect(outputOf(fork, "right")).toMatchObject({ value: "R" });
    expect((await client.getThread(thread.id)).runCount).toBe(2);
  }, 20_000);

  it("a keyed retry replays the same answer and never writes the state twice", async () => {
    const { client, post, waiting, receipts } = await start();
    const { thread, rows } = await waiting("ask");
    const body = { decision: "answer", answer: "yes", update: { plan: "B" } };
    const first = await post(resolvePath(rows[0]!), body, { "idempotency-key": "resolve-with-update-1" });
    const again = await post(resolvePath(rows[0]!), body, { "idempotency-key": "resolve-with-update-1" });
    expect([first.status, again.status]).toEqual([200, 200]);
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    expect(again.body).toEqual(first.body);
    expect(await receipts()).toHaveLength(1);
    expect((await client.getThread(thread.id)).runCount).toBe(2);
  }, 20_000);

  it("refuses a malformed update at intake (400)", async () => {
    const { post, waiting } = await start();
    const { rows } = await waiting("ask");
    for (const update of [[], "plan", {}, null]) {
      const refused = await post(resolvePath(rows[0]!), { decision: "answer", answer: "yes", update });
      expect([refused.status, refused.body.error.details]).toEqual([400, { field: "update" }]);
    }
  }, 20_000);
});

// Repair r3 (re-lens #4422): an update is written only at the checkpoint right before the step that waits, at the top level.
const wait = (id: string) => waitStep(id, { resumeKey: id, config: { answerSchema } });
function nested(id: string, child: Parameters<typeof subworkflowStep>[1], kind: "subworkflow" | "map" | "side"): StudioProjectEntry {
  const inner = kind === "map" ? mapStep("sub", child, { inputFrom: "input.items" }) : subworkflowStep("sub", child);
  const definition = defineWorkflow({
    id, name: id,
    steps: [inputStep("input"), decisionStep("draft"), ...(kind === "side" ? [decisionStep("side")] : []), inner, outputStep("final")],
    edges: [workflowEdge("input", "draft"), workflowEdge("draft", "sub"), workflowEdge("sub", "final"),
      ...(kind === "side" ? [workflowEdge("draft", "side"), workflowEdge("side", "final")] : [])]
  });
  const app = createOmega({ providers: [], trace: new InMemoryTraceSink() });
  const workflow: AgentWorkflow = definition.workflow;
  return {
    id, kind: "workflow", label: id, source: { module: `./entries/${id}.ts`, export: "workflow" },
    body: { workflow, agents: [], tools: [], fixture: { workflow, app: app as never, definition: definition as never } }
  };
}
const twoWaits = defineWorkflow({ id: "two-waits", name: "two-waits", steps: [inputStep("input"), wait("w1"), wait("w2"), outputStep("done")],
  edges: [workflowEdge("input", "w1"), workflowEdge("w1", "w2"), workflowEdge("w2", "done")] });
const innerWork = defineWorkflow({ id: "inner-work", name: "inner-work", steps: [inputStep("input"), decisionStep("c1"), wait("w"), outputStep("done")],
  edges: [workflowEdge("input", "c1"), workflowEdge("c1", "w"), workflowEdge("w", "done")] });
const NESTED = [nested("rewait", twoWaits, "side"), nested("inner", innerWork, "subworkflow"), nested("mapped", innerWork, "map")];
const succeeded = (run: StudioRunView, nodeId: string) => run.steps.filter((step) => step.nodeId === nodeId && step.status === "succeeded").length;

describe("interrupt update r3: only at the waiting checkpoint, top level, and never beside a cancel", () => {
  it("N1: an update after a re-wait on a resumed superstep is refused (422 field=update); nothing re-runs, and a plain answer still works", async () => {
    const { client, post, waiting } = await start(NESTED);
    const { run, rows } = await waiting("rewait");
    expect(succeeded(run, "side")).toBe(1);
    const first = await post(resolvePath(rows.find((row) => row.key === "sub/w1")!), { decision: "answer", answer: "one" });
    expect(first.status).toBe(200);
    expect(first.body.run).toMatchObject({ id: run.id, status: "waiting" });
    const second = (await listInterrupts(client, { runId: run.id })).interrupts.find((row) => row.status === "pending")!;
    expect(second.key).toBe("sub/w2");
    const refused = await post(resolvePath(second), { decision: "answer", answer: "two", update: { plan: "B" } });
    expect(refused.status, JSON.stringify(refused.body)).toBe(422);
    expect(refused.body).toMatchObject({ error: { code: "invalid_decision", details: { field: "update" } } });
    // Refused by the re-wait guard itself (no checkpoint right before the wait), not only by the nested-wait guard.
    expect(refused.body.error.message).toMatch(/waits again inside a step it resumed/);
    const after = await client.getRun(run.id);
    expect(after.status).toBe("waiting");
    expect(succeeded(after, "side")).toBe(1);
    expect((await client.threadRuns(after.threadId!)).runs.map((item) => item.id)).toEqual([run.id]);
    const answered = await post(resolvePath(second), { decision: "answer", answer: "two" });
    expect(answered.status).toBe(200);
    expect(answered.body.run).toMatchObject({ id: run.id, status: "succeeded" });
  });

  it.each([["inner", { question: "q" }], ["mapped", { items: [{ n: 1 }] }]] as const)(
    "N2: an update on a wait inside a %s child is refused (422 field=update); the child's finished inner nodes never re-run", async (entryId, input) => {
      const { client, post, waiting } = await start(NESTED);
      const { run, rows } = await waiting(entryId, input);
      expect(rows).toHaveLength(1);
      const refused = await post(resolvePath(rows[0]!), { decision: "answer", answer: "yes", update: { plan: "B" } });
      expect(refused.status, JSON.stringify(refused.body)).toBe(422);
      expect(refused.body).toMatchObject({ error: { code: "invalid_decision", details: { field: "update" } } });
      expect(refused.body.error.message).toMatch(/inside a subworkflow or map step/);
      const after = await client.getRun(run.id);
      expect(after.status).toBe("waiting");
      expect((await client.threadRuns(after.threadId!)).runs.map((item) => item.id)).toEqual([run.id]);
      const answered = await post(resolvePath(rows[0]!), { decision: "answer", answer: "yes" });
      expect(answered.status).toBe(200);
      expect(answered.body.run).toMatchObject({ id: run.id, status: "succeeded" });
    });

  it("N4 (P3): the run that carries on runs with the waiting run's durability, not only reports it", async () => {
    const { client, post } = await start();
    const thread = await client.createThread({ entryId: "ask" });
    const run = await client.runOnThread(thread.id, { input: { question: "which plan?" }, durability: "exit" });
    expect(run.status).toBe("waiting");
    const row = (await listInterrupts(client, { runId: run.id })).interrupts[0]!;
    hold.hooks = [];
    const resolved = await post(resolvePath(row), { decision: "answer", answer: "yes", update: { plan: "B" } });
    expect(resolved.status).toBe(200);
    expect((resolved.body.run as StudioRunView).policy).toMatchObject({ durability: "exit" });
    expect(hold.hooks).toHaveLength(1);
    expect(hold.hooks[0]).toMatchObject({ durability: "exit" });
  });

  it("N3: a cancel of the waiting run while the update holds it is refused (409, retryable) and never leaves two live runs", async () => {
    const { client, post, waiting } = await start();
    const { run, rows } = await waiting("ask");
    let open!: () => void;
    hold.start = new Promise<void>((resolve) => { open = resolve; });
    const resolving = post(resolvePath(rows[0]!), { decision: "answer", answer: "yes", update: { plan: "B" } });
    // Wait until the update holds R1's core claim (the carrying run is created but held at its start).
    let held = false;
    for (let i = 0; i < 500 && !held; i++) {
      held = (await client.threadRuns(run.threadId!)).runs.length === 2;
      if (!held) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(held).toBe(true);
    const cancel = await post(`/studio/v1/runs/${encodeURIComponent(run.id)}/cancel`, {});
    expect(cancel.status, JSON.stringify(cancel.body)).toBe(409);
    expect(cancel.body).toMatchObject({ error: { code: "run_not_cancellable", details: { refusal: "busy", retryable: true } } });
    open();
    const resolved = await resolving;
    expect(resolved.status).toBe(200);
    const carried = resolved.body.run as StudioRunView;
    const superseded = await client.getRun(run.id);
    expect(superseded).toMatchObject({ status: "cancelled", policy: { cancellationReason: "superseded", supersededBy: carried.id } });
    // Exactly one run carried on and ended; a retried cancel of R1 finds it already ended as superseded.
    expect((await client.getRun(carried.id)).status).toBe("succeeded");
    expect((await client.threadRuns(run.threadId!)).runs.map((item) => [item.id, item.status]).sort())
      .toEqual([[carried.id, "succeeded"], [run.id, "cancelled"]].sort());
    const retried = await post(`/studio/v1/runs/${encodeURIComponent(run.id)}/cancel`, {});
    expect(retried.status, JSON.stringify(retried.body)).toBe(200);
    expect((await client.getRun(run.id)).policy).toMatchObject({ cancellationReason: "superseded", supersededBy: carried.id });
  }, 20_000);

  it("a cancel of the waiting run while the update reads the thread's busy runs wins: the update is 409 and starts nothing", async () => {
    const { client, post, waiting, receipts, devStore } = await start();
    const { run, rows } = await waiting("ask");
    let cancel: Awaited<ReturnType<typeof post>> | undefined;
    hold.busy = async () => { cancel = await post(`/studio/v1/runs/${encodeURIComponent(run.id)}/cancel`, {}); };
    const resolved = await post(resolvePath(rows[0]!), { decision: "answer", answer: "yes", update: { plan: "B" } });
    expect(cancel?.status, JSON.stringify(cancel?.body)).toBe(200);
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(409);
    expect(resolved.body).toMatchObject({ error: { code: "invalid_run" } });
    expect((await client.getRun(run.id)).status).toBe("cancelled");
    expect(devStore.policies.get(run.id)?.supersededBy).toBeUndefined();
    expect((await client.threadRuns(run.threadId!)).runs.map((item) => item.id)).toEqual([run.id]);
    expect(await receipts()).toEqual([]);
  }, 20_000);

  it("N3: a decision-update claim a crashed update left behind never blocks a cancel", async () => {
    const { client, post, waiting, devStore } = await start();
    const { run } = await waiting("ask");
    // The claim stays on the record, but no update in this process holds the run (as after a crash before supersede).
    await claimWaitingWorkflowRun(devStore.runs, run.id, { source: "omega-studio-decision-update", expectedCheckpointId: run.checkpoints.at(-1)!.id });
    const cancel = await post(`/studio/v1/runs/${encodeURIComponent(run.id)}/cancel`, {});
    expect(cancel.status, JSON.stringify(cancel.body)).toBe(200);
    expect((await client.getRun(run.id)).status).toBe("cancelled");
  });
});

describe("interrupt update r4: the run that carries on holds its thread from the busy check until it has started", () => {
  async function inWindow() {
    const harness = await start([slowEntry()]);
    const { thread, run, rows } = await harness.waiting("slow");
    let openStart!: () => void, openTool!: () => void;
    hold.before = new Promise<void>((resolve) => { openStart = resolve; });
    hold.tool = new Promise<void>((resolve) => { openTool = resolve; });
    cleanups.push(() => { openStart(); openTool(); });
    const calls = hold.hooks.length;
    const resolving = harness.post(resolvePath(rows[0]!), { decision: "answer", answer: "yes", update: { plan: "B" } });
    // The update has claimed the waiting run and asked for the new run, which has not begun (no event, no link).
    for (let i = 0; i < 500 && hold.hooks.length === calls; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(hold.hooks.length).toBe(calls + 1);
    expect((await harness.client.threadRuns(thread.id)).runs.map((item) => item.id)).toEqual([run.id]);
    return { ...harness, thread, run, resolving, openStart, openTool };
  }
  // What the request answered within `ms`, or "pending" while it still waits for the thread.
  const answeredWithin = async (promise: Promise<unknown>, ms: number) =>
    Promise.race([promise, new Promise<string>((resolve) => setTimeout(() => resolve("pending"), ms))]);

  it("a DELETE of the thread during the update's start waits, then is refused (409 thread_busy) and never orphans the new run", async () => {
    const { client, thread, run, resolving, openStart, openTool } = await inWindow();
    const deleting = client.deleteThread(thread.id).then(() => ({ status: 200, code: undefined as string | undefined }), (error: { status?: number; code?: string }) => ({ status: error.status ?? 0, code: error.code }));
    expect(await answeredWithin(deleting, 200)).toBe("pending");
    openStart();
    const deleted = await deleting;
    expect(deleted).toEqual({ status: 409, code: "thread_busy" });
    openTool();
    const resolved = await resolving;
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
    const carried = resolved.body.run as StudioRunView;
    expect(carried.status, JSON.stringify(carried.steps.filter((step) => step.status === "failed"))).toBe("succeeded");
    expect(carried.threadId).toBe(thread.id);
    expect((await client.getThread(thread.id)).id).toBe(thread.id);
    expect((await client.threadRuns(thread.id)).runs.map((item) => item.id).sort()).toEqual([carried.id, run.id].sort());
  }, 20_000);

  it("a runOnThread with multitaskStrategy reject during the update's start is refused (409 thread_busy): no run beside the new one", async () => {
    const { client, thread, run, resolving, openStart, openTool } = await inWindow();
    const starting = client.runOnThread(thread.id, { input: { question: "again?" }, multitaskStrategy: "reject" }, { background: true })
      .then((view) => ({ status: 201, code: undefined as string | undefined, id: view.id as string | undefined }),
        (error: { status?: number; code?: string }) => ({ status: error.status ?? 0, code: error.code, id: undefined }));
    expect(await answeredWithin(starting, 200)).toBe("pending");
    openStart();
    expect(await starting).toEqual({ status: 409, code: "thread_busy", id: undefined });
    openTool();
    const resolved = await resolving;
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
    const carried = resolved.body.run as StudioRunView;
    expect((await client.threadRuns(thread.id)).runs.map((item) => item.id).sort()).toEqual([carried.id, run.id].sort());
  }, 20_000);
});
