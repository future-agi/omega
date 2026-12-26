// A finished run leaves nothing of itself in the server's memory but what a late event needs, and that still works: a
// subagent's end that comes after the run was stored is kept aside, one that comes before goes into the run's log.
// The worker is played by the test; the execution, the attempts and the stores are the real ones.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate as turn } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentWorkflow,
  AgentWorkflowCheckpoint,
  AgentWorkflowRunOutput,
  JsonObject,
  WorkflowRunStore,
} from "@omega/core";
import { StudioRunRegistry } from "../active-runs.js";
import { startStudioExecution } from "../run-execution.js";
import { StudioDevStore } from "../store/dev-store.js";
import { StudioRemoteAttempts, type StudioParentIpc } from "../worker/attempts.js";
import { StudioWorkerHost } from "../worker/host.js";
import { AsyncStudioRunRecorder } from "./async-checkpoint-persistence.js";
import { StudioRunRecorder } from "./checkpoint-persistence.js";
import { forgetRecorded, recordedProgress } from "./recorded-progress.js";
import { StudioRunOwnershipLost } from "./run-index.js";

const AT = "2026-12-26T00:00:00.000Z",
  TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const workflow: AgentWorkflow = {
  id: "flow",
  name: "Flow",
  entryNodeIds: ["input"],
  outputNodeId: "next",
  nodes: [
    { id: "input", kind: "input" },
    { id: "next", kind: "output", config: { inputFrom: "input" } },
  ],
  edges: [{ id: "input-next", source: "input", target: "next" }],
};
const checkpoint = (state: JsonObject): AgentWorkflowCheckpoint => ({
  id: "done",
  phase: "after_superstep",
  superstep: 1,
  createdAt: AT,
  completedNodeIds: ["input"],
  scheduledNodeIds: ["input"],
  matchedEdgeIds: ["input-next"],
  nextNodeIds: ["next"],
  state,
});
const common = (runId: string) => ({
  timestamp: AT,
  workflowId: workflow.id,
  workflowRunId: runId,
  traceId: TRACE,
});
const subagentEnd = (runId: string, sessionId: string) => ({
  ...common(runId),
  kind: "studio.subagent",
  metadata: { phase: "finished", sessionId },
});

const closing: Array<() => void> = [];
afterEach(() => {
  vi.useRealTimers();
  for (const close of closing.splice(0).reverse()) close();
});
async function openStore(): Promise<StudioDevStore> {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-late-attempt-"));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  closing.push(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return store;
}

type Handler = (params: { attempt: string; event: object }) => Promise<unknown>;

/** Runs `runId` in a worker that is played here. `seen` gets every large object of the run; `save` stands before the store's own. */
function play(
  store: StudioDevStore,
  runId: string,
  options: {
    seen?: (name: string, part: object) => void;
    save?: () => Promise<void>;
    fails?: boolean;
  } = {},
) {
  const handlers = new Map<string, Handler>(),
    attempts = new StudioRemoteAttempts(() => undefined),
    registry = new StudioRunRegistry();
  let attempt = "";
  const large = (name: string): JsonObject => {
    const state = { [name]: `${runId} `.repeat(1_000) };
    options.seen?.(name, state);
    return state;
  };
  const ipc = {
    handle: (name: string, handler: Handler) => {
      handlers.set(name, handler);
    },
    notify: () => undefined,
    call: async (_name: string, params: { attempt: string }) => {
      attempt = params.attempt;
      const tell = (event: object) =>
        handlers.get("event")!({ attempt, event: { ...common(runId), ...event } });
      await tell({ kind: "workflow.started" });
      await tell({
        kind: "workflow.checkpointed",
        superstep: 1,
        checkpoint: checkpoint(large("checkpoint")),
      });
      if (options.fails === true) throw new Error("the worker broke");
      await tell({ kind: "workflow.finished", output: large("event") });
      const run: AgentWorkflowRunOutput = {
        id: runId,
        workflowId: workflow.id,
        traceId: TRACE,
        status: "succeeded",
        startedAt: AT,
        endedAt: AT,
        supersteps: 2,
        output: large("output"),
        steps: [],
        checkpoints: [checkpoint(large("returned"))],
      };
      options.seen?.("run", run);
      return run;
    },
  } as unknown as StudioParentIpc;
  attempts.bind(ipc);
  const save = options.save,
    runs: WorkflowRunStore =
      save === undefined
        ? store.runs
        : new Proxy(store.runs, {
            get: (target, key) =>
              key === "save"
                ? async (...given: Parameters<WorkflowRunStore["save"]>) => {
                    await save();
                    return target.save(...given);
                  }
                : typeof Reflect.get(target, key) === "function"
                  ? (Reflect.get(target, key) as () => unknown).bind(target)
                  : Reflect.get(target, key),
          });
  const { completed } = startStudioExecution(
    {
      fixture: {
        workflow,
        app: {
          runWorkflow: (_workflow, input, given) =>
            attempts.run(ipc, 1, { entryId: "flow", input, options: given ?? {} }),
          resumeWorkflow: () => {
            throw new Error("nothing resumes here");
          },
        },
      },
      runs,
      index: store.runStore.index,
      events: store.runStore.events,
      registry,
      server: "test",
    },
    { kind: "run", request: { input: large("input") } },
  );
  return {
    completed,
    registry,
    attempts,
    late: (event: object) => handlers.get("event")!({ attempt, event }),
  };
}

setFlagsFromString("--expose-gc");
const collect = runInNewContext("gc") as () => void;
/** Which of these can still be reached, once a garbage collection had its chances. */
async function reachable(parts: ReadonlyMap<string, WeakRef<object>>): Promise<string[]> {
  const left = () =>
    [...parts].filter(([, part]) => part.deref() !== undefined).map(([name]) => name);
  for (let round = 0; round < 20 && left().length > 0; round += 1) {
    await turn();
    collect();
  }
  return left();
}
/** What is left when the run is over; its record is let go here, as a request does that was answered. */
async function played(
  store: StudioDevStore,
  fails: boolean,
  seen: (name: string, part: object) => void,
) {
  const { completed, ...rest } = play(store, "run_a", { fails, seen });
  const count = await completed.then(
    ({ run }) => run.checkpoints.length,
    () => undefined,
  );
  return { ...rest, count };
}

describe("a finished run", () => {
  for (const fails of [false, true]) {
    it(`${fails ? "that failed " : ""}is not held in memory, and a subagent's end that comes late is still kept for it`, async () => {
      const store = await openStore(),
        parts = new Map<string, WeakRef<object>>();
      const { count, registry, attempts, late } = await played(store, fails, (name, part) => {
        parts.set(name, new WeakRef(part));
      });
      expect(count).toBe(fails ? undefined : 1);
      expect([...parts.keys()]).toEqual(
        fails
          ? ["input", "checkpoint"]
          : ["input", "checkpoint", "event", "output", "returned", "run"],
      );
      expect(await reachable(parts)).toEqual([]);
      expect(attempts.size).toBe(0);
      await expect(late(subagentEnd("run_a", "s1"))).resolves.toEqual({});
      expect(registry.lateSubagentEvents("run_a")).toEqual([
        { phase: "finished", sessionId: "s1" },
      ]);
      expect(
        store.events.list("run_a").filter(({ event }) => event.kind === "studio.subagent"),
      ).toEqual([]);
      // Another run's end, and any other event, are as little taken as before.
      await late(subagentEnd("run_b", "s2"));
      await expect(late({ ...common("run_a"), kind: "workflow.step.finished" })).rejects.toThrow(
        /no attempt/u,
      );
      expect(registry.lateSubagentEvents("run_b")).toEqual([]);
    });
  }

  it("keeps a subagent's end also after a late event that was refused", async () => {
    const store = await openStore();
    const { registry, late } = await played(store, false, () => undefined);
    const running = {
      ...subagentEnd("run_a", "s1"),
      metadata: { phase: "running", sessionId: "s1" },
    };
    await expect(late(running)).rejects.toBeInstanceOf(StudioRunOwnershipLost);
    await late(subagentEnd("run_a", "s1"));
    expect(registry.lateSubagentEvents("run_a")).toEqual([{ phase: "finished", sessionId: "s1" }]);
  });

  it("has a subagent's end in its log when that comes while the run is being stored", async () => {
    const store = await openStore();
    let reached!: () => void, go!: () => void;
    const saving = new Promise<void>((resolve) => {
        reached = resolve;
      }),
      stored = new Promise<void>((resolve) => {
        go = resolve;
      });
    const { completed, registry, late } = play(store, "run_a", {
      save: () => {
        reached();
        return stored;
      },
    });
    await saving;
    await late(subagentEnd("run_a", "s1"));
    go();
    await completed;
    expect(store.events.list("run_a").map(({ event }) => event.kind)).toEqual([
      "workflow.started",
      "workflow.checkpointed",
      "workflow.finished",
      "studio.subagent",
    ]);
    expect(registry.lateSubagentEvents("run_a")).toEqual([]);
  });

  it("keeps the lists it was returned with when its recorder forgets them, and the recorder still refuses a late event", async () => {
    const store = await openStore(),
      owner = { pid: process.pid, server: "test", attempt: "a1" };
    const recorder = new StudioRunRecorder(store.index, store.events, owner, {
      kind: "new",
      workflow,
      input: { input: "x" },
    });
    const event = { ...common("run_a"), superstep: 1 };
    recorder.record({ ...event, kind: "workflow.started" });
    recorder.record({ ...event, kind: "workflow.checkpointed", checkpoint: checkpoint({}) });
    const { steps, checkpoints } = recordedProgress(recorder);
    recorder.settle({
      id: "run_a",
      workflowId: workflow.id,
      traceId: TRACE,
      status: "succeeded",
      startedAt: AT,
      endedAt: AT,
      supersteps: 2,
      output: null,
      steps: [...steps],
      checkpoints: [...checkpoints],
    });
    forgetRecorded(recorder);
    expect(checkpoints).toHaveLength(1);
    expect(recordedProgress(recorder).checkpoints).toEqual([]);
    expect(() => recorder.record(subagentEnd("run_a", "s1") as never)).toThrow(
      StudioRunOwnershipLost,
    );
    expect(store.index.get("run_a")?.checkpoints).toHaveLength(1);
  });
});

describe("a run whose end could not be written", () => {
  for (const kind of ["the SQLite recorder", "the recorder of an async store"]) {
    it(`keeps the steps and checkpoints that are stored when a checkpoint comes after its recorder forgot them (${kind})`, async () => {
      const store = await openStore(),
        owner = { pid: process.pid, server: "test", attempt: "a1" },
        attempt = { kind: "new" as const, workflow, input: { input: "x" } };
      const { index, events } = store.runStore;
      const recorder =
        kind === "the SQLite recorder"
          ? new StudioRunRecorder(store.index, store.events, owner, attempt)
          : new AsyncStudioRunRecorder(index, events, owner, attempt);
      const event = { ...common("run_a"), superstep: 1 };
      const saved = (id: string) => ({
        ...event,
        kind: "workflow.checkpointed" as const,
        checkpoint: { ...checkpoint({}), id },
      });
      await recorder.record({ ...event, kind: "workflow.started" });
      for (const id of ["one", "two"]) await recorder.record(saved(id));
      forgetRecorded(recorder);
      // The run still stands as running, so its log takes the event.
      await recorder.record(saved("three"));
      const run = store.index.get("run_a");
      expect({ status: run?.status, checkpoints: run?.checkpoints.map(({ id }) => id) }).toEqual({
        status: "running",
        checkpoints: ["one", "two"],
      });
      expect(store.events.list("run_a").map(({ event: { kind } }) => kind)).toEqual([
        "workflow.started",
        ...Array.from({ length: 3 }, () => "workflow.checkpointed"),
      ]);
    });
  }
});

describe("late subagent ends", () => {
  it("are kept up to 16 Mi characters in all, the newest runs' first", () => {
    const registry = new StudioRunRegistry(),
      message = "x".repeat(16_000);
    for (let run = 0; run < 200; run += 1)
      for (let each = 0; each < 20; each += 1)
        registry.addLateSubagent(`run_${run}`, { each, message });
    const kept = Array.from({ length: 200 }, (_, run) => registry.lateSubagentEvents(`run_${run}`));
    expect(JSON.stringify(kept).length).toBeLessThanOrEqual(16 * 1024 * 1024 + 1_000);
    expect(kept.filter((events) => events.length > 0).length).toBeGreaterThan(45);
    expect(kept.at(-1)).toHaveLength(20);
    expect(kept[0]).toEqual([]);
    // Small ones are bounded by their number, as before.
    for (let run = 0; run < 250; run += 1) registry.addLateSubagent(`small_${run}`, { run });
    expect(registry.lateSubagentEvents("small_49")).toEqual([]);
    expect(registry.lateSubagentEvents("small_50")).toEqual([{ run: 50 }]);
  });
});

describe("the wait for a worker", () => {
  it("leaves no timer behind once the worker is ready, and still ends after a minute when it never is", async () => {
    vi.useFakeTimers();
    const waiting = (ready: Promise<void>) =>
      (
        Object.assign(Object.create(StudioWorkerHost.prototype) as object, {
          ready,
          state: "ready",
          current: {},
        }) as unknown as { whenReady(): Promise<void> }
      ).whenReady();
    await waiting(Promise.resolve());
    expect(vi.getTimerCount()).toBe(0);
    const never = waiting(new Promise(() => undefined)).catch((error: unknown) => error);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await never).toMatchObject({
      code: "worker_unavailable",
      message: "Studio's worker did not become ready within a minute.",
    });
  });
});
