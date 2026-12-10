// Each Studio path that carries a run on from a stored checkpoint (Continue, fork, replay, state write, an interrupt decision and a
// thread run command) refuses a checkpoint written before graph fingerprints with 409 unless its request sets
// allowUnfingerprintedCheckpoint: true. A refusal starts no run and leaves the run as it was; the same request with the switch goes ahead.
// Deterministic native workflows with no model, over the real /studio/v1 routes on a file-backed dev store.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createOmega, decisionStep, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, waitStep, workflowEdge, workflowRunClaimId,
  type AgentWorkflow
} from "@omega/core";
import { StudioClient, StudioClientError, listInterrupts, type StudioRunView } from "@omega/studio-protocol/client";
import type { StudioProject, StudioProjectEntry } from "./project/types.js";
import { startStudioServer } from "./server.js";
import { StudioDevStore } from "./store/dev-store.js";

const LEGACY_WARNING = "A workflow checkpoint without a graph fingerprint was resumed";
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function entryOf(definition: { readonly workflow: AgentWorkflow }): StudioProjectEntry {
  const workflow = definition.workflow;
  const app = createOmega({ providers: [], trace: new InMemoryTraceSink() });
  return {
    id: workflow.id, kind: "workflow", label: workflow.id, source: { module: `./entries/${workflow.id}.ts`, export: "workflow" },
    body: { workflow, agents: [], tools: [], fixture: { workflow, app: app as never, definition: definition as never } }
  };
}

/** input -> draft -> final: runs to its end, or pauses where a breakpoint says. */
const plain = defineWorkflow({
  id: "plain-flow", name: "Plain flow",
  steps: [inputStep("input"), decisionStep("draft"), outputStep("final")],
  edges: [workflowEdge("input", "draft"), workflowEdge("draft", "final")]
});
/** input -> draft -> ask (waits for a string answer) -> final. */
const asking = defineWorkflow({
  id: "asking-flow", name: "Asking flow",
  steps: [inputStep("input"), decisionStep("draft"), waitStep("ask", { resumeKey: "ask", config: { answerSchema: { type: "string" } } }), outputStep("final")],
  edges: [workflowEdge("input", "draft"), workflowEdge("draft", "ask"), workflowEdge("ask", "final")]
});

async function boot() {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-switch-paths-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const project: StudioProject = { name: "switch-paths", root: dir, source: "manifest", secretValues: [], entries: [entryOf(plain), entryOf(asking)] };
  const server = await startStudioServer({ project, devStore });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const raw = (route: string, body: unknown) => fetch(server.url + route, {
    method: "POST", headers: { authorization: `Bearer ${server.token}`, "content-type": "application/json" }, body: JSON.stringify(body)
  });
  return { devStore, client, raw };
}
type Booted = Awaited<ReturnType<typeof boot>>;

/** Removes every checkpoint's graph fingerprint from the run's stored record and from its run-index row, and asserts both took effect. */
async function stripFingerprints(devStore: StudioDevStore, runId: string): Promise<void> {
  const unfingerprinted = <T extends { readonly graphFingerprint?: unknown }>(checkpoints: readonly T[]) =>
    checkpoints.map((checkpoint) => { const { graphFingerprint: _dropped, ...rest } = checkpoint; return rest; });
  await devStore.runs.saveIf?.(runId, (record) => record === undefined ? undefined : {
    workflow: record.workflow, input: record.input, run: { ...record.run, checkpoints: unfingerprinted(record.run.checkpoints) },
    streamEvents: record.streamEvents, ...(record.metadata === undefined ? {} : { metadata: record.metadata }), createdAt: record.createdAt
  });
  const entry = devStore.index.get(runId);
  if (entry !== undefined) {
    devStore.index.start({
      id: entry.id, workflowId: entry.workflowId, traceId: entry.traceId, executionId: entry.executionId ?? entry.id, createdAt: entry.createdAt,
      startedAt: entry.startedAt, workflow: entry.workflow, input: entry.input, steps: entry.steps, checkpoints: unfingerprinted(entry.checkpoints),
      status: entry.status, ...(entry.breakpoints === undefined ? {} : { breakpoints: entry.breakpoints })
    }, undefined);
  }
  const record = (await devStore.runs.get(runId))!;
  expect(record.run.checkpoints.length).toBeGreaterThan(0);
  expect(record.run.checkpoints.every((checkpoint) => !Object.hasOwn(checkpoint, "graphFingerprint"))).toBe(true);
  const indexed = devStore.index.get(runId);
  if (indexed !== undefined) expect(indexed.checkpoints.every((checkpoint) => !Object.hasOwn(checkpoint, "graphFingerprint"))).toBe(true);
}

async function refusal(promise: Promise<unknown>): Promise<StudioClientError | undefined> {
  try { await promise; } catch (error) { if (error instanceof StudioClientError) return error; throw error; }
  return undefined;
}
const statusOf = async (promise: Promise<unknown>): Promise<number> => (await refusal(promise))?.status ?? 200;
const legacyWarnings = (warn: ReturnType<typeof vi.spyOn>) =>
  warn.mock.calls.filter((call) => typeof call[0] === "string" && call[0].startsWith(LEGACY_WARNING)).length;
const afterDraft = (run: StudioRunView) => run.checkpoints.find((item) => item.phase === "after_superstep" && item.completedNodeIds.includes("draft"))!;

/** A run of the asking flow parked at its wait step, on its own thread. */
async function parkedAsking({ client }: Booted) {
  const thread = await client.createThread({ entryId: asking.workflow.id });
  const run = await client.runOnThread(thread.id, { input: "hello" });
  expect(run.status).toBe("waiting");
  return { thread, run };
}

describe("Studio paths that carry a run on from an unfingerprinted checkpoint", () => {
  it("Continue of an unfingerprinted checkpoint answers 409 and releases its claim, then continues with allowUnfingerprintedCheckpoint: true and warns once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const booted = await boot();
    const { devStore, client, raw } = booted;
    const paused = await raw("/studio/v1/runs", { entry: plain.workflow.id, input: "hello", breakpoints: { before: ["final"] } }).then((r) => r.json()) as StudioRunView;
    expect(paused.status).toBe("paused");
    await stripFingerprints(devStore, paused.id);
    const route = `/studio/v1/runs/${paused.id}/continue`;

    const refused = await raw(route, {});
    const refusedBody = await refused.text();
    expect(refused.status, refusedBody).toBe(409);
    expect(refusedBody).toContain("This workflow checkpoint has no graph fingerprint.");
    expect((await client.getRun(paused.id)).status).toBe("paused");
    expect(devStore.index.get(paused.id)?.status).toBe("paused");
    expect(devStore.index.get(paused.id)?.coreClaimId).toBeUndefined();
    expect(workflowRunClaimId(await devStore.runs.get(paused.id))).toBeUndefined();
    expect(legacyWarnings(warn)).toBe(0);

    const continued = await raw(route, { allowUnfingerprintedCheckpoint: true });
    const continuedBody = await continued.text();
    expect(continued.status, continuedBody).toBe(200);
    expect((JSON.parse(continuedBody) as { status: string }).status).toBe("succeeded");
    expect((await devStore.runs.get(paused.id))?.status).toBe("succeeded");
    expect(legacyWarnings(warn)).toBe(1);
  }, 20_000);

  it("a fork, replay and state write of an unfingerprinted checkpoint answer 409 and start no run, then go ahead with allowUnfingerprintedCheckpoint: true", async () => {
    const booted = await boot();
    const { devStore, client } = booted;
    const thread = await client.createThread({ entryId: plain.workflow.id });
    const parent = await client.runOnThread(thread.id, { input: { question: "where?" } });
    expect(parent.status).toBe("succeeded");
    const at = afterDraft(parent);
    await stripFingerprints(devStore, parent.id);
    const runs = () => client.listRuns().then((list) => list.runs.length);
    const before = await runs();

    const edit = [{ nodeId: "draft", op: "replace" as const, path: "/question", value: "edited" }];
    const fork = (extra: object = {}) => client.fork(parent.id, { checkpointId: at.id, patch: edit, ...extra } as never);
    const replay = (extra: object = {}) => client.fork(parent.id, { checkpointId: at.id, ...extra } as never);
    const write = (extra: object = {}) => client.send("POST", `/studio/v1/threads/${encodeURIComponent(thread.id)}/state`,
      { values: { question: "edited" }, asNode: "draft", checkpointId: at.id, ...extra });

    const refused = { fork: await statusOf(fork()), replay: await statusOf(replay()), write: await statusOf(write()) };
    expect(refused).toEqual({ fork: 409, replay: 409, write: 409 });
    expect(await runs()).toBe(before);
    expect((await client.getThread(thread.id)).runCount).toBe(1);

    const allowed = { allowUnfingerprintedCheckpoint: true };
    expect(await statusOf(fork(allowed))).toBe(200);
    expect(await statusOf(replay(allowed))).toBe(200);
    expect(await statusOf(write(allowed))).toBe(200);
    expect(await runs()).toBe(before + 3);
  }, 30_000);

  it("an interrupt decision and a thread run command on an unfingerprinted checkpoint answer 409 and keep the run waiting, then resume with allowUnfingerprintedCheckpoint: true", async () => {
    const booted = await boot();
    const { devStore, client, raw } = booted;

    const decided = await parkedAsking(booted);
    await stripFingerprints(devStore, decided.run.id);
    const [row] = (await listInterrupts(client, { runId: decided.run.id })).interrupts;
    expect(row).toBeDefined();
    const resolve = `/studio/v1/interrupts/${encodeURIComponent(row!.id)}/resolve`;
    const refusedDecision = await raw(resolve, { decision: "answer", answer: "yes" });
    const refusedDecisionBody = await refusedDecision.text();
    expect(refusedDecision.status, refusedDecisionBody).toBe(409);
    expect((await client.getRun(decided.run.id)).status).toBe("waiting");
    expect((await listInterrupts(client, { runId: decided.run.id })).interrupts.map((item) => item.status)).toEqual(["pending"]);
    const accepted = await raw(resolve, { decision: "answer", answer: "yes", allowUnfingerprintedCheckpoint: true });
    const acceptedBody = await accepted.text();
    expect(accepted.status, acceptedBody).toBe(200);
    expect((await client.getRun(decided.run.id)).status).toBe("succeeded");

    const commanded = await parkedAsking(booted);
    await stripFingerprints(devStore, commanded.run.id);
    const runRoute = `/studio/v1/threads/${encodeURIComponent(commanded.thread.id)}/runs`;
    const refusedCommand = await raw(runRoute, { command: { resume: "yes" } });
    const refusedCommandBody = await refusedCommand.text();
    expect(refusedCommand.status, refusedCommandBody).toBe(409);
    expect((await client.getRun(commanded.run.id)).status).toBe("waiting");
    const resumed = await raw(runRoute, { command: { resume: "yes" }, allowUnfingerprintedCheckpoint: true });
    const resumedBody = await resumed.text();
    expect(resumed.status, resumedBody).toBe(200);
    expect((await client.getRun(commanded.run.id)).status).toBe("succeeded");
  }, 30_000);
});
