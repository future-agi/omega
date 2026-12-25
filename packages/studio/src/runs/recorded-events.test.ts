// A run an earlier version stored failed and empty, because its result was too large to return, shows what its events hold, and
// can be forked (runs/recorded-events.ts). A real server in process on the SQLite store and, when
// OMEGA_TEST_POSTGRES_URL names a database, on the Postgres one.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createOmega,
  defineWorkflow,
  InMemoryTraceSink,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type AgentWorkflowCheckpoint,
  type JsonObject,
  type WorkflowRunRecord,
} from "@omega/core";
import { withStudioToken } from "@omega/studio-protocol";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { runResultTooLargeMessage } from "../worker/exec.js";
import { openPostgresPool } from "./postgres-connection.js";
import { dropPostgresStudioRunStoreSchema } from "./postgres-run-store.js";
import { progressOf, withRecordedEvents } from "./recorded-events.js";
import { openStudioRunStoreUrl } from "./run-store-url.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const TOKEN = "studio_unit_test_token_00000000000000000000";
const LOST = { error: runResultTooLargeMessage(270 * 1024 * 1024) };
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const step = (nodeId: string, superstep: number, output: string): JsonObject => ({
  nodeId,
  kind: "tool",
  status: "succeeded",
  superstep,
  output,
});
const checkpoint = (id: string, superstep: number, steps: readonly JsonObject[]): JsonObject => ({
  id,
  phase: "after_superstep",
  superstep,
  createdAt: "2026-12-25T00:00:00.000Z",
  completedNodeIds: [],
  scheduledNodeIds: [],
  matchedEdgeIds: [],
  nextNodeIds: ["next"],
  state: { steps: [...steps] },
});
const lost = (streamEvents: unknown, workflow: unknown = { id: "flow", nodes: [] }) =>
  ({
    id: "run",
    workflow,
    run: { status: "failed", output: LOST, steps: [], checkpoints: [], supersteps: 0 },
    streamEvents,
  }) as unknown as WorkflowRunRecord;
describe("what a run's events tell of its steps and checkpoints", () => {
  const a = step("a", 0, "1"),
    b = step("b", 1, "2"),
    c = step("c", 2, "3");

  it("is every step and checkpoint once, also when the run went on after its server died", () => {
    const events: JsonObject[] = [
      { kind: "workflow.started" },
      { kind: "workflow.step.finished", step: a },
      { kind: "workflow.checkpointed", checkpoint: checkpoint("c0", 0, [a]) },
      { kind: "workflow.step.finished", step: step("b", 1, "of the attempt that died") },
      { kind: "workflow.started" },
      { kind: "workflow.step.finished", step: b },
      { kind: "workflow.step.finished", path: ["child"], step: step("x", 0, "a child's") },
      { kind: "workflow.checkpointed", checkpoint: checkpoint("c1", 1, [a, b]) },
      { kind: "workflow.checkpointed", checkpoint: checkpoint("c1", 1, [a, b]) },
      { kind: "workflow.step.finished", step: c },
    ];
    const progress = progressOf(events);
    expect(progress.steps).toEqual([a, b, c]);
    expect(progress.checkpoints.map(({ id }) => id)).toEqual(["c0", "c1"]);
  });

  it("is also what a fork had before its first own step, and steps that ran side by side in the run's own order", () => {
    const events = [
      { kind: "workflow.started" },
      { kind: "workflow.step.finished", step: c },
      { kind: "workflow.step.finished", step: b },
      { kind: "workflow.checkpointed", checkpoint: checkpoint("c2", 2, [a, b, c]) },
    ];
    const read = withRecordedEvents(lost(events)).run;
    expect(read.steps).toEqual([a, b, c]);
    expect((read.output as { error: string }).error).toMatch(
      /keeps its 3 steps and 1 checkpoint; .* The checkpoints before its fork are in the run it was forked from\.$/,
    );
    expect(
      progressOf([
        { kind: "workflow.step.finished", step: a },
        { kind: "workflow.checkpointed", checkpoint: checkpoint("c0", 0, [a]) },
      ]).forked,
    ).toBe(false);
  });

  it("leaves a run of another framework, and events that are no run's, as they were stored", () => {
    const told = { kind: "workflow.checkpointed", checkpoint: checkpoint("c0", 0, [a]) },
      { nextNodeIds: _next, ...half } = checkpoint("c1", 1, [a]);
    for (const record of [
      lost([told], { id: "graph", nodes: [], metadata: { studioAdapter: "bridge" } }),
      lost([null, told]),
      lost([told, { kind: "workflow.checkpointed", checkpoint: half }]),
      lost([told], null),
    ])
      expect(withRecordedEvents(record)).toBe(record);
  });

  it("changes no other run", () => {
    const run = {
      status: "failed",
      output: { error: "the tool failed" },
      steps: [],
      checkpoints: [] as AgentWorkflowCheckpoint[],
      supersteps: 0,
    };
    const events = [{ kind: "workflow.step.finished", step: a }];
    const record = {
      id: "run",
      workflow: { id: "flow", nodes: [] },
      run,
      streamEvents: events,
    } as unknown as WorkflowRunRecord;
    expect(withRecordedEvents(record)).toBe(record);
    const empty = {
      ...record,
      run: { ...run, output: LOST },
      streamEvents: [],
    } as unknown as WorkflowRunRecord;
    expect(withRecordedEvents(empty)).toBe(empty);
  });
});

function project() {
  const page = tool({
    name: "page",
    description: "Reads a page.",
    inputSchema: { type: "object", additionalProperties: true } as const,
    execute: async () => ({ rows: "r".repeat(20) }),
  });
  const definition = defineWorkflow({
    id: "crawl",
    name: "Crawl",
    steps: [
      inputStep("in"),
      toolStep("one", page, { input: {} }),
      toolStep("two", page, { input: {} }),
      outputStep("out"),
    ],
  });
  const { workflow } = definition,
    app = createOmega({ tools: [page], trace: new InMemoryTraceSink() });
  return {
    name: "lost",
    root: process.cwd(),
    source: "manifest" as const,
    secretValues: [],
    entries: [
      {
        id: "crawl",
        kind: "workflow" as const,
        label: "Crawl",
        source: { module: "./entries/crawl.ts", export: "workflow" },
        body: {
          workflow,
          agents: [],
          tools: [],
          fixture: { workflow, app: app as never, definition: definition as never },
        },
      },
    ],
  };
}

describe.each(
  (["SQLite", "Postgres"] as const).filter(
    (kind) => kind === "SQLite" || (url !== undefined && url !== ""),
  ),
)("a run stored without what it had done, %s", (kind) => {
  it("shows its steps and checkpoints again, names the fork, and the fork ends well", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-lost-run-")),
      schema = `omega_lost_run_${process.pid}`,
      location = path.join(dir, "studio.sqlite");
    cleanups.push(
      () => rmSync(dir, { recursive: true, force: true }),
      async () => {
        if (kind === "Postgres") await dropPostgresStudioRunStoreSchema(url!, schema);
      },
    );
    const external =
      kind === "Postgres" ? await openStudioRunStoreUrl(url!, { schema }) : undefined;
    const devStore = await StudioDevStore.open(
      external === undefined
        ? { location }
        : { location, runs: external.runs, runStore: external.store },
    );
    const handle = await startStudioServer({
      token: TOKEN,
      devStore,
      project: project(),
      ...(external?.masks === undefined ? {} : { sharedMasks: external.masks }),
    });
    cleanups.push(async () => {
      await handle.close();
      devStore.close();
      await external?.close();
    });
    const call = async (method: string, route: string, body?: unknown) => {
      const answer = await globalThis.fetch(
        handle.url + route,
        withStudioToken(TOKEN, {
          method,
          headers: { "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
      return { status: answer.status, body: (await answer.json()) as any };
    };
    const threadId = (await call("POST", "/studio/v1/threads", { entryId: "crawl" })).body
      .id as string;
    const started = await call("POST", `/studio/v1/threads/${threadId}/runs`, { input: "go" }),
      id = (started.body.run?.id ?? started.body.id) as string;
    const whole = (await call("GET", `/studio/v1/runs/${id}`)).body;
    expect([whole.status, whole.steps.length, whole.checkpoints.length]).toEqual([
      "succeeded",
      4,
      5,
    ]);

    // As 1.13.0 stored a run too large to return: failed, with an empty record and an empty row over what it had.
    const empty = async (runId: string): Promise<void> => {
      const record = (await devStore.runs.get(runId))!;
      await devStore.runs.save({
        workflow: record.workflow,
        input: record.input,
        streamEvents: record.streamEvents,
        createdAt: record.createdAt,
        run: {
          ...record.run,
          status: "failed",
          output: LOST,
          steps: [],
          checkpoints: [],
          supersteps: 0,
        },
      });
      const emptied =
        "UPDATE studio_runs SET status = 'failed', steps_json = '[]', checkpoints_json = '[]', last_checkpoint_id = NULL WHERE id = ";
      if (kind === "Postgres") {
        const pool = await openPostgresPool(url!, schema, 1);
        try {
          await pool.query(`${emptied}$1`, [runId]);
        } finally {
          await pool.end();
        }
      } else devStore.sqlite.prepare(`${emptied}?`).run(runId);
    };
    await empty(id);

    const shown = await call("GET", `/studio/v1/runs/${id}`);
    expect(shown.status).toBe(200);
    expect(shown.body.status).toBe("failed");
    expect(shown.body.steps.map((item: { nodeId: string }) => item.nodeId)).toEqual([
      "in",
      "one",
      "two",
      "out",
    ]);
    expect(shown.body.checkpoints.map((item: { id: string }) => item.id)).toEqual(
      whole.checkpoints.map((item: { id: string }) => item.id),
    );
    expect(shown.body.output.error).toMatch(
      /^run result too large to return \(270\.0 MB; the limit is 256 MB\)\. The run had reached its end and keeps its 4 steps and 5 checkpoints; the last step is "out"\./,
    );
    expect(
      (await call("GET", `/studio/v1/runs/${id}/checkpoints?limit=10`)).body.items,
    ).toHaveLength(5);
    const fork = await call("POST", `/studio/v1/runs/${id}/fork`, {
      checkpointId: whole.checkpoints[1].id,
    });
    expect([fork.status, fork.body.run.status, fork.body.run.steps.length]).toEqual([
      201,
      "succeeded",
      4,
    ]);
    expect((await devStore.runs.get(id))!.run.steps).toEqual([]);

    // The fork was too large as well: its events begin at the fork, its steps do not.
    await empty(fork.body.run.id);
    const again = (await call("GET", `/studio/v1/runs/${fork.body.run.id}`)).body;
    expect(again.steps).toEqual(fork.body.run.steps);
    expect(again.output.error).toMatch(
      /keeps its 4 steps and .* The checkpoints before its fork are in the run it was forked from\.$/,
    );
  }, 60_000);
});
