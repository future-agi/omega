// Time travel through the real /studio/v1 routes, in process, on a file-backed dev store (W8 acceptance at the API).
// Scripted (deterministic) function models; the approval-pair and nested entries are the Studio fixture's own.
//
// Fake-detector: FORK-A (route's /content patched to {"route":"slow"} at step 2) executes `slow, final`, where a plain
// replay from the same checkpoint executes `fast, final`; a replay of an APPROVED approval-pair run from its waiting
// checkpoint pauses at both approvals again (copying the stored input would silently re-apply the decisions).
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  agent, agentStep, canonicalJson, createOmega, decisionStep, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, tool, toolStep, workflowEdge, type AgentWorkflow
} from "@omega/core";
import { functionModel } from "@omega/core/testing";
import {
  getRunTrace, studioOpenApiDocument, StudioClient, StudioClientError, validateStudioJsonSchema, type StudioForkRequest, type StudioRunView
} from "@omega/studio-protocol";
import { app as approvalApp, workflow as approvalPair } from "../../fixtures/studio-fixture/entries/approval-pair.js";
import { app as nestedApp, workflow as nested } from "../../fixtures/studio-fixture/entries/nested.js";
import type { StudioProject, StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { personsInput } from "./fork-plan.js";

const FAST = JSON.stringify({ route: "fast" });
const SLOW = JSON.stringify({ route: "slow" });
const TO_SLOW = [{ nodeId: "route", op: "replace" as const, path: "/content", value: SLOW }];
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** The fixture's `router` with a deterministic function model (immediate by default). `edit` changes the code. */
function routerEntry(edit: "none" | "rename-fast" | "slow-config" = "none",
  model = functionModel({ id: "fork-router-scripted-deterministic", respond: async () => FAST })): StudioProjectEntry {
  const route = agent({ id: "route-agent", name: "Route", model: model.id, instructions: "Route.", memory: false });
  const fast = edit === "rename-fast" ? "fast2" : "fast";
  const definition = defineWorkflow({
    id: "router", name: "Router",
    steps: [inputStep("input"), agentStep("route", route), decisionStep(fast, { label: "Fast lane" }),
      decisionStep("slow", { label: edit === "slow-config" ? "Slow lane (changed)" : "Slow lane" }), outputStep("final")],
    edges: [
      workflowEdge("input", "route"),
      workflowEdge("route", fast, { kind: "branch", condition: { path: "output.content", equals: FAST } }),
      workflowEdge("route", "slow", { kind: "branch", condition: { path: "output.content", equals: SLOW } }),
      workflowEdge(fast, "final"),
      workflowEdge("slow", "final")
    ]
  });
  const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
  return entry("router", definition, app);
}

function entry(id: string, definition: { readonly workflow: AgentWorkflow }, app: unknown): StudioProjectEntry {
  const workflow = definition.workflow;
  return {
    id, kind: "workflow", label: id, source: { module: `./entries/${id}.ts`, export: "workflow" },
    body: { workflow, agents: [], tools: [], fixture: { workflow, app: app as never, definition: definition as never } }
  };
}

async function start(dir: string, router: StudioProjectEntry = routerEntry()) {
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const project: StudioProject = {
    name: "fork-unit", root: dir, source: "manifest", secretValues: [],
    entries: [router, entry("approval-pair", approvalPair, approvalApp), entry("nested", nested, nestedApp)]
  };
  const server = await startStudioServer({ project, devStore });
  const stop = async () => { await server.close(); devStore.close(); };
  cleanups.push(stop);
  return { client: new StudioClient({ baseUrl: server.url, token: server.token }), server, devStore, stop };
}

function workspace(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-fork-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function refusal(promise: Promise<unknown>): Promise<StudioClientError> {
  try { await promise; } catch (error) { if (error instanceof StudioClientError) return error; throw error; }
  throw new Error("expected a refusal");
}

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const ranAfter = (run: StudioRunView, superstep: number) => run.steps.filter((step) => step.superstep > superstep).map((step) => step.nodeId);
const afterRoute = (run: StudioRunView) => run.checkpoints.find((item) => item.phase === "after_superstep" && item.completedNodeIds.includes("route"))!;

const document = studioOpenApiDocument();
const valid = (name: string, value: unknown) => validateStudioJsonSchema({ $ref: `#/components/schemas/${name}` }, value, document);

async function initialCheckpoint() {
  const calls: string[] = [];
  const first = tool({
    name: "entry_effect", description: "Record the deterministic entry input.", inputSchema: { value: "string" },
    execute: ({ value }: { value: string }) => { calls.push(value); return { value }; }
  });
  const definition = defineWorkflow({
    id: "initial-entry", name: "Initial entry",
    steps: [toolStep("entry", first, { arguments: { value: "{{input.value}}" } }), outputStep("final")],
    edges: [workflowEdge("entry", "final")]
  });
  const { client } = await start(workspace(), entry("initial-entry", definition, createOmega({ trace: new InMemoryTraceSink() })));
  const thread = await client.createThread({ entryId: "initial-entry" });
  const parent = await client.runOnThread(thread.id, { input: { value: "original" }, breakpoints: { before: ["entry"] } });
  expect(parent).toMatchObject({ status: "paused", steps: [], supersteps: 0 });
  expect(calls).toEqual([]);
  expect(parent.checkpoints).toHaveLength(1);
  const checkpoint = parent.checkpoints[0]!;
  expect(checkpoint).toMatchObject({ phase: "after_superstep", superstep: -1, nextNodeIds: ["entry"], state: { input: { value: "original" } } });
  return { client, parent, checkpoint, calls };
}

describe("fork and replay over /studio/v1, scripted (deterministic)", () => {
  it("initial checkpoint: dry-run preview conforms with plan step 0", async () => {
    const { client, parent, checkpoint, calls } = await initialCheckpoint();
    const preview = await client.previewFork(parent.id, { checkpointId: checkpoint.id });
    expect(preview.plan).toMatchObject({ kind: "replay", step: 0, frontier: ["entry"], inheritedNodeIds: [], willRun: ["entry", "final"] });
    expect((await client.listRuns()).runs).toHaveLength(1);
    expect(calls).toEqual([]);
    for (const step of [-1, 0.5, null]) {
      expect(valid("StudioForkPlan", { ...preview.plan, step })).not.toEqual([]);
    }
    expect(valid("StudioForkPreview", preview)).toEqual([]);
  });

  it("initial checkpoint: replay lineage conforms with parentStep 0", async () => {
    const { client, parent, checkpoint } = await initialCheckpoint();
    const replay = await client.fork(parent.id, { checkpointId: checkpoint.id });
    expect(replay.run.lineage).toMatchObject({ relation: "replay", parentRunId: parent.id, parentCheckpointId: checkpoint.id, parentStep: 0 });
    for (const parentStep of [-1, 0.5]) {
      expect(valid("StudioRunLineage", { ...replay.run.lineage, parentStep })).not.toEqual([]);
    }
    expect(valid("StudioRunLineage", { ...replay.run.lineage, parentStep: null })).toEqual([]);
    expect.soft(valid("StudioRunLineage", replay.run.lineage)).toEqual([]);
    expect(valid("StudioForkResult", replay)).toEqual([]);
  });

  it("initial checkpoint: replay executes entry from the original input exactly once", async () => {
    const { client, parent, checkpoint, calls } = await initialCheckpoint();
    const before = hash(await client.getRun(parent.id));
    const replay = await client.fork(parent.id, { checkpointId: checkpoint.id });
    expect(replay.run.id).not.toBe(parent.id);
    expect(replay.run.status).toBe("succeeded");
    expect(replay.run.steps.map((step) => [step.nodeId, step.superstep])).toEqual([["entry", 0], ["final", 1]]);
    expect(calls).toEqual(["original"]);
    expect(hash(await client.getRun(parent.id))).toBe(before);
  });

  it("fake-detector: FORK-A runs slow, final; a replay from the same checkpoint runs fast, final; the dry run creates nothing", async () => {
    const { client } = await start(workspace());
    const thread = await client.createThread({ entryId: "router" });
    const parent = await client.runOnThread(thread.id, { input: { question: "where?" } });
    expect(parent.steps.map((step) => step.nodeId)).toEqual(["input", "route", "fast", "final"]);
    const before = hash(await client.getRun(parent.id));
    const at = afterRoute(parent);
    const request: StudioForkRequest = { checkpointId: at.id, patch: TO_SLOW, reason: "try the slow path" };
    const preview = await client.previewFork(parent.id, request);
    expect(preview.plan).toMatchObject({
      kind: "fork", step: 2, frontier: ["slow"], wasFrontier: ["fast"], willRun: ["slow", "final"], nowUnreachable: ["fast"],
      editedNodeIds: ["route"], inheritedNodeIds: ["input", "route"], drift: { status: "ok" }
    });
    expect((await client.listRuns()).runs).toHaveLength(1);
    expect((await client.getThread(thread.id)).runCount).toBe(1);
    const forked = await client.fork(parent.id, request);
    expect(forked.run.status).toBe("succeeded");
    const receipts = await client.send<{ receipts: Array<{ runId: string; detail: { planHash?: string } }> }>("GET", "/studio/v1/receipts");
    expect(receipts.receipts.find((receipt) => receipt.runId === forked.run.id)?.detail.planHash)
      .toBe(`sha256:${createHash("sha256").update(canonicalJson(forked.plan)).digest("hex")}`);
    expect(ranAfter(forked.run, at.superstep)).toEqual(["slow", "final"]);
    expect(forked.run).toMatchObject({ threadId: thread.id, entryId: "router" });
    expect(forked.run.lineage).toMatchObject({
      relation: "fork", parentRunId: parent.id, parentCheckpointId: at.id, rootRunId: parent.id, editedNodeIds: ["route"], reason: "try the slow path"
    });
    const replay = await client.fork(parent.id, { checkpointId: at.id });
    expect(replay.plan.kind).toBe("replay");
    expect(ranAfter(replay.run, at.superstep)).toEqual(["fast", "final"]);
    expect(replay.run.lineage).toMatchObject({ relation: "replay", parentRunId: parent.id, editedNodeIds: [] });
    // The original run's JSON is the same before and after; the thread lists both new runs under it.
    expect(hash(await client.getRun(parent.id))).toBe(before);
    const runs = (await client.getThread(thread.id)).runs;
    expect(runs.map((run) => [run.id, run.parentRunId ?? null, run.relation ?? null])).toEqual([
      [parent.id, null, null], [forked.run.id, parent.id, "fork"], [replay.run.id, parent.id, "replay"]
    ]);
    // A fork of the fork names the same root.
    const again = await client.fork(forked.run.id, { checkpointId: afterRoute(forked.run).id });
    expect(again.run.lineage).toMatchObject({ parentRunId: forked.run.id, rootRunId: parent.id });
  });

  it("R23F-CONTROL-OMEGA-FORK-BESIDE-ACTIVE-RUN", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    const model = functionModel({ id: "fork-router-held-deterministic", respond: async () => {
      if (++calls === 2) await held;
      return FAST;
    } });
    const { client, server } = await start(workspace(), routerEntry("none", model));
    const thread = await client.createThread({ entryId: "router" });
    const parent = await client.runOnThread(thread.id, { input: { question: "parent" } });
    expect(parent.status).toBe("succeeded");
    const active = await client.runOnThread(thread.id, { input: { question: "held" } }, { background: true });
    try {
      // The second run is inside its model, not merely queued or paused at a breakpoint.
      await vi.waitFor(() => expect(calls).toBe(2));
      expect((await client.getRun(active.id)).status).toBe("running");
      const response = await fetch(`${server.url}/studio/v1/runs/${parent.id}/fork`, {
        method: "POST", headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" },
        body: JSON.stringify({ checkpointId: afterRoute(parent).id })
      });
      expect(response.status).toBe(201);
      const { run } = await response.json() as { run: StudioRunView };
      expect([parent.id, active.id]).not.toContain(run.id);
      expect(run).toMatchObject({ status: "succeeded", threadId: thread.id, entryId: "router",
        lineage: { relation: "replay", parentRunId: parent.id } });
      expect((await client.getThread(thread.id)).runCount).toBe(3);
      expect((await client.getRun(active.id)).status).toBe("running");
    } finally {
      release();
      await client.join(active.id);
    }
  });

  it("refuses with the step to use: an earlier step, an approval node, a bad pointer, a finished checkpoint, a missing run", async () => {
    const { client } = await start(workspace());
    const parent = await client.runOnThread((await client.createThread({ entryId: "router" })).id, { input: { question: "where?" } });
    const at = afterRoute(parent);
    const later = parent.checkpoints.find((item) => item.phase === "after_superstep" && item.superstep === at.superstep + 1)!;
    const early = await refusal(client.previewFork(parent.id, { checkpointId: later.id, patch: TO_SLOW }));
    expect([early.status, early.code, early.details?.step]).toEqual([422, "patch_out_of_scope", 2]);
    const pointer = await refusal(client.fork(parent.id, { checkpointId: at.id, patch: [{ nodeId: "route", op: "replace", path: "/nope", value: 1 }] }));
    expect([pointer.status, pointer.code]).toEqual([422, "patch_invalid_pointer"]);
    expect((await refusal(client.fork(parent.id, { checkpointId: parent.checkpoints.at(-1)!.id }))).code).toBe("checkpoint_not_replayable");
    expect((await refusal(client.fork("no-such-run", { checkpointId: at.id }))).status).toBe(404);
    const pair = await client.runOnThread((await client.createThread({ entryId: "approval-pair" })).id, { input: { amount: 140 } });
    const first = pair.checkpoints.find((item) => item.phase === "after_superstep")!;
    const decision = await refusal(client.previewFork(pair.id, { checkpointId: first.id, patch: [{ nodeId: "refund", op: "replace", path: "", value: {} }] }));
    expect([decision.status, decision.code]).toEqual([422, "patch_forbidden_node_kind"]);
    expect((await client.listRuns()).runs).toHaveLength(2);
  });

  it("fake-detector: a replay of an approved run from its waiting checkpoint pauses again; a fork from before the approvals asks again", async () => {
    const { client } = await start(workspace());
    const thread = await client.createThread({ entryId: "approval-pair" });
    const waiting = await client.runOnThread(thread.id, { input: { amount: 140 } });
    expect(waiting.status).toBe("waiting");
    const wait = waiting.checkpoints.at(-1)!;
    for (const nodeId of ["refund", "discount"]) {
      const pending = (await client.send<{ interrupts: Array<{ id: string; nodeId: string }> }>("GET", `/studio/v1/interrupts?runId=${waiting.id}`))
        .interrupts.find((item) => item.nodeId === nodeId)!;
      await client.send("POST", `/studio/v1/interrupts/${pending.id}/resolve`, { decision: "approve", reason: "checked" });
    }
    const approved = await client.join(waiting.id);
    expect(approved.status).toBe("succeeded");
    const replay = await client.fork(approved.id, { checkpointId: wait.id });
    expect(replay.plan.droppedDecisions.map((item) => item.nodeId).sort()).toEqual(["discount", "refund"]);
    expect(replay.plan.inheritedDecisions).toEqual([]);
    expect(replay.run.status).toBe("waiting");
    expect(replay.run.checkpoints.at(-1)!.nextNodeIds.slice().sort()).toEqual(["discount", "refund"]);
    const asked = (await client.send<{ interrupts: Array<{ nodeId: string }> }>("GET", `/studio/v1/interrupts?runId=${replay.run.id}`)).interrupts;
    expect(asked.map((item) => item.nodeId).sort()).toEqual(["discount", "refund"]);
    const first = approved.checkpoints.find((item) => item.phase === "after_superstep" && item.superstep === 0)!;
    const fork = await client.fork(approved.id, { checkpointId: first.id, patch: [{ nodeId: "input", op: "replace", path: "/amount", value: 90 }] });
    expect(fork.run.status).toBe("waiting");
    expect((await client.getRun(approved.id)).status).toBe("succeeded");
  }, 20_000);

  it("changed code: a renamed node is blocked and named; a changed node needs acknowledgeDrift (409), then runs the current code", async () => {
    const dir = workspace();
    const first = await start(dir);
    const parent = await first.client.runOnThread((await first.client.createThread({ entryId: "router" })).id, { input: { question: "where?" } });
    const at = afterRoute(parent);
    await first.stop();
    const renamed = await start(dir, routerEntry("rename-fast"));
    const blocked = await refusal(renamed.client.fork(parent.id, { checkpointId: at.id, acknowledgeDrift: true }));
    expect([blocked.status, blocked.code, blocked.message]).toEqual([409, "checkpoint_not_forkable", "Can't fork: node `fast` no longer exists"]);
    await renamed.stop();
    const changed = await start(dir, routerEntry("slow-config"));
    const unacknowledged = await refusal(changed.client.previewFork(parent.id, { checkpointId: at.id, patch: TO_SLOW }));
    expect([unacknowledged.status, unacknowledged.code, unacknowledged.details?.nodeIds]).toEqual([409, "drift_not_acknowledged", ["slow"]]);
    const preview = await changed.client.previewFork(parent.id, { checkpointId: at.id, patch: TO_SLOW, acknowledgeDrift: true });
    expect(preview.plan.drift).toEqual({ status: "warn", reason: "Code changed since this run · 1 node", nodeIds: ["slow"], acknowledged: true });
    const forked = await changed.client.fork(parent.id, { checkpointId: at.id, patch: TO_SLOW, acknowledgeDrift: true });
    expect(ranAfter(forked.run, at.superstep)).toEqual(["slow", "final"]);
  });

  it("a copied thread is independent: a write to either one leaves every run of the other unchanged", async () => {
    const { client, devStore } = await start(workspace());
    const original = await client.createThread({ entryId: "router", name: "Original" });
    const parent = await client.runOnThread(original.id, { input: { question: "where?" } });
    const forked = await client.fork(parent.id, { checkpointId: afterRoute(parent).id, patch: TO_SLOW });
    const paused = await client.runOnThread(original.id, { input: { question: "later" }, breakpoints: { before: ["final"] } });
    expect(paused.status).toBe("paused");
    const copy = await client.copyThread(original.id, { name: "Copy" });
    expect([copy.name, copy.runCount, copy.entryId]).toEqual(["Copy", 3, "router"]);
    const [cParent, cFork, cPaused] = copy.runs;
    expect([cParent!.relation, cParent!.parentRunId, cFork!.relation, cFork!.parentRunId]).toEqual(["copy", parent.id, "fork", cParent!.id]);
    const copiedFork = await client.getRun(cFork!.id);
    expect(ranAfter(copiedFork, afterRoute(parent).superstep)).toEqual(["slow", "final"]);
    // Each copied run has its own trace, the original's spans renamed (the drawer never says no trace was kept for a copy).
    // The run's own span is named by its run id: the copy's by the copy's id.
    const spans = async (id: string) => (await getRunTrace(client, id)).spans
      .map((span) => [span.kind, span.name === id ? "<this run>" : span.name, span.nodeId, span.status]);
    for (const [from, to] of [[parent.id, cParent!.id], [forked.run.id, cFork!.id]] as const) {
      expect((await spans(from)).length).toBeGreaterThan(0);
      expect(await spans(to)).toEqual(await spans(from));
      expect((await getRunTrace(client, to)).runId).toBe(to);
    }
    const hashes = async (ids: readonly string[]) => Promise.all(ids.map(async (id) => hash(await client.getRun(id))));
    const originals = [parent.id, forked.run.id, paused.id];
    const copies = copy.runs.map((run) => run.id);
    const beforeOriginals = await hashes(originals);
    // Writes to the copy: Continue its paused run, start a run on it, rename it.
    expect((await client.continueRun(cPaused!.id)).status).toBe("succeeded");
    await client.runOnThread(copy.id, { input: { question: "new" } });
    await client.updateThread(copy.id, { name: "Copy renamed" });
    expect(await hashes(originals)).toEqual(beforeOriginals);
    expect((await client.getRun(paused.id)).status).toBe("paused");
    const beforeCopies = await hashes(copies);
    expect((await client.continueRun(paused.id)).status).toBe("succeeded");
    await client.runOnThread(original.id, { input: { question: "again" } });
    expect(await hashes(copies)).toEqual(beforeCopies);
    // The copy's runs run in the copy's session, not the original thread's.
    expect((await devStore.runs.get(cParent!.id))?.input.sessionId).toBe(copy.id);
  });

  it("nested: the parent level replays; a child-level fork is refused (422) with the parent step to use", async () => {
    const { client } = await start(workspace());
    const parent = await client.runOnThread((await client.createThread({ entryId: "nested" })).id, { input: { topic: "x" } });
    expect(parent.status).toBe("succeeded");
    const first = parent.checkpoints.find((item) => item.phase === "after_superstep" && item.superstep === 0)!;
    const replay = await client.fork(parent.id, { checkpointId: first.id });
    expect([replay.run.status, ranAfter(replay.run, 0)]).toEqual(["succeeded", ["research", "final"]]);
    const afterResearch = parent.checkpoints.find((item) => item.phase === "after_superstep" && item.completedNodeIds.includes("research"))!;
    const byNs = await refusal(client.fork(parent.id, { checkpointId: afterResearch.id, ns: ["research"] }));
    expect([byNs.status, byNs.code, byNs.details?.nodeId, byNs.details?.step]).toEqual([422, "fork_child_level", "research", 2]);
    // Exactly what is true: Studio holds the child only as the parent's step records it, so nothing promises its steps.
    expect(byNs.message).toBe("Forks start at the parent level: `research` runs a child workflow inside this run, and Studio forks only " +
      "the parent's steps. Edit `research`'s output at step 2 or replay the parent from the step before it instead.");
    // What the parent's step does record of the child: its run, by id and status.
    expect(parent.steps.find((step) => step.nodeId === "research")?.childRuns?.map((child) => [child.workflowId, child.status]))
      .toEqual([["research", "succeeded"]]);
    const byNode = await refusal(client.fork(parent.id, { checkpointId: afterResearch.id, patch: [{ nodeId: "echo", op: "replace", path: "", value: {} }] }));
    expect([byNode.status, byNode.code, byNode.details?.nodeId]).toEqual([422, "fork_child_level", "research"]);
  });

  it("a fork answers with its receipt; a replayed Idempotency-Key answers the same run and starts none; a dry run writes no receipt", async () => {
    const { client, server } = await start(workspace());
    const parent = await client.runOnThread((await client.createThread({ entryId: "router" })).id, { input: { question: "where?" } });
    const at = afterRoute(parent);
    const post = (query: string, headers: Record<string, string> = {}) => fetch(`${server.url}/studio/v1/runs/${parent.id}/fork${query}`, {
      method: "POST", headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json", ...headers },
      body: JSON.stringify({ checkpointId: at.id, patch: TO_SLOW })
    });
    const dry = await post("?dryRun=1");
    expect([dry.status, dry.headers.get("studio-receipt-id")]).toEqual([200, null]);
    const one = await post("", { "idempotency-key": "fork-key-1" });
    const two = await post("", { "idempotency-key": "fork-key-1" });
    const [a, b] = [await one.json() as { run: StudioRunView }, await two.json() as { run: StudioRunView }];
    expect([one.status, two.status, a.run.id, two.headers.get("idempotent-replayed")]).toEqual([201, 201, b.run.id, "true"]);
    expect(one.headers.get("studio-receipt-id")).toBe(two.headers.get("studio-receipt-id"));
    const receipts = await client.send<{ receipts: Array<{ action: string; runId: string | null; summary: string; detail: { parentRunId?: string } }> }>(
      "GET", "/studio/v1/receipts");
    const forks = receipts.receipts.filter((item) => item.action === "run.fork");
    expect(forks.map((item) => item.runId)).toEqual([a.run.id]);
    // The run record shows its words in a default view: the run it came from is in its detail, never its summary (rule 9).
    expect(forks.map((item) => [item.summary, item.detail.parentRunId])).toEqual([[expect.stringMatching(/^Forked at step \d+: edited route$/), parent.id]]);
    expect((await client.getThread(a.run.threadId!)).runCount).toBe(2);
  });
});

describe("a fork's input (pure)", () => {
  it("drops only a test's tag: the run's settings, decisions and identity stay, and an untagged input is the same object", () => {
    const decisions = { workflowApprovals: { refund: { approved: true } } };
    const settings = { studioPreset: { id: "preset_1", name: "Thanks line", version: 2 }, configurable: { reply: { tone: "warm" } } };
    const tagged = {
      input: { message: "A-1001" }, sessionId: "experiment-x-row_1",
      metadata: { ...decisions, ...settings, studioExperiment: { id: "experiment_1", dataset: "support-cases", rowId: "row_1", index: 0 } }
    };
    expect(personsInput(tagged)).toEqual({ input: { message: "A-1001" }, sessionId: "experiment-x-row_1", metadata: { ...decisions, ...settings } });
    expect(tagged.metadata.studioExperiment).toBeDefined();
    const plain = { input: { message: "A-1001" }, metadata: settings };
    expect(personsInput(plain)).toBe(plain);
    const bare = { input: "hi" };
    expect(personsInput(bare)).toBe(bare);
  });
});
