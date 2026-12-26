// The short form of every record of a store: the same as of a record read whole, taken out by the database, read once for each
// time the record is written, and never so long that nobody else is answered. On SQLite and, when OMEGA_TEST_POSTGRES_URL names
// a database, on Postgres.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  SqliteWorkflowRunStore,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type WorkflowRunCreate,
  type WorkflowRunStore,
} from "@omega/core";
import { BRIDGE_ENTRY_KIND } from "@omega/studio-adapter-bridge";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioDevStore } from "../store/dev-store.js";
import { dropPostgresStudioRunStoreSchema } from "./postgres-run-store.js";
import { deriveRunRecord, type StudioRun, type StudioRunStatus } from "@omega/studio-protocol";
import { StudioRunRegistry } from "../active-runs.js";
import { openStudioRunStoreUrl } from "./run-store-url.js";
import { listStudioRuns, readListedRun, readStudioRun } from "./run-view.js";
import {
  recordsAreIn,
  shortOf,
  shortRecords,
  sqliteRecordRows,
  type RecordRows,
} from "./short-records.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const at = (second: number) => new Date(Date.UTC(2026, 11, 26, 0, 0, second)).toISOString();
const graph: AgentWorkflow = { id: "echo", name: "Echo", nodes: [], edges: [] };
const bridge: AgentWorkflow = {
  ...graph,
  id: "py",
  metadata: { studioAdapter: BRIDGE_ENTRY_KIND, bridgeFramework: "langgraph" },
};
const checkpoint = (id: string, text: string): AgentWorkflowCheckpoint => ({
  id,
  phase: "after_superstep",
  superstep: 0,
  createdAt: at(0),
  completedNodeIds: [],
  scheduledNodeIds: [],
  matchedEdgeIds: [],
  nextNodeIds: [],
  state: { text, nodes: {}, steps: [] },
});
function run(
  id: string,
  second: number,
  over: Partial<WorkflowRunCreate["run"]> = {},
  workflow = graph,
): WorkflowRunCreate {
  return {
    workflow,
    input: { input: "x".repeat(3000) },
    createdAt: at(second),
    streamEvents: [{ kind: "workflow.started", text: "y".repeat(3000) }],
    run: {
      id,
      workflowId: workflow.id,
      traceId: `trace-${id}`,
      status: "succeeded",
      startedAt: at(second),
      endedAt: at(second + 1),
      supersteps: 2,
      output: "z".repeat(3000),
      steps: [],
      checkpoints: [checkpoint(`${id}-0`, "a"), checkpoint(`${id}-1`, "b".repeat(3000))],
      ...over,
    },
  };
}
const paused = (id: string) => ({
  waiting: {
    kind: "breakpoint",
    checkpointId: id,
    before: ["next"],
    after: [],
    nextNodeIds: ["next"],
  },
});
const KINDS: readonly WorkflowRunCreate[] = [
  run("ended", 1),
  run("failed", 2, { status: "failed", output: { error: "no" } }),
  run("empty", 3, { checkpoints: [] }),
  run("asks", 4, {
    status: "waiting",
    output: { waiting: { kind: "tool_approval", text: "May I?" } },
  }),
  run("says-waiting", 5, { status: "waiting", output: "waiting" }),
  run("paused", 6, { status: "waiting", output: paused("paused-1") }),
  run("paused-elsewhere", 7, { status: "waiting", output: paused("paused-elsewhere-0") }),
  run("bridge", 8, { status: "waiting", output: { waiting: { kind: "interrupt" } } }, bridge),
  run("quotes", 9, {}, { ...graph, name: `It's "Echo" \\ é 漢 \n` }),
];
const step = (kind: string, input: unknown, over: object = {}) => ({
  nodeId: kind,
  kind,
  status: "succeeded",
  input,
  output: "o".repeat(3000),
  ...over,
});
const stopReason = {
  kind: "step_limit",
  message: "Too many.",
  stepLimit: 3,
  loops: [
    {
      edgeId: "e",
      source: "a",
      target: "b",
      maxPasses: 3,
      pass: 3,
      status: "stopped",
      message: "Stopped.",
    },
  ],
};
/** What a list's row is made of besides, and whether it is told without the whole record. */
const ROWS: readonly { readonly run: WorkflowRunCreate; readonly short: boolean }[] = [
  {
    run: steps("asked", 11, [
      step("input", { message: 'What is "new"?\nAnd old?' }),
      step("agent", "x"),
    ]),
    short: true,
  },
  {
    run: steps("words", 12, [step("input", "Good day"), step("agent", "x")], { status: "failed" }),
    short: true,
  },
  { run: steps("one-step", 13, [step("agent", "Only me")]), short: true },
  {
    run: steps("agent-first", 14, [step("agent", "Not me"), step("input", "But me")]),
    short: false,
  },
  { run: steps("long-input", 15, [step("input", `First\n${"l".repeat(20_000)}`)]), short: false },
  { run: steps("limit", 16, [step("input", null)], { status: "failed", stopReason }), short: true },
  {
    run: {
      ...steps("channel", 17, []),
      metadata: { channelInboxAdmission: { id: "c" }, refusal: "mine" },
    },
    short: true,
  },
  {
    run: {
      ...steps("mine", 18, [], { status: "failed" }),
      metadata: { refusal: { kind: "policy" } },
    },
    short: true,
  },
  {
    run: steps("refused", 19, [step("approval", {}, { status: "failed" })], {
      status: "failed",
      refusal: { kind: "policy" },
    }),
    short: false,
  },
];
function steps(
  id: string,
  second: number,
  list: readonly object[],
  over: object = {},
): WorkflowRunCreate {
  return run(id, second, { steps: list, ...over } as never);
}

async function open(where: "SQLite" | "Postgres") {
  const folder = await mkdtemp(path.join(tmpdir(), "omega-short-records-"));
  cleanups.push(() => rm(folder, { recursive: true, force: true }));
  const location = path.join(folder, "studio.sqlite");
  const schema = `omega_short_records_${process.pid}`;
  if (where === "Postgres") {
    await dropPostgresStudioRunStoreSchema(url!, schema);
    cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema));
  }
  const external = where === "Postgres" ? await openStudioRunStoreUrl(url!, { schema }) : undefined;
  if (external !== undefined) cleanups.push(() => external.close());
  const store = await StudioDevStore.open({
    location,
    ...(external === undefined ? {} : { runs: external.runs, runStore: external.store }),
  });
  cleanups.push(() => store.close());
  /** The same records in a store that nothing is known of: it is read whole. */
  const plain: WorkflowRunStore = {
    save: (record) => store.runs.save(record),
    get: (id) => store.runs.get(id),
    list: () => store.runs.list(),
  };
  return { store, location, plain };
}

describe.each(url === undefined ? (["SQLite"] as const) : (["SQLite", "Postgres"] as const))(
  "on %s",
  (where) => {
    it("is what the whole record says, for every kind of run, and no whole record is read for it", async () => {
      const { store } = await open(where);
      for (const kind of KINDS) await store.runs.save(kind);
      const whole = (await store.runs.list()).map(shortOf);
      const list = vi.spyOn(store.runs, "list"),
        get = vi.spyOn(store.runs, "get");
      const first = await shortRecords(store.runs);
      expect(first).toEqual(whole);
      expect(first.map((record) => [record.id, record.status])).toEqual([
        ["ended", "succeeded"],
        ["failed", "failed"],
        ["empty", "succeeded"],
        ["asks", "waiting"],
        ["says-waiting", "waiting"],
        ["paused", "paused"],
        ["paused-elsewhere", "waiting"],
        ["bridge", "waiting"],
        ["quotes", "succeeded"],
      ]);
      expect(first.find((record) => record.id === "bridge")?.newest?.state).toMatchObject({
        text: "b".repeat(3000),
      });
      expect(list).not.toHaveBeenCalled();
      expect(
        get.mock.calls.map(([id]) => id),
        "only a bridge run's newest checkpoint needs its record",
      ).toEqual(["bridge"]);
      expect(first[0]!.workflow, "runs of one graph share it").toBe(first[1]!.workflow);
      const again = await shortRecords(store.runs);
      expect(again).toEqual(whole);
      expect(again[0], "kept").toBe(first[0]);
      expect(get).toHaveBeenCalledTimes(1);
    });

    it("follows each write and each deletion", async () => {
      const { store } = await open(where);
      await store.runs.save(run("one", 1));
      await store.runs.save(run("two", 2, { status: "waiting", output: paused("two-1") }));
      expect((await shortRecords(store.runs)).map((record) => record.status)).toEqual([
        "succeeded",
        "paused",
      ]);
      await store.runs.save(
        run("two", 2, {
          status: "failed",
          checkpoints: [
            checkpoint("two-0", "a"),
            checkpoint("two-1", "b"),
            checkpoint("two-2", "c"),
          ],
        }),
      );
      expect((await shortRecords(store.runs))[1]).toMatchObject({
        status: "failed",
        lastCheckpointId: "two-2",
      });
      if (where === "SQLite")
        store.sqlite.prepare("DELETE FROM omega_workflow_runs WHERE id = 'one'").run();
      else await store.runs.saveIf?.("one", () => run("one", 1, { status: "failed" }));
      expect((await shortRecords(store.runs)).map((record) => [record.id, record.status])).toEqual(
        where === "SQLite"
          ? [["two", "failed"]]
          : [
              ["one", "failed"],
              ["two", "failed"],
            ],
      );
    });

    it("reads a record whose checkpoints are rows of their own as core puts it together", async () => {
      const { store } = await open(where);
      const { appendCheckpoint } = store.runs;
      if (appendCheckpoint === undefined) return;
      const base = {
        runId: "apart",
        workflowId: "echo",
        traceId: "t",
        status: "waiting",
        startedAt: at(1),
        endedAt: at(2),
        supersteps: 1,
        workflow: graph,
        input: { input: "go" },
      } as const;
      await appendCheckpoint.call(store.runs, {
        ...base,
        checkpoint: checkpoint("apart-0", "a"),
        isFirst: true,
      } as never);
      await appendCheckpoint.call(store.runs, {
        ...base,
        checkpoint: checkpoint("apart-1", "b"),
      } as never);
      expect(await shortRecords(store.runs)).toEqual((await store.runs.list()).map(shortOf));
      expect((await shortRecords(store.runs))[0]?.lastCheckpointId).toBe("apart-1");
    });

    it("gives the lists of runs the same answers as whole records do, whichever of record and index leads", async () => {
      const { store, plain } = await open(where);
      const { index } = store.runStore;
      const start = (id: string, second: number, status: StudioRunStatus, last: string) =>
        index.start(
          {
            id,
            workflowId: "echo",
            traceId: `index-${id}`,
            executionId: id,
            createdAt: at(second),
            startedAt: at(second),
            workflow: graph,
            input: { input: "go" },
            steps: [],
            checkpoints: [checkpoint(last, "i")],
            status,
          },
          undefined,
        );
      for (const kind of KINDS) await store.runs.save(kind);
      await start("ended", 1, "interrupted", "ended-0"); // The record went on from the index's checkpoint: it leads.
      await start("failed", 2, "interrupted", "not-in-the-record"); // The index knows a later one: it leads.
      await start("empty", 3, "cancelled", "empty-0");
      await start("asks", 4, "interrupted", "asks-1");
      await start("index-only", 20, "succeeded", "index-only-0");
      const lists = async (runs: WorkflowRunStore) => {
        const seen: unknown[] = [];
        const summaries = await listStudioRuns(
          { runs, index },
          (summary, workflow, newest, traceId) =>
            seen.push([summary.id, workflow.id, workflow.id === "py" ? newest?.id : null, traceId]),
        );
        return { summaries, seen };
      };
      const short = await lists(store.runs);
      expect(short).toEqual(await lists(plain));
      expect(
        Object.fromEntries(short.summaries.map((item) => [item.id, item.status])),
      ).toMatchObject({
        ended: "succeeded",
        failed: "interrupted",
        empty: "cancelled",
        asks: "interrupted",
        paused: "paused",
        "index-only": "succeeded",
      });
    });

    it("tells the row of a list what the whole record says, whichever of record and index leads", async () => {
      const { store } = await open(where);
      const { index, events } = store.runStore,
        ctx = { runs: store.runs, index, events, registry: new StudioRunRegistry() };
      const whole = async (id: string) => {
        let view: StudioRun | undefined;
        await readStudioRun(
          ctx,
          id,
          {
            active: () => {},
            stored: (run) => {
              view = run;
            },
            usesEvents: false,
          },
          "row",
        );
        return deriveRunRecord(view!, []);
      };
      const all = [...KINDS.map((kind) => ({ run: kind, short: true })), ...ROWS];
      const compare = async () => {
        for (const {
          run: {
            run: { id },
          },
          short,
        } of all) {
          const get = vi.spyOn(store.runs, "get");
          const listed = await readListedRun(ctx, id);
          const reads = get.mock.calls.length;
          get.mockRestore();
          expect(listed === undefined, id).toBe(!short);
          if (listed === undefined) continue;
          expect(id === "bridge" || reads === 0, id).toBe(true);
          expect(deriveRunRecord(listed, []), id).toEqual(await whole(id));
        }
      };
      for (const kind of all) await store.runs.save(kind.run);
      await compare();
      for (const [
        n,
        {
          run: {
            run: { id },
          },
        },
      ] of all.entries()) {
        await index.start(
          {
            id,
            workflowId: "echo",
            traceId: `index-${id}`,
            executionId: id,
            createdAt: at(n),
            startedAt: at(n),
            workflow: graph,
            input: { input: "go" },
            steps: [step("input", `of the index, ${id}`)] as never,
            checkpoints: [checkpoint(`${id}-1`, "i")],
            status: "cancelled",
          },
          undefined,
        );
      }
      await compare();
      expect((await readListedRun(ctx, "asked"))?.status).toBe("cancelled");
      expect(await readListedRun(ctx, "nobody")).toBeUndefined();
      expect(
        await readListedRun(
          { ...ctx, runs: { ...store.runs, get: (id) => store.runs.get(id) } as WorkflowRunStore },
          "asked",
        ),
        "a store nothing is known of",
      ).toBeUndefined();
    });
  },
);

/** SQLite's rows, with what was asked of them. */
async function counted() {
  const { store, location } = await open("SQLite");
  const asked: string[] = [];
  const rows = sqliteRecordRows(store.sqlite);
  const counting: RecordRows = {
    ...rows,
    short: async (ids) => {
      asked.push(...ids);
      return rows.short(ids);
    },
  };
  recordsAreIn(store.runs, counting);
  return { store, location, asked };
}

it("reads each record once, also when another process writes it and when two lists begin together", async () => {
  const { store, location, asked } = await counted();
  for (let n = 0; n < 5; n += 1) await store.runs.save(run(`run-${n}`, n));
  await Promise.all([shortRecords(store.runs), shortRecords(store.runs)]);
  expect([...new Set(asked)]).toHaveLength(5);
  asked.length = 0;
  await shortRecords(store.runs);
  expect(asked).toEqual([]);
  const other = await SqliteWorkflowRunStore.open(location);
  cleanups.push(() => other.close());
  await other.save(run("run-3", 3, { status: "failed" }));
  expect((await shortRecords(store.runs))[3]?.status).toBe("failed");
  expect(asked).toEqual(["run-3"]);
});

it("keeps only so much, and says the same without room", async () => {
  const { store, asked } = await counted();
  for (let n = 0; n < 4; n += 1) await store.runs.save(run(`run-${n}`, n));
  const all = await shortRecords(store.runs, 0);
  asked.length = 0;
  expect(await shortRecords(store.runs, 0)).toEqual(all);
  expect(asked).toHaveLength(4);
  const { workflow: _shared, ...own } = all[0]!;
  const room = JSON.stringify(own).length * 2.5;
  await shortRecords(store.runs, room);
  asked.length = 0;
  expect(await shortRecords(store.runs, room)).toEqual(all);
  expect(asked).toEqual(["run-2", "run-3"]);
});

it("lets others be answered while it reads a store through", async () => {
  const { store } = await open("SQLite");
  const rows = sqliteRecordRows(store.sqlite);
  for (let n = 0; n < 30; n += 1) await store.runs.save(run(`run-${n}`, n));
  recordsAreIn(store.runs, {
    ...rows,
    short: async (ids) => {
      const until = performance.now() + 4; // A record of some megabytes keeps the database, and with it this process, as long.
      while (performance.now() < until);
      return rows.short(ids);
    },
  });
  let turns = 0,
    reading = true;
  const others = (async () => {
    while (reading) {
      await new Promise((resume) => setTimeout(resume, 0));
      turns += 1;
    }
  })();
  expect(await shortRecords(store.runs)).toHaveLength(30);
  reading = false;
  await others;
  expect(turns).toBeGreaterThan(5);
});
