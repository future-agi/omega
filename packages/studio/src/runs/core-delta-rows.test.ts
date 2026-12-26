// Core rows written with `workflowCheckpointEncoding: "delta"` (another process sharing the dev store's file, opened
// with that option) through the two places Studio reads core's payload_json straight from the table: recovery copying
// core's settled record into the run index (endGone -> coreSettledPast) and thread prune keep_latest trimming core's
// record to its newest checkpoint (trimmedCoreRecord). Both decode first, so they keep full checkpoints; a full row
// (what every Studio writes) is copied and trimmed byte for byte as before.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  agent,
  agentStep,
  createOmega,
  decisionStep,
  defineWorkflow,
  InMemoryTraceSink,
  inputStep,
  openSqliteWorkflowRunStore,
  outputStep,
  workflowEdge,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowStepResult,
  type SqliteWorkflowRunStore,
  type WorkflowRunRecord,
  type WorkflowRunStore,
} from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient } from "@omega/studio-protocol";
import type { StudioProject, StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { coreRecordWithFullCheckpoints } from "./core-record-checkpoints.js";
import type { StudioRunOwner, StudioRunStart } from "./run-index.js";

const DELTA_KEY = "__omegaCheckpointDelta";
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function tempFile(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-core-delta-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "studio.sqlite");
}
async function deltaStoreOn(file: string): Promise<SqliteWorkflowRunStore> {
  const store = await openSqliteWorkflowRunStore(file, { workflowCheckpointEncoding: "delta" });
  cleanups.push(() => store.close());
  return store;
}
function corePayload(devStore: StudioDevStore, id: string): string {
  const row = devStore.sqlite
    .prepare("SELECT payload_json FROM omega_workflow_runs WHERE id = ?")
    .get(id);
  return String(row?.payload_json);
}
function indexCheckpointsJson(devStore: StudioDevStore, id: string): string {
  return String(
    devStore.sqlite.prepare("SELECT checkpoints_json FROM studio_runs WHERE id = ?").get(id)
      ?.checkpoints_json,
  );
}
const deltas = (payload: string) =>
  (JSON.parse(payload) as WorkflowRunRecord).run.checkpoints.filter((checkpoint) =>
    Object.hasOwn(checkpoint.state, DELTA_KEY),
  ).length;

const workflow: AgentWorkflow = {
  id: "flow",
  name: "Flow",
  nodes: [{ id: "input", kind: "input" }],
  edges: [],
};
const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
// Checkpoints whose state grows the way a run's does (every node output and step so far), so the delta encoding applies.
const growing = (count: number): AgentWorkflowCheckpoint[] =>
  Array.from({ length: count }, (_, k) => ({
    id: `c${k + 1}`,
    phase: "after_superstep",
    superstep: k,
    createdAt: "2026-10-13T00:00:01.000Z",
    completedNodeIds: [`node-${k}`],
    scheduledNodeIds: [],
    matchedEdgeIds: [],
    nextNodeIds: k + 1 < count ? [`node-${k + 1}`] : [],
    state: {
      input: "hi",
      nodes: Object.fromEntries(
        Array.from({ length: k + 1 }, (_, i) => [`node-${i}`, { output: `out-${i}`.repeat(50) }]),
      ),
      steps: Array.from({ length: k + 1 }, (_, i) => ({
        nodeId: `node-${i}`,
        superstep: i,
        output: `out-${i}`.repeat(50),
      })),
    },
  }));
const step = (nodeId: string, superstep: number) =>
  ({ nodeId, superstep, status: "succeeded", output: null }) as unknown as AgentWorkflowStepResult;
const start = (id: string, checkpoints: AgentWorkflowCheckpoint[]): StudioRunStart => ({
  id,
  workflowId: "flow",
  traceId: TRACE,
  executionId: id,
  createdAt: "2026-10-13T00:00:00.000Z",
  startedAt: "2026-10-13T00:00:00.100Z",
  workflow,
  input: { input: "hi" },
  steps: [],
  checkpoints,
});
/** An owner whose server is not alive in this process: a process that died after core saved the run. */
const owner = (attempt: string): StudioRunOwner => ({
  pid: process.pid,
  server: "server-that-stopped",
  attempt,
});
function saveSucceeded(
  runs: WorkflowRunStore,
  id: string,
  checkpoints: AgentWorkflowCheckpoint[],
): Promise<WorkflowRunRecord> {
  return runs.save({
    workflow,
    input: { input: "hi" },
    createdAt: "2026-10-13T00:00:00.000Z",
    run: {
      id,
      workflowId: "flow",
      traceId: TRACE,
      status: "succeeded",
      startedAt: "2026-10-13T00:00:00.100Z",
      endedAt: "2026-10-13T00:00:04.000Z",
      supersteps: checkpoints.length,
      output: { answer: "done" },
      steps: checkpoints.map((item) => step(`node-${item.superstep}`, item.superstep)),
      checkpoints,
    },
  });
}

describe("coreRecordWithFullCheckpoints", () => {
  it("decodes a delta row, and hands back a full row, a non-record and a malformed record as the same object", async () => {
    const file = tempFile();
    const delta = await deltaStoreOn(file);
    const checkpoints = growing(5);
    await saveSucceeded(delta, "d", checkpoints);
    const devStore = await StudioDevStore.open({ location: file });
    cleanups.push(() => devStore.close());
    const stored = JSON.parse(corePayload(devStore, "d")) as WorkflowRunRecord;
    expect(deltas(corePayload(devStore, "d"))).toBe(4);
    const decoded = coreRecordWithFullCheckpoints(stored);
    expect(decoded.run.checkpoints).toStrictEqual(checkpoints);
    expect({
      ...decoded,
      run: { ...decoded.run, checkpoints: stored.run.checkpoints },
    }).toStrictEqual(stored);
    const full = { ...stored, run: { ...stored.run, checkpoints } };
    expect(coreRecordWithFullCheckpoints(full)).toBe(full);
    const notARecord = { run: { checkpoints: stored.run.checkpoints } };
    expect(coreRecordWithFullCheckpoints(notARecord)).toBe(notARecord);
    const malformed = {
      ...stored,
      run: { ...stored.run, checkpoints: [null, ...stored.run.checkpoints] },
    };
    expect(coreRecordWithFullCheckpoints(malformed)).toBe(malformed);
  });
});

describe("recovery copies core's settled record into the run index with full checkpoints", () => {
  it("a delta row: the index row's checkpoints are the decoded checkpoints", async () => {
    const file = tempFile();
    const devStore = await StudioDevStore.open({ location: file });
    cleanups.push(() => devStore.close());
    const delta = await deltaStoreOn(file);
    const checkpoints = growing(6);
    devStore.index.start(start("d", checkpoints.slice(0, 2)), owner("d1"));
    await saveSucceeded(delta, "d", checkpoints);
    expect(deltas(corePayload(devStore, "d"))).toBe(5);
    expect(devStore.index.endGone("d", "d1", "2026-10-13T00:00:05.000Z")).toBe("succeeded");
    expect(devStore.index.get("d")?.checkpoints).toStrictEqual(checkpoints);
    expect(indexCheckpointsJson(devStore, "d")).not.toContain(DELTA_KEY);
    expect(devStore.index.get("d")?.lastCheckpointId).toBe("c6");
  });

  it("a full row: the index row holds the stored checkpoints byte for byte", async () => {
    const file = tempFile();
    const devStore = await StudioDevStore.open({ location: file });
    cleanups.push(() => devStore.close());
    const checkpoints = growing(4);
    devStore.index.start(start("f", checkpoints.slice(0, 1)), owner("f1"));
    await saveSucceeded(devStore.runs, "f", checkpoints);
    expect(devStore.index.endGone("f", "f1", "2026-10-13T00:00:05.000Z")).toBe("succeeded");
    const stored = JSON.parse(corePayload(devStore, "f")) as WorkflowRunRecord;
    expect(indexCheckpointsJson(devStore, "f")).toBe(JSON.stringify(stored.run.checkpoints));
  });
});

// The router fixture of thread-prune-keep-latest.test.ts, on a scripted (deterministic) function model.
const FAST = JSON.stringify({ route: "fast" });
function routerEntry(): StudioProjectEntry {
  const model = functionModel({ id: "core-delta-router-scripted", respond: async () => FAST });
  const route = agent({
    id: "route-agent",
    name: "Route",
    model: model.id,
    instructions: "Route.",
    memory: false,
  });
  const definition = defineWorkflow({
    id: "router",
    name: "Router",
    steps: [
      inputStep("input"),
      agentStep("route", route),
      decisionStep("fast", { label: "Fast lane" }),
      outputStep("final"),
    ],
    edges: [
      workflowEdge("input", "route"),
      workflowEdge("route", "fast"),
      workflowEdge("fast", "final"),
    ],
  });
  const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
  const routerWorkflow: AgentWorkflow = definition.workflow;
  return {
    id: "router",
    kind: "workflow",
    label: "router",
    source: { module: "./entries/router.ts", export: "workflow" },
    body: {
      workflow: routerWorkflow,
      agents: [],
      tools: [],
      fixture: { workflow: routerWorkflow, app: app as never, definition: definition as never },
    },
  };
}

describe("thread prune keep_latest trims core's record to its newest checkpoint, decoded", () => {
  for (const encoding of ["delta", "full"] as const) {
    it(`a ${encoding} row keeps the newest checkpoint whole`, async () => {
      const file = tempFile();
      const devStore = await StudioDevStore.open({ location: file });
      const project: StudioProject = {
        name: "core-delta-prune",
        root: path.dirname(file),
        source: "manifest",
        secretValues: [],
        entries: [routerEntry()],
      };
      const server = await startStudioServer({ project, devStore });
      cleanups.push(async () => {
        await server.close();
        devStore.close();
      });
      const client = new StudioClient({ baseUrl: server.url, token: server.token });
      const thread = await client.createThread({ entryId: "router" });
      await client.runOnThread(thread.id, { input: { question: "one" } });
      const second = await client.runOnThread(thread.id, { input: { question: "two" } });
      expect(second.checkpoints.length).toBeGreaterThan(2);
      if (encoding === "delta") {
        // Another process sharing the file, opened with the option, saves the run again: its row becomes delta-encoded.
        const delta = await deltaStoreOn(file);
        await delta.saveIf(second.id, (current) =>
          current === undefined
            ? undefined
            : {
                workflow: current.workflow,
                input: current.input,
                run: current.run,
                createdAt: current.createdAt,
                streamEvents: current.streamEvents,
                ...(current.metadata === undefined ? {} : { metadata: current.metadata }),
              },
        );
        expect(deltas(corePayload(devStore, second.id))).toBe(second.checkpoints.length - 1);
      }
      const before = await devStore.runs.get(second.id);
      const newest = before!.run.checkpoints.at(-1)!;
      const storedBefore = JSON.parse(corePayload(devStore, second.id)) as WorkflowRunRecord;
      const result = await client.send<{
        pruned: Array<{ keptCheckpoints: number; checkpointId: string }>;
      }>("POST", "/studio/v1/threads/prune", { threadIds: [thread.id], strategy: "keep_latest" });
      expect(result.pruned[0]).toMatchObject({ keptCheckpoints: 1, checkpointId: newest.id });
      const after = await devStore.runs.get(second.id);
      expect(after?.run.checkpoints).toStrictEqual([newest]);
      const stored = corePayload(devStore, second.id);
      expect(stored).not.toContain(DELTA_KEY);
      if (encoding === "full") {
        expect(stored).toBe(
          JSON.stringify({
            ...storedBefore,
            run: { ...storedBefore.run, checkpoints: storedBefore.run.checkpoints.slice(-1) },
          }),
        );
      }
    }, 30_000);
  }
});
