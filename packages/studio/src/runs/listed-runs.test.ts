// What a list of runs and one thread read of a store: a list no run's input, steps or checkpoints, a thread its own runs only.
// The same answers as a read of everything, on SQLite and, when OMEGA_TEST_POSTGRES_URL names a database, on Postgres.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  AgentWorkflow,
  AgentWorkflowCheckpoint,
  JsonValue,
  WorkflowRunCreate,
} from "@omega/core";
import { BRIDGE_ENTRY_KIND } from "@omega/studio-adapter-bridge";
import { studioAuthorization } from "@omega/studio-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isOmegaAgentWorkflow, omegaAgentSessionRuns } from "../chat/omega-agent-admission.js";
import { tombstoneOmegaAgentThreadOnSeam } from "../chat/omega-agent-sessions.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { dropPostgresStudioRunStoreSchema } from "./postgres-run-store.js";
import type { StudioRunStart } from "./run-index.js";
import { listedRuns, readRuns, sessionRuns } from "./run-row.js";
import { openStudioRunStoreUrl } from "./run-store-url.js";
import { listNamedStudioRuns, listStudioRuns, type StudioRunSummaryObserver } from "./run-view.js";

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
const chat: AgentWorkflow = { ...graph, id: "chat", metadata: { studioAdapter: "omega-agent" } };
/** A NUL and half of an emoji: Postgres refuses a JSON text with one of them, whole. */
const ODD = "a NUL \u0000 and half \ud83d";
const checkpoint = (id: string, state: Record<string, string> = {}): AgentWorkflowCheckpoint => ({
  id,
  phase: "waiting",
  superstep: 0,
  createdAt: at(0),
  completedNodeIds: [],
  scheduledNodeIds: [],
  matchedEdgeIds: [],
  nextNodeIds: [],
  state,
});
const started = (
  id: string,
  second: number,
  more: Partial<StudioRunStart> = {},
): StudioRunStart => ({
  id,
  workflowId: "echo",
  traceId: `trace-${id}`,
  executionId: id,
  createdAt: at(second),
  startedAt: at(second),
  workflow: graph,
  input: { input: "x".repeat(5000) },
  steps: [],
  checkpoints: [checkpoint(`${id}-0`), checkpoint(`${id}-1`, { text: "y".repeat(5000) })],
  status: "succeeded",
  ...more,
});
const recorded = (
  id: string,
  second: number,
  status: "succeeded" | "failed",
): WorkflowRunCreate => ({
  workflow: graph,
  input: { input: "go" },
  streamEvents: [],
  createdAt: at(second),
  run: {
    id,
    workflowId: "echo",
    traceId: `trace-${id}`,
    status,
    startedAt: at(second),
    endedAt: at(second + 1),
    supersteps: 1,
    output: "done",
    steps: [],
    checkpoints: [checkpoint(`${id}-r`)],
  },
});

async function open(where: "SQLite" | "Postgres"): Promise<StudioDevStore> {
  const folder = await mkdtemp(path.join(tmpdir(), "omega-listed-runs-"));
  cleanups.push(() => rm(folder, { recursive: true, force: true }));
  if (where === "SQLite") {
    const store = await StudioDevStore.open({ location: path.join(folder, "studio.sqlite") });
    cleanups.push(() => store.close());
    return store;
  }
  const schema = `omega_listed_runs_${process.pid}`;
  await dropPostgresStudioRunStoreSchema(url!, schema);
  const external = await openStudioRunStoreUrl(url!, { schema });
  cleanups.push(async () => {
    await external.close();
    await dropPostgresStudioRunStoreSchema(url!, schema);
  });
  const store = await StudioDevStore.open({
    location: path.join(folder, "studio.sqlite"),
    runs: external.runs,
    runStore: external.store,
  });
  cleanups.push(() => store.close());
  return store;
}

describe.each(url === undefined ? (["SQLite"] as const) : (["SQLite", "Postgres"] as const))(
  "on %s",
  (where) => {
    const observed = async (
      read: (observe: StudioRunSummaryObserver) => Promise<readonly { readonly id: string }[]>,
    ) => {
      const seen: Record<string, unknown> = {};
      const runs = await read((summary, workflow, newest, traceId) => {
        seen[summary.id] = {
          graph: workflow.id,
          newest: workflow.id === "py" ? newest : undefined,
          traceId,
        };
      });
      return { runs, seen };
    };

    it("a list reads no input, no steps and no checkpoints but a bridge run's newest", async () => {
      const store = await open(where);
      const { index } = store.runStore;
      await index.start(started("one", 1), undefined);
      await index.start(started("two", 2), undefined);
      await index.start(started("asks", 3, { workflowId: "py", workflow: bridge }), undefined);
      const rows = await listedRuns(index);
      expect(rows.map((row) => row.id)).toEqual(["asks", "two", "one"]);
      expect(rows.map((row) => row.checkpoints.map((item) => item.id))).toEqual([
        ["asks-1"],
        [],
        [],
      ]);
      expect(rows[0]!.checkpoints[0]!.state).toEqual({ text: "y".repeat(5000) });
      expect(JSON.stringify(rows.slice(1)).length).toBeLessThan(1500);
      expect(rows[1]!.workflow, "runs of one graph share it").toBe(rows[2]!.workflow);
      const whole = await index.list();
      expect(
        rows.map(({ id, status, workflow, updatedAt, lastCheckpointId }) => ({
          id,
          status,
          workflow,
          updatedAt,
          lastCheckpointId,
        })),
      ).toEqual(
        whole.map(({ id, status, workflow, updatedAt, lastCheckpointId }) => ({
          id,
          status,
          workflow,
          updatedAt,
          lastCheckpointId,
        })),
      );
      expect(whole.at(-1)!.input, "any other reader still gets everything").toEqual({
        input: "x".repeat(5000),
      });
      expect(whole.at(-1)!.checkpoints).toHaveLength(2);
    });

    it("a run whose texts the database's JSON functions refuse is listed as any other, and hides none", async () => {
      const store = await open(where);
      const { index } = store.runStore;
      const deep = JSON.parse("[".repeat(1500) + "]".repeat(1500)) as JsonValue;
      const asks = { status: "waiting", workflowId: "py", workflow: bridge } as const;
      for (const [n, odd] of [ODD, deep].entries()) {
        const id = `odd-${n}`;
        const newest = checkpoint(`${id}-1`, { text: "", odd } as never);
        await index.start(started(id, n, { input: { input: odd } }), undefined);
        await store.runs.save({ ...recorded(id, n, "succeeded"), input: { input: odd } });
        const more = { ...asks, checkpoints: [checkpoint(`${id}-0`), newest] };
        await index.start(started(`asks-${n}`, 10 + n, more), undefined);
      }
      await index.start(started("plain", 20), undefined);
      await store.runs.save(recorded("plain", 20, "succeeded"));
      const reads = { runs: store.runs, index };
      const { runs, seen } = await observed((observe) => listStudioRuns(reads, observe));
      expect(runs.map(({ id, status }) => [id, status])).toEqual([
        ["plain", "succeeded"],
        ["asks-1", "waiting"],
        ["asks-0", "waiting"],
        ["odd-1", "succeeded"],
        ["odd-0", "succeeded"],
      ]);
      expect(seen["asks-0"]).toMatchObject({ newest: { id: "odd-0-1", state: { odd: ODD } } });
      expect(seen["asks-1"]).toMatchObject({ newest: { id: "odd-1-1" } });
    });

    it("the runs of a chat's session are found without the rest of any other run", async () => {
      const store = await open(where);
      const { index, events } = store.runStore;
      const here = { pid: process.pid, server: "here", attempt: "a1" };
      const inSession = (sessionId: string, input = "x".repeat(5000)): Partial<StudioRunStart> => ({
        workflowId: "chat",
        workflow: chat,
        input: { input, sessionId },
        status: "running",
      });
      await index.start(started("other", 1), undefined);
      await index.start(started("odd", 1, { input: { input: ODD } }), undefined);
      await index.start(started("first", 2, inSession("s-1", ODD)), here);
      await index.start(started("second", 3, inSession("s-2")), here);
      await index.start(started("third", 4, inSession("s-1")), here);
      await index.start(started("not-begun", 5, inSession("s-1")), here);
      for (const id of ["first", "second", "third"])
        await events.append(id, "a1", { kind: "workflow.started" });
      const list = vi.spyOn(index, "list");
      const rows = await sessionRuns(index, { session: "s-1", runs: ["second", "nobody"] });
      expect(rows.map(({ id, input }) => [id, input.sessionId])).toEqual([
        ["not-begun", "s-1"],
        ["third", "s-1"],
        ["second", "s-2"],
        ["first", "s-1"],
      ]);
      expect(rows.at(-1)!.input.input).toBe(ODD);
      expect(rows.every(({ workflow }) => isOmegaAgentWorkflow(workflow))).toBe(true);
      const own = await omegaAgentSessionRuns(index, events, "chat", "s-1");
      expect(own.map(({ id, input }) => [id, input.input])).toEqual([
        ["third", "x".repeat(5000)],
        ["first", ODD],
      ]);
      expect(await tombstoneOmegaAgentThreadOnSeam(store, "s-2", "now")).toEqual([
        { workflowId: "now", sessionId: "s-2" },
        { workflowId: "chat", sessionId: "s-2" },
      ]);
      expect(list.mock.calls.map(([asked]: unknown[]) => asked)).toEqual([
        { session: "s-1", runs: ["second", "nobody"] },
        { session: "s-1", runs: [] },
        { session: "s-2", runs: [] },
      ]);
    });

    it("says of a thread's own runs what the list says of them", async () => {
      const store = await open(where);
      const { index } = store.runStore;
      await index.start(started("settled", 1), undefined);
      await store.runs.save(recorded("settled", 1, "succeeded"));
      await index.start(started("cancelled", 2, { status: "cancelled" }), undefined);
      await store.runs.save(recorded("cancelled", 2, "failed"));
      await store.runs.save(recorded("record-only", 3, "failed"));
      await index.start(
        started("asks", 4, { status: "waiting", workflowId: "py", workflow: bridge }),
        undefined,
      );
      await index.start(started("other", 5), undefined);
      const reads = { runs: store.runs, index };
      const all = await observed((observe) => listStudioRuns(reads, observe));
      const ids = ["settled", "cancelled", "record-only", "asks"];
      const own = await observed((observe) =>
        listNamedStudioRuns(reads, [...ids, "nobody-knows-this-one", "settled"], observe),
      );
      expect(own.runs.map((run) => run.id)).toEqual(ids);
      for (const run of own.runs) {
        expect(run).toEqual(all.runs.find((item) => item.id === run.id));
        expect(own.seen[run.id]).toEqual(all.seen[run.id]);
      }
      expect(own.seen.asks).toMatchObject({ newest: { id: "asks-1" } });
    });

    it("ends a run whose process is gone, in the list and in its thread", async () => {
      const store = await open(where);
      const { index } = store.runStore;
      const gone = { pid: 999_999_99, server: "gone", attempt: "a1" };
      await index.start(started("cut", 1, { status: "running" }), gone);
      await index.start(started("cut-too", 2, { status: "running" }), gone);
      expect(
        (await readRuns(index, "running", "row"))
          .map((run) => [run.id, run.owner?.server, run.checkpoints.length])
          .sort(),
      ).toEqual([
        ["cut", "gone", 0],
        ["cut-too", "gone", 0],
      ]);
      const reads = { runs: store.runs, index };
      expect(await listNamedStudioRuns(reads, ["cut"])).toMatchObject([
        { id: "cut", status: "interrupted" },
      ]);
      expect((await listStudioRuns(reads)).map((run) => run.status)).toEqual([
        "interrupted",
        "interrupted",
      ]);
    });
  },
);

/** Twenty ended runs of no thread, and a server on their store. */
async function served() {
  const store = await open("SQLite");
  for (let n = 0; n < 20; n += 1) {
    await store.runStore.index.start(started(`old-${n}`, n), undefined);
    await store.runs.save(recorded(`old-${n}`, n, "succeeded"));
  }
  const server = await startStudioServer({
    project: { name: "p", root: tmpdir(), source: "manifest", secretValues: [], entries: [] },
    devStore: store,
  });
  cleanups.push(() => server.close());
  const call = async (method: string, route: string, body?: unknown) => {
    const answer = await fetch(`${server.url}/studio/v1${route}`, {
      method,
      headers: {
        authorization: studioAuthorization(server.token),
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return (await answer.json()) as {
      readonly id: string;
      readonly status: string;
      readonly lastRunId: string | null;
      readonly error?: { readonly code: string };
    };
  };
  return { store, call };
}

it("a new thread, and one with a run, read no run of another thread", async () => {
  const { store, call } = await served();
  const list = vi.spyOn(store.runs, "list"),
    get = vi.spyOn(store.runs, "get");
  const listed = vi.spyOn(store.index, "list");
  const made = await call("POST", "/threads", { name: "New" });
  expect(made).toMatchObject({ status: "idle", lastRunId: null });
  store.threads.link({ runId: "old-3", threadId: made.id, entryId: "echo", createdAt: at(3) });
  expect(await call("GET", `/threads/${made.id}`)).toMatchObject({ lastRunId: "old-3" });
  expect(list).not.toHaveBeenCalled();
  expect(listed).not.toHaveBeenCalled();
  expect(new Set(get.mock.calls.map(([id]) => id))).toEqual(new Set(["old-3"]));
});

it("deleting a thread reads no run of another one, and leaves one alone whose chat waits for a yes", async () => {
  const { store, call } = await served();
  const { id } = await call("POST", "/threads", { name: "Old" });
  store.threads.link({ runId: "old-3", threadId: id, entryId: "echo", createdAt: at(3) });
  // Started beside the thread, in the session the thread's chat has.
  const waits = started("waits", 30, { workflowId: "chat", workflow: chat, status: "waiting" });
  store.index.start({ ...waits, input: { input: "go", sessionId: id } }, undefined);
  const list = vi.spyOn(store.runs, "list"),
    get = vi.spyOn(store.runs, "get");
  const listed = vi.spyOn(store.index, "list"),
    row = vi.spyOn(store.index, "get");
  expect((await call("DELETE", `/threads/${id}`)).error?.code).toBe("thread_busy");
  expect(store.threads.get(id)).toBeDefined();
  store.sqlite.prepare("UPDATE studio_runs SET status = 'cancelled' WHERE id = 'waits'").run();
  expect((await call("DELETE", `/threads/${id}`)).error).toBeUndefined();
  expect(store.threads.get(id)).toBeUndefined();
  expect(await store.runs.get("old-3")).toBeUndefined();
  expect(list).not.toHaveBeenCalled();
  expect(listed).toHaveBeenCalled();
  for (const given of listed.mock.calls) expect(given, "no list of whole runs").not.toEqual([]);
  expect(new Set([...get.mock.calls, ...row.mock.calls].map(([run]) => run))).toEqual(
    new Set(["old-3"]),
  );
});

it("deleting a run reads no other run's input, and leaves one alone that a waiting answer goes on from", async () => {
  const { store, call } = await served();
  const deep = JSON.parse("[".repeat(1500) + "]".repeat(1500)) as JsonValue;
  store.index.start(started("odd", 40, { input: { input: deep } }), undefined);
  const turn = (after: string) => ({
    message: "And then?",
    history: [],
    chat: { turn: "t2", after },
  });
  store.index.start(started("next", 41, { input: { input: turn("old-3") } }), undefined);
  store.index.start(started("says-so", 42, { input: { input: ["old-4"] } }), undefined);
  expect((await call("DELETE", "/runs/old-3")).error?.code).toBe("run_not_deletable");
  expect((await call("DELETE", "/runs/old-4")).error).toBeUndefined();
  expect(await store.runs.get("old-4")).toBeUndefined();
  store.sqlite.prepare("DELETE FROM studio_runs WHERE id = 'next'").run();
  expect((await call("DELETE", "/runs/old-3")).error).toBeUndefined();
});

it("deleting a run is not stopped by another run's withdrawn question, however deep that is", async () => {
  const { store, call } = await served();
  const question = (id: string, runId: string, more: Record<string, JsonValue> = {}) => {
    store.sqlite
      .prepare(
        "INSERT INTO studio_interrupts (id, run_id, kind, key, status, checkpoint_id, body_json, created_at, updated_at) VALUES (?, ?, 'wait', 'answer', 'withdrawn', 'c', '{}', ?, ?)",
      )
      .run(id, runId, at(50), at(50));
    store.sqlite
      .prepare(
        "INSERT INTO studio_interrupt_events (kind, interrupt_id, at, row_json) VALUES ('interrupt.withdrawn', ?, ?, ?)",
      )
      .run(id, at(50), JSON.stringify({ id, runId, ...more }));
  };
  const deep = JSON.parse("[".repeat(1500) + "]".repeat(1500)) as JsonValue;
  question("of-old-3", "old-3");
  question("deep", "old-4", { payload: deep });
  question("names-old-3", "old-5", { payload: "old-3" });
  expect((await call("DELETE", "/runs/old-3")).error).toBeUndefined();
  const linked = store.sqlite
    .prepare("SELECT interrupt_id, row_json FROM studio_interrupt_events ORDER BY interrupt_id")
    .all()
    .filter((row) => String(row.row_json).includes("deletedLink"));
  expect(
    linked.map((row) => row.interrupt_id),
    "only the deleted run's own",
  ).toEqual(["of-old-3"]);
  expect(
    (await call("DELETE", "/runs/old-4")).error,
    "the run whose question it is",
  ).toBeUndefined();
}, 20_000);
