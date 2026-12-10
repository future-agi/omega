// The shown status, pure: the run rule, and over generated run and wait sequences (seeded; the seed and step are in
// every failure) the relations every view relies on. A thread's mark is the word of one of its own run rows; it says
// Running only while a row does, Waiting for you only while a row does and none runs, else its newest row's word; the
// "N waiting for you" count is above zero exactly while a row says Waiting for you; and deleting stays refused while
// a run's attempt is live, a tool call waiting in it too.
import { describe, expect, it } from "vitest";
import { STUDIO_COMPONENT_SCHEMAS } from "./conformance/components.js";
import { validateStudioJsonSchema } from "./conformance/json-schema.js";
import { STUDIO_LIFECYCLE_STATUSES } from "./run.js";
import {
  isStudioToolWait, STUDIO_THREAD_STATUS_OF_RUN, studioShownRunStatus, studioShownThread, studioThreadExecuting, studioThreadRunStates,
  type StudioKnownRunStatus
} from "./shown-status.js";
import { simulatedToolWaits, studioThreadSequence } from "./testing/thread-sequences.js";
import { STUDIO_THREAD_STATUSES, type StudioThread } from "./thread.js";

const SEEDS = Array.from({ length: 400 }, (_, index) => index + 1);
const runningWords = new Set<StudioKnownRunStatus | "waiting">(["running", "starting"]);

describe("the status every view shows", () => {
  it("a running run (or a page's starting one) with a tool call waiting is waiting; nothing else changes", () => {
    expect(isStudioToolWait({ kind: "tool", status: "pending" })).toBe(true);
    for (const other of [{ kind: "tool", status: "resolved" }, { kind: "tool", status: "withdrawn" }, { kind: "approval", status: "pending" }]) {
      expect(isStudioToolWait(other)).toBe(false);
    }
    const statuses: StudioKnownRunStatus[] = [...STUDIO_LIFECYCLE_STATUSES, "succeeded", "failed", "waiting", "starting"];
    for (const status of statuses) {
      expect(studioShownRunStatus(status, false)).toBe(status);
      expect(studioShownRunStatus(status, true)).toBe(status === "running" || status === "starting" ? "waiting" : status);
    }
  });

  it("a thread: no runs is idle with no word; one executing run beats one waiting, which beats the newest settled run", () => {
    const run = (id: string, status: StudioKnownRunStatus, toolCallWaiting = false) => ({ id, status, toolCallWaiting });
    expect(studioShownThread([])).toEqual({ status: "idle", run: null });
    expect(studioShownThread([run("a", "running", true), run("b", "succeeded")])).toEqual({ status: "waiting", run: { id: "a", status: "waiting" } });
    expect(studioShownThread([run("a", "running", true), run("b", "running")])).toEqual({ status: "busy", run: { id: "b", status: "running" } });
    expect(studioShownThread([run("a", "waiting"), run("b", "starting")])).toEqual({ status: "busy", run: { id: "b", status: "starting" } });
    expect(studioShownThread([run("a", "paused"), run("b", "failed")])).toEqual({ status: "error", run: { id: "b", status: "failed" } });
    expect(studioShownThread([run("a", "failed"), run("b", "paused")])).toEqual({ status: "paused", run: { id: "b", status: "paused" } });
    expect(studioShownThread([run("a", "interrupted"), run("b", "cancelled")])).toEqual({ status: "idle", run: { id: "b", status: "cancelled" } });
    expect(studioThreadExecuting([run("a", "running", true)])).toBe(true);
    expect(studioThreadExecuting([run("a", "waiting"), run("b", "paused")])).toBe(false);
    expect(new Set(Object.values(STUDIO_THREAD_STATUS_OF_RUN))).toEqual(new Set(STUDIO_THREAD_STATUSES));
  });

  it("a native bridge interrupt changes only the thread word and never outranks busy", () => {
    const paused = { id: "native", status: "waiting" as const, toolCallWaiting: false, nativeInterrupt: true };
    expect(studioShownThread([paused])).toEqual({ status: "interrupted", run: { id: "native", status: "waiting" } });
    expect(studioShownThread([{ ...paused, nativeInterrupt: false }]).status).toBe("waiting");
    expect(studioShownThread([{ ...paused, status: "succeeded" }]).status).toBe("idle");
    for (const status of ["running", "queued", "starting"] as const) {
      expect(studioShownThread([paused, { id: "active", status, toolCallWaiting: false }]).status).toBe("busy");
    }
    expect(studioShownThread(studioThreadRunStates([paused], new Set())).status).toBe("interrupted");
  });

  it("the latest effective bridge checkpoint supersedes old native waits, but not outstanding approvals", () => {
    const native = { id: "old-native", status: "waiting" as const, nativeInterrupt: true, toolCallWaiting: false };
    const completed = { id: "new-turn", status: "succeeded" as const, nativeInterrupt: false, toolCallWaiting: false };
    const approval = { id: "approval", status: "waiting" as const, toolCallWaiting: false };
    expect(studioShownThread([native, completed])).toEqual({ status: "idle", run: { id: "new-turn", status: "succeeded" } });
    expect(studioShownThread([native, { ...completed, status: "failed" }]).status).toBe("error");
    expect(studioShownThread([native, { id: "no-checkpoint", status: "succeeded", toolCallWaiting: false }]).status).toBe("interrupted");
    expect(studioShownThread([approval, native])).toEqual({ status: "waiting", run: { id: "approval", status: "waiting" } });
    expect(studioShownThread([native, approval, completed]).status).toBe("waiting");
    expect(studioShownThread([{ ...native, toolCallWaiting: true }, completed]).status).toBe("waiting");
    expect(studioShownThread([native, { ...native, id: "new-native" }])).toEqual({ status: "interrupted", run: { id: "new-native", status: "waiting" } });
    expect(studioShownThread(studioThreadRunStates([native, completed], new Set())).status).toBe("idle");
  });

  it("R36-RESUMED-EARLIER-RUN supersedes native waits by checkpoint time, not admission order", () => {
    const a = { id: "a", status: "waiting" as const, nativeInterrupt: true, toolCallWaiting: false,
      bridgeCheckpointAt: "2026-01-01T00:00:01.000Z" };
    const b = { ...a, id: "b", bridgeCheckpointAt: "2026-01-01T00:00:02.000Z" };
    expect(studioShownThread([a, b])).toEqual({ status: "interrupted", run: { id: "b", status: "waiting" } });
    const resumed = { ...a, status: "succeeded" as const, nativeInterrupt: false, bridgeCheckpointAt: "2026-01-01T00:00:03.000Z" };
    expect(studioShownThread([resumed, b])).toEqual({ status: "idle", run: { id: "a", status: "succeeded" } });
    expect(studioShownThread([b, resumed])).toEqual({ status: "idle", run: { id: "a", status: "succeeded" } });
    expect(studioShownThread([{ ...resumed, status: "failed" }, b]).status).toBe("error");
    // A late-admitted run's older checkpoint cannot clear a newer native wait on the earlier run.
    expect(studioShownThread([{ ...a, bridgeCheckpointAt: resumed.bridgeCheckpointAt }, { ...b, status: "succeeded", nativeInterrupt: false }]))
      .toEqual({ status: "interrupted", run: { id: "a", status: "waiting" } });
    expect(studioShownThread([resumed, { ...b, toolCallWaiting: true }]).status).toBe("waiting");
    expect(studioShownThread([resumed, b, { id: "approval", status: "waiting", toolCallWaiting: false }]).status).toBe("waiting");
    expect(studioShownThread([resumed, b, { id: "active", status: "running", toolCallWaiting: false }]).status).toBe("busy");
    expect(studioShownThread(studioThreadRunStates([resumed, b], new Set())).status).toBe("idle");
  });

  it("native interrupt evidence is an optional boolean in thread-run responses", () => {
    const document = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
    const ref = { $ref: "#/components/schemas/StudioThreadRun" };
    const run = { id: "native", status: "waiting", toolCallWaiting: false, nativeInterrupt: true };
    expect(validateStudioJsonSchema(ref, run, document)).toEqual([]);
    expect(validateStudioJsonSchema(ref, { ...run, nativeInterrupt: false }, document)).toEqual([]);
    expect(validateStudioJsonSchema(ref, { ...run, nativeInterrupt: "true" }, document)).not.toEqual([]);
    expect(validateStudioJsonSchema(ref, { ...run, bridgeCheckpointAt: "2026-01-01T00:00:03.000Z" }, document)).toEqual([]);
    expect(validateStudioJsonSchema(ref, { ...run, bridgeCheckpointAt: 123 }, document)).not.toEqual([]);
  });

  it("a page's tool calls replace what the server saw (an approve shows Running at once, a new wait Waiting for you)", () => {
    const runs = [{ id: "a", status: "running" as const, toolCallWaiting: true }, { id: "b", status: "running" as const, toolCallWaiting: false }];
    expect(studioThreadRunStates(runs, new Set(["b"])).map((run) => run.toolCallWaiting)).toEqual([false, true]);
    expect(studioShownThread(studioThreadRunStates(runs, new Set(["a", "b"]))).status).toBe("waiting");
    expect(studioShownThread(studioThreadRunStates(runs, new Set())).status).toBe("busy");
  });

  it(`over ${SEEDS.length} generated sequences every thread's mark is one of its own rows' word, by the rule, and agrees with the count`, () => {
    let checked = 0;
    const seen = new Set<string>();
    for (const seed of SEEDS) {
      for (const snapshot of studioThreadSequence(seed)) {
        const waits = simulatedToolWaits(snapshot);
        const rows = new Map<string, StudioKnownRunStatus>();
        let anyRowWaiting = false;
        for (const thread of snapshot.threads) {
          const states = studioThreadRunStates(thread.runs, waits);
          const words = states.map((run) => studioShownRunStatus(run.status, run.toolCallWaiting));
          for (const [index, run] of states.entries()) rows.set(run.id, words[index]!);
          anyRowWaiting ||= words.includes("waiting");
          const shown = studioShownThread(states);
          const where = `seed ${seed}, after "${snapshot.step}", ${thread.id}: ${JSON.stringify(states)} -> ${JSON.stringify(shown)}`;
          seen.add(shown.status);
          if (states.length === 0) { expect(shown, where).toEqual({ status: "idle", run: null }); continue; }
          expect(shown.run, where).not.toBeNull();
          expect(rows.get(shown.run!.id), `${where}: the mark is the deciding run's row word`).toBe(shown.run!.status);
          expect(STUDIO_THREAD_STATUS_OF_RUN[shown.run!.status], where).toBe(shown.status);
          const anyRunning = words.some((word) => runningWords.has(word));
          expect(shown.status === "busy", `${where}: Running only while a row says Running`).toBe(anyRunning);
          expect(shown.status === "waiting", `${where}: Waiting for you only while a row does and none runs`)
            .toBe(!anyRunning && words.includes("waiting"));
          if (!anyRunning && !words.includes("waiting")) expect(shown.run!.id, `${where}: else the newest row's`).toBe(states.at(-1)!.id);
          expect(studioThreadExecuting(states), `${where}: delete is refused while an attempt is live`)
            .toBe(thread.runs.some((run) => run.status === "running"));
          checked += 1;
        }
        const decisions = snapshot.interrupts.filter((item) => item.kind !== "breakpoint").length;
        expect(decisions > 0, `seed ${seed}, after "${snapshot.step}": the count is above zero exactly while a row waits`).toBe(anyRowWaiting);
      }
    }
    expect(checked).toBeGreaterThan(10_000);
    expect(seen).toEqual(new Set(STUDIO_THREAD_STATUSES));
    // Over ten thousand checked states: a busy machine takes several seconds, which is not a failure of the rule.
  }, 60_000);

  it("a thread view fits its schema with its runs; a paused thread is a status of its own", () => {
    const document = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
    const ref = { $ref: "#/components/schemas/StudioThread" };
    const thread: StudioThread = {
      id: "thread_1", entryId: "support-tools", name: "Thread 1", metadata: {}, status: "paused",
      runs: [{ id: "run_1", status: "paused", toolCallWaiting: false }], runCount: 1, lastRunId: "run_1", lastRunStatus: "paused",
      createdAt: "2026-10-14T10:00:00.000Z", updatedAt: "2026-10-14T10:00:00.000Z"
    };
    expect(validateStudioJsonSchema(ref, thread, document)).toEqual([]);
    expect(validateStudioJsonSchema(ref, { ...thread, runs: [{ id: "run_1", status: "starting", toolCallWaiting: false }] }, document)).not.toEqual([]);
    expect(validateStudioJsonSchema(ref, { ...thread, runs: undefined }, document)).not.toEqual([]);
  });
});
