import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as functional from "./functional-api.js";
import { interrupt } from "./functional-interrupt.js";
import {
  createOmegaDurableTaskJournalRecord,
  InMemoryOmegaDurableTaskJournalStore
} from "./durable-task-journal-store.js";
import type { TraceEvent, TraceSink } from "./types.js";

// Keep the tests runnable at the tests-only commit, before the third argument exists.
type RetryPolicy = {
  maxAttempts: number;
  initialIntervalMs?: number;
  backoffFactor?: number;
  maxIntervalMs?: number;
  jitter?: boolean;
  retryOn?: (error: unknown) => boolean;
};
type TaskOptions = { retry?: RetryPolicy; trace?: TraceSink };
const task = functional.task as <Args extends unknown[], Result>(
  name: string, fn: (...args: Args) => Result | Promise<Result>, options?: TaskOptions
) => (...args: Args) => Promise<Result>;
const { entrypoint } = functional;
const policy = (maxAttempts = 3): RetryPolicy => ({
  maxAttempts, initialIntervalMs: 10, backoffFactor: 2, maxIntervalMs: 25, jitter: false
});
const settle = <T>(promise: Promise<T>) => promise.then(
  (value) => ({ value }), (error: unknown) => ({ error })
);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function fixture<Result>(fn: () => Result | Promise<Result>, retry?: RetryPolicy) {
  const journal = new InMemoryOmegaDurableTaskJournalStore();
  const save = vi.spyOn(journal, "save");
  const events: TraceEvent[] = [];
  const trace: TraceSink = { record: (event) => { events.push(event); } };
  const work = task("work", fn, { ...(retry === undefined ? {} : { retry }), trace });
  const run = entrypoint({ name: "retry-test", journal }, () => work());
  return { journal, save, events, run };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("functional task retry", () => {
  it("succeeds on the third attempt in one invocation with one succeeded journal record", async () => {
    const fn = vi.fn().mockRejectedValueOnce(new TypeError("first private value"))
      .mockRejectedValueOnce(new RangeError("second private value")).mockResolvedValue({ ok: true });
    const { journal, save, events, run } = fixture(fn, policy());
    const pending = settle(run.invoke(null, { threadId: "thread" }));
    await vi.runAllTimersAsync();
    expect(await pending).toEqual({ value: { ok: true } });
    expect(fn).toHaveBeenCalledTimes(3);
    expect(await journal.list()).toMatchObject([{ status: "succeeded", result: { ok: true } }]);
    expect(await journal.list()).toHaveLength(1);
    expect(save.mock.calls.map(([record]) => record.status)).toEqual(["started", "succeeded"]);
    expect(events.map(({ kind, data }) => ({ kind, data }))).toEqual([
      { kind: "workflow.step.retrying", data: { attempt: 1, errorClass: "TypeError" } },
      { kind: "workflow.step.retrying", data: { attempt: 2, errorClass: "RangeError" } }
    ]);
    expect(JSON.stringify(events)).not.toContain("private value");
    const before = await journal.list();
    await expect(run.invoke(null, { threadId: "thread" })).resolves.toEqual({ ok: true });
    expect(fn).toHaveBeenCalledTimes(3);
    expect(await journal.list()).toEqual(before);
    expect(events).toHaveLength(2);
  });

  it("exhausts maxAttempts with one failed record and rethrows the last error unchanged", async () => {
    const last = new Error("last failure");
    const fn = vi.fn().mockRejectedValueOnce(new TypeError("first"))
      .mockRejectedValueOnce(new RangeError("second")).mockRejectedValue(last);
    const { journal, save, events, run } = fixture(fn, policy());
    const pending = settle(run.invoke(null, { threadId: "thread" }));
    await vi.runAllTimersAsync();
    const outcome = await pending;
    expect(outcome).toEqual({ error: last });
    if ("error" in outcome) expect(outcome.error).toBe(last);
    expect(fn).toHaveBeenCalledTimes(3);
    expect(await journal.list()).toMatchObject([{ status: "failed", error: "last failure" }]);
    expect(await journal.list()).toHaveLength(1);
    expect(save.mock.calls.map(([record]) => record.status)).toEqual(["started", "failed"]);
    expect(events).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("counts the initial call in maxAttempts and does not classify a terminal attempt", async () => {
    const failure = new Error("one attempt");
    const retryOn = vi.fn(() => true);
    const fn = vi.fn(() => { throw failure; });
    const { run, events } = fixture(fn, { ...policy(1), retryOn });
    await expect(run.invoke(null, { threadId: "thread" })).rejects.toBe(failure);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(retryOn).not.toHaveBeenCalled();
    expect(events).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops immediately when retryOn returns false", async () => {
    const failure = new Error("not transient");
    const fn = vi.fn(() => { throw failure; });
    const retryOn = vi.fn(() => false);
    const { run, journal, events } = fixture(fn, { ...policy(), retryOn });
    await expect(run.invoke(null, { threadId: "thread" })).rejects.toBe(failure);
    expect(retryOn.mock.calls).toEqual([[failure]]);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(await journal.list()).toMatchObject([{ status: "failed", error: "not transient" }]);
    expect(events).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("treats a throwing retryOn as non-retryable without replacing the task error", async () => {
    const failure = new Error("task failure");
    const retryOn = vi.fn(() => { throw new Error("classifier failure"); });
    const fn = vi.fn(() => { throw failure; });
    const { run, journal, events } = fixture(fn, { ...policy(), retryOn });
    await expect(run.invoke(null, { threadId: "thread" })).rejects.toBe(failure);
    expect(retryOn.mock.calls).toEqual([[failure]]);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(await journal.list()).toMatchObject([{ status: "failed", error: "task failure" }]);
    expect(events).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("honours retryOn eligibility on each intermediate failure", async () => {
    const transient = new TypeError("transient");
    const final = new RangeError("final");
    const fn = vi.fn().mockRejectedValueOnce(transient).mockRejectedValue(final);
    const retryOn = vi.fn((error: unknown) => error instanceof TypeError);
    const { run, events } = fixture(fn, { ...policy(), retryOn });
    const pending = settle(run.invoke(null, { threadId: "thread" }));
    await vi.runAllTimersAsync();
    expect(await pending).toEqual({ error: final });
    expect(fn).toHaveBeenCalledTimes(2);
    expect(retryOn.mock.calls).toEqual([[transient], [final]]);
    expect(events).toHaveLength(1);
  });

  it("aborts promptly during backoff with the original abort reason and clears the timer", async () => {
    const controller = new AbortController();
    const reason = new DOMException("cancelled", "AbortError");
    const fn = vi.fn(() => { throw new Error("transient"); });
    const { run, journal, save } = fixture(fn, {
      ...policy(), initialIntervalMs: 60_000, maxIntervalMs: 60_000
    });
    const pending = settle(run.invoke(null, { threadId: "thread", signal: controller.signal }));
    await vi.advanceTimersByTimeAsync(0);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    controller.abort(reason);
    expect(await pending).toEqual({ error: reason });
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(await journal.list()).toMatchObject([{ status: "failed", error: "cancelled" }]);
    expect(save.mock.calls.map(([record]) => record.status)).toEqual(["started", "failed"]);
  });

  it("does not retry when the invocation is aborted inside retryOn", async () => {
    const controller = new AbortController();
    const reason = new Error("aborted by classifier");
    const retryOn = vi.fn(() => { controller.abort(reason); return true; });
    const fn = vi.fn(() => { throw new Error("transient"); });
    const { run, events } = fixture(fn, { ...policy(), retryOn });
    const pending = settle(run.invoke(null, { threadId: "thread", signal: controller.signal }));
    await vi.runAllTimersAsync();
    expect(await pending).toEqual({ error: reason });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(events).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("tracks a detached child launched after cancellation without an unhandled rejection", async () => {
    vi.useRealTimers();
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const controller = new AbortController();
    const reason = new Error("cancel before detached child");
    const childFn = vi.fn(() => "not called");
    const child = task("child", childFn);
    const unhandled: unknown[] = [];
    const onUnhandled = (error: unknown) => { unhandled.push(error); };
    const run = entrypoint({ name: "aborted-detached-child", journal }, () => {
      controller.abort(reason);
      void child();
      controller.signal.throwIfAborted();
      return "not reached";
    });
    process.on("unhandledRejection", onUnhandled);
    try {
      await expect(run.invoke(null, { threadId: "thread", signal: controller.signal })).rejects.toBe(reason);
      // Give Node a turn to report any bare rejection from the detached task call.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      expect(childFn).not.toHaveBeenCalled();
      expect(await journal.list()).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("keeps successful sibling and nested task replay identities identical to a no-retry run", async () => {
    async function execute(retry: boolean) {
      const journal = new InMemoryOmegaDurableTaskJournalStore();
      const innerFn = vi.fn((value: string) => value);
      const inner = task("inner", innerFn);
      let calls = 0;
      const outerFn = vi.fn(async () => {
        const values = [await inner("nested-first"), await inner("nested-second")];
        if (retry && ++calls < 3) throw new Error("retry parent");
        return values;
      });
      const outer = task("outer", outerFn, retry ? { retry: policy(), trace: { record() {} } } : undefined);
      const run = entrypoint({ name: "identities", journal }, async () => [
        await inner("sibling-before"), await outer(), await inner("sibling-after")
      ]);
      const pending = settle(run.invoke(null, { threadId: "same" }));
      await vi.runAllTimersAsync();
      expect(await pending).toEqual({ value: ["sibling-before", ["nested-first", "nested-second"], "sibling-after"] });
      const before = await journal.list();
      await run.invoke(null, { threadId: "same" });
      expect(await journal.list()).toEqual(before);
      expect(innerFn.mock.calls).toEqual([
        ["sibling-before"], ["nested-first"], ["nested-second"], ["sibling-after"]
      ]);
      expect(outerFn).toHaveBeenCalledTimes(retry ? 3 : 1);
      return before.map(({ taskId, epochId, stepId, idempotencyKey, status, result }) => ({
        taskId, epochId, stepId, idempotencyKey, status, result
      })).sort((left, right) => left.stepId.localeCompare(right.stepId));
    }
    expect(await execute(true)).toEqual(await execute(false));
  });

  it.each(["legacy", "retry"] as const)(
    "completes a %s parent while its background child awaits the parent's result",
    async (mode) => {
      const journal = new InMemoryOmegaDurableTaskJournalStore();
      const controller = new AbortController();
      let parentPromise!: Promise<string>;
      let background!: Promise<string>;
      const childFn = vi.fn(async () => `child after ${await parentPromise}`);
      const child = task("child", childFn);
      const parentFn = vi.fn(() => {
        background = child();
        void background.catch(() => {});
        return "parent";
      });
      const parent = mode === "legacy"
        ? task("parent", parentFn)
        : task("parent", parentFn, { retry: policy(2), trace: { record() {} } });
      const run = entrypoint({ name: "parent-dependent-child", journal }, () => {
        parentPromise = parent();
        return parentPromise;
      });
      let outcome: unknown;
      const pending = settle(run.invoke(null, { threadId: "thread", signal: controller.signal }))
        .then((value) => { outcome = value; return value; });
      await vi.runAllTimersAsync();
      const beforeCleanup = outcome;
      // Break the old implementation's cycle so RED fails by assertion, not timeout.
      controller.abort(new Error("test cleanup"));
      await vi.runAllTimersAsync();
      await pending;
      const childOutcome = await settle(background);
      expect(beforeCleanup).toEqual({ value: "parent" });
      expect(childOutcome).toEqual({ value: "child after parent" });
      expect(parentFn).toHaveBeenCalledTimes(1);
      expect(childFn).toHaveBeenCalledTimes(1);
      expect(await journal.list({ stepId: '["parent",0]/["child",0]' }))
        .toMatchObject([{ status: "succeeded", result: "child after parent" }]);
    }
  );

  it.each(["direct", "transitive"] as const)(
    "does not join a %s parent-dependent descendant between failed attempts",
    async (dependency) => {
      const journal = new InMemoryOmegaDurableTaskJournalStore();
      const controller = new AbortController();
      const gate = deferred<null>();
      let parentPromise!: Promise<string>;
      let background!: Promise<string>;
      const dependentFn = vi.fn(async () => {
        await gate.promise;
        return `after ${await parentPromise}`;
      });
      const dependent = task("dependent", dependentFn);
      const childFn = vi.fn(() => dependency === "direct" ? dependentFn() : dependent());
      const child = task("child", childFn);
      let attempts = 0;
      const parentFn = vi.fn(() => {
        background = child();
        void background.catch(() => {});
        if (++attempts === 1) throw new Error("retry parent");
        return "parent";
      });
      const parent = task("parent", parentFn, { retry: policy(2), trace: { record() {} } });
      const run = entrypoint({ name: "retry-parent-dependency", journal }, () => {
        parentPromise = parent();
        return parentPromise;
      });
      let outcome: unknown;
      const pending = settle(run.invoke(null, { threadId: "thread", signal: controller.signal }))
        .then((value) => { outcome = value; return value; });
      await vi.advanceTimersByTimeAsync(100);
      const attemptsBeforeDependency = parentFn.mock.calls.length;
      // The retry must finish even before the child's parent dependency is observable.
      gate.resolve(null);
      await vi.runAllTimersAsync();
      const beforeCleanup = outcome;
      controller.abort(new Error("test cleanup"));
      await vi.runAllTimersAsync();
      await pending;
      const childOutcome = await settle(background);
      expect(attemptsBeforeDependency).toBe(2);
      expect(beforeCleanup).toEqual({ value: "parent" });
      expect(childOutcome).toEqual({ value: "after parent" });
      expect(parentFn).toHaveBeenCalledTimes(2);
      expect(childFn).toHaveBeenCalledTimes(1);
      expect(dependentFn).toHaveBeenCalledTimes(1);
      expect(await journal.list({ status: "started" })).toEqual([]);
    }
  );

  it.each(["Promise.resolve", "async wrapper"] as const)(
    "retries without joining a child awaiting its parent through %s",
    async (adoption) => {
      const journal = new InMemoryOmegaDurableTaskJournalStore();
      const controller = new AbortController();
      let parentPromise!: Promise<string>;
      let background!: Promise<string>;
      const childFn = vi.fn(async () => `child after ${await parentPromise}`);
      const child = task("child", childFn);
      let attempts = 0;
      const parentFn = vi.fn(() => {
        background = child();
        void background.catch(() => {});
        if (++attempts === 1) throw new Error("retry parent");
        return "parent";
      });
      const parent = task("parent", parentFn, { retry: policy(2), trace: { record() {} } });
      const run = entrypoint({ name: "native-parent-dependency", journal }, () => {
        // Adoption outside the child erases any task-promise then tracking there.
        parentPromise = adoption === "Promise.resolve"
          ? Promise.resolve(parent()) : (async () => await parent())();
        return parentPromise;
      });
      let outcome: unknown;
      const pending = settle(run.invoke(null, { threadId: "thread", signal: controller.signal }))
        .then((value) => { outcome = value; return value; });
      await vi.advanceTimersByTimeAsync(100);
      const beforeCleanup = outcome;
      // Bound the baseline's deadlock and report an assertion failure, not a hung suite.
      controller.abort(new Error("test timeout guard"));
      await vi.runAllTimersAsync();
      await pending;
      expect(await settle(background)).toEqual({ value: "child after parent" });
      expect(beforeCleanup).toEqual({ value: "parent" });
      expect(parentFn).toHaveBeenCalledTimes(2);
      expect(childFn).toHaveBeenCalledTimes(1);
      expect(await journal.list({ stepId: '["parent",0]/["child",0]' }))
        .toMatchObject([{ status: "succeeded", result: "child after parent" }]);
    },
    2_000
  );

  it("does not form an implicit retry-join cycle through an ancestor-dependent grandchild", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const controller = new AbortController();
    const gate = deferred<null>();
    let parentPromise!: Promise<string>;
    let childPromise!: Promise<string>;
    let grandchildPromise!: Promise<string>;
    const grandchildFn = vi.fn(async () => { await gate.promise; return parentPromise; });
    const grandchild = task("grandchild", grandchildFn);
    let childAttempts = 0;
    const childFn = vi.fn(() => {
      grandchildPromise = grandchild();
      if (++childAttempts === 1) throw new Error("retry child");
      return "child";
    });
    const child = task("child", childFn, { retry: policy(2), trace: { record() {} } });
    let parentAttempts = 0;
    const parentFn = vi.fn(() => {
      childPromise = child();
      if (++parentAttempts === 1) throw new Error("retry parent");
      return "parent";
    });
    const parent = task("parent", parentFn, { retry: policy(2), trace: { record() {} } });
    const run = entrypoint({ name: "implicit-join-cycle", journal }, () => {
      parentPromise = parent();
      return parentPromise;
    });
    let outcome: unknown;
    const pending = settle(run.invoke(null, { threadId: "thread", signal: controller.signal }))
      .then((value) => { outcome = value; return value; });
    await vi.advanceTimersByTimeAsync(100);
    const attemptsBeforeRelease = [parentFn.mock.calls.length, childFn.mock.calls.length];
    // Observe from outside the task bodies, without adding explicit task dependencies.
    const childOutcome = settle(childPromise);
    const grandchildOutcome = settle(grandchildPromise);
    gate.resolve(null);
    await vi.runAllTimersAsync();
    const beforeCleanup = outcome;
    controller.abort(new Error("test cleanup"));
    await vi.runAllTimersAsync();
    await pending;
    expect(await childOutcome).toEqual({ value: "child" });
    expect(await grandchildOutcome).toEqual({ value: "parent" });
    expect(attemptsBeforeRelease).toEqual([2, 2]);
    expect(beforeCleanup).toEqual({ value: "parent" });
    expect(parentFn).toHaveBeenCalledTimes(2);
    expect(childFn).toHaveBeenCalledTimes(2);
    expect(grandchildFn).toHaveBeenCalledTimes(1);
    expect(await journal.list({ status: "started" })).toEqual([]);
  });

  it("reuses a running sibling across parent attempts and journals its single result", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const save = vi.spyOn(journal, "save");
    const gate = deferred<string>();
    const order: string[] = [];
    let writes = 0;
    const fastFn = vi.fn().mockRejectedValueOnce(new Error("fast failure")).mockResolvedValue("fast");
    const fast = task("fast", fastFn);
    const slowFn = vi.fn(async () => {
      const value = await gate.promise;
      order.push("slow-write");
      return { value, write: ++writes };
    });
    const slow = task("slow", slowFn);
    const parentFn = vi.fn(() => Promise.all([fast(), slow()]));
    const parent = task("parent", parentFn, { retry: policy(2), trace: { record() {} } });
    const run = entrypoint({ name: "running-sibling", journal }, () => parent());
    let savesAtReturn = 0;
    const pending = settle(run.invoke(null, { threadId: "thread" })).then((outcome) => {
      savesAtReturn = save.mock.calls.length;
      order.push("parent-return");
      return outcome;
    });

    await vi.advanceTimersByTimeAsync(100);
    const attemptsBeforeRelease = parentFn.mock.calls.length;
    const slowCallsBeforeRelease = slowFn.mock.calls.length;
    gate.resolve("single result");
    await vi.runAllTimersAsync();
    expect(await pending).toEqual({ value: ["fast", { value: "single result", write: 1 }] });
    expect(attemptsBeforeRelease).toBe(2);
    expect(slowCallsBeforeRelease).toBe(1);
    expect(parentFn).toHaveBeenCalledTimes(2);
    expect(fastFn).toHaveBeenCalledTimes(2);
    expect(slowFn).toHaveBeenCalledTimes(1);
    const slowStepId = '["parent",0]/["slow",0]';
    expect(await journal.list({ stepId: slowStepId })).toMatchObject([
      { status: "succeeded", result: { value: "single result", write: 1 } }
    ]);
    expect(await journal.list({ stepId: slowStepId })).toHaveLength(1);
    expect(save.mock.calls.filter(([record]) => record.stepId === slowStepId)
      .map(([record]) => record.status)).toEqual(["started", "succeeded"]);
    await vi.runAllTimersAsync();
    expect(save).toHaveBeenCalledTimes(savesAtReturn);
    expect(order).toEqual(["slow-write", "parent-return"]);
  });

  it("aborts promptly during backoff without waiting for or cancelling a running descendant", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const controller = new AbortController();
    const reason = new Error("abort with running descendant");
    const gate = deferred<string>();
    const fast = task("fast", vi.fn().mockRejectedValueOnce(new Error("fast failure")).mockResolvedValue("fast"));
    const slowFn = vi.fn(() => gate.promise);
    const slow = task("slow", slowFn);
    const parentFn = vi.fn(() => Promise.all([fast(), slow()]));
    const parent = task("parent", parentFn, {
      retry: { ...policy(2), initialIntervalMs: 60_000, maxIntervalMs: 60_000 }, trace: { record() {} }
    });
    const run = entrypoint({ name: "retry-abort", journal }, () => parent());
    let returned = false;
    const pending = settle(run.invoke(null, { threadId: "thread", signal: controller.signal }))
      .then((outcome) => { returned = true; return outcome; });

    await vi.advanceTimersByTimeAsync(100);
    const attemptsBeforeAbort = parentFn.mock.calls.length;
    const timersBeforeAbort = vi.getTimerCount();
    const returnedBeforeAbort = returned;
    controller.abort(reason);
    await vi.advanceTimersByTimeAsync(0);
    const returnedWhileChildPending = returned;
    const slowRecordsAtAbort = await journal.list({ stepId: '["parent",0]/["slow",0]' });
    // The child owns cancellation: releasing it also cleans up the tests-only baseline.
    gate.resolve("child completed normally");
    await vi.runAllTimersAsync();
    const outcome = await pending;
    expect(attemptsBeforeAbort).toBe(1);
    expect(timersBeforeAbort).toBe(1);
    expect(returnedBeforeAbort).toBe(false);
    expect(returnedWhileChildPending).toBe(true);
    expect(outcome).toEqual({ error: reason });
    if ("error" in outcome) expect(outcome.error).toBe(reason);
    expect(slowRecordsAtAbort).toMatchObject([{ status: "started" }]);
    expect(parentFn).toHaveBeenCalledTimes(1);
    expect(slowFn).toHaveBeenCalledTimes(1);
    expect(await journal.list({ stepId: '["parent",0]' })).toMatchObject([
      { status: "failed", error: reason.message }
    ]);
    expect(await journal.list({ stepId: '["parent",0]/["slow",0]' })).toMatchObject([
      { status: "succeeded", result: "child completed normally" }
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["success", "exhausted", "ineligible"] as const)(
    "leaves grandchildren running under their own records after a parent's final %s outcome",
    async (outcome) => {
      const journal = new InMemoryOmegaDurableTaskJournalStore();
      const save = vi.spyOn(journal, "save");
      const gate = deferred<null>();
      const failure = new Error("parent failure");
      const grandchildFn = vi.fn(async () => {
        await gate.promise;
        throw new Error("grandchild failure");
      });
      const grandchild = task("grandchild", grandchildFn);
      const child = task("child", () => {
        void settle(grandchild());
        return "child";
      });
      const parentFn = vi.fn(() => {
        void settle(child());
        if (outcome !== "success") throw failure;
        return "parent result";
      });
      const parent = task("parent", parentFn, {
        retry: { ...policy(outcome === "exhausted" ? 1 : 2), retryOn: () => false },
        trace: { record() {} }
      });
      const run = entrypoint({ name: "settle-final", journal }, () => parent());
      let returned = false;
      let savesAtReturn = 0;
      const pending = settle(run.invoke(null, { threadId: "thread" })).then((value) => {
        returned = true;
        savesAtReturn = save.mock.calls.length;
        return value;
      });
      await vi.advanceTimersByTimeAsync(100);
      const returnedBeforeRelease = returned;
      const grandchildStepId = '["parent",0]/["child",0]/["grandchild",0]';
      const recordsBeforeRelease = await journal.list({ stepId: grandchildStepId });
      const savesBeforeRelease = save.mock.calls.length;
      gate.resolve(null);
      await vi.runAllTimersAsync();
      expect(await pending).toEqual(outcome === "success" ? { value: "parent result" } : { error: failure });
      expect(returnedBeforeRelease).toBe(true);
      expect(recordsBeforeRelease).toMatchObject([{ status: "started" }]);
      expect(parentFn).toHaveBeenCalledTimes(1);
      expect(grandchildFn).toHaveBeenCalledTimes(1);
      expect(await journal.list({ status: "started" })).toEqual([]);
      expect(save.mock.calls.length).toBeGreaterThan(savesAtReturn);
      expect(save).toHaveBeenCalledTimes(savesBeforeRelease + 1);
      expect(await journal.list({ stepId: grandchildStepId }))
        .toMatchObject([{ status: "failed", error: "grandchild failure" }]);
    }
  );

  it("leaves an uncalled descendant running under its own record between parent attempts", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const gate = deferred<string>();
    const childFn = vi.fn(() => gate.promise);
    const child = task("child", childFn);
    let background!: Promise<string>;
    let attempts = 0;
    const parentFn = vi.fn(() => {
      if (++attempts === 1) {
        background = child();
        void background.catch(() => {});
        throw new Error("retry parent");
      }
      return "parent";
    });
    const parent = task("parent", parentFn, { retry: policy(2), trace: { record() {} } });
    const run = entrypoint({ name: "uncalled-descendant", journal }, () => parent());
    let outcome: unknown;
    const pending = settle(run.invoke(null, { threadId: "thread" }))
      .then((value) => { outcome = value; return value; });
    await vi.advanceTimersByTimeAsync(100);
    const beforeRelease = outcome;
    const childRecordsBeforeRelease = await journal.list({ stepId: '["parent",0]/["child",0]' });
    gate.resolve("child");
    await vi.runAllTimersAsync();
    expect(await pending).toEqual({ value: "parent" });
    expect(beforeRelease).toEqual({ value: "parent" });
    expect(childRecordsBeforeRelease).toMatchObject([{ status: "started" }]);
    expect(await background).toBe("child");
    expect(parentFn).toHaveBeenCalledTimes(2);
    expect(childFn).toHaveBeenCalledTimes(1);
    expect(await journal.list({ stepId: '["parent",0]/["child",0]' }))
      .toMatchObject([{ status: "succeeded", result: "child" }]);
  });

  it("uses initial interval, exponential factor and maximum interval in order", async () => {
    const times: number[] = [];
    const start = Date.now();
    const fn = vi.fn(() => {
      times.push(Date.now() - start);
      if (times.length < 4) throw new Error("transient");
      return "done";
    });
    const { run } = fixture(fn, policy(4));
    const pending = settle(run.invoke(null, { threadId: "thread" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(times).toEqual([0]);
    await vi.advanceTimersByTimeAsync(9);
    expect(times).toEqual([0]);
    await vi.advanceTimersByTimeAsync(1);
    expect(times).toEqual([0, 10]);
    await vi.advanceTimersByTimeAsync(20);
    expect(times).toEqual([0, 10, 30]);
    await vi.advanceTimersByTimeAsync(25);
    expect(await pending).toEqual({ value: "done" });
    expect(times).toEqual([0, 10, 30, 55]);
  });

  it.each([0, 0.25, 0.999])("keeps full jitter within the capped interval at random=%s", async (random) => {
    vi.spyOn(Math, "random").mockReturnValue(random);
    const timer = vi.spyOn(globalThis, "setTimeout");
    const fn = vi.fn().mockRejectedValueOnce(new Error("first"))
      .mockRejectedValueOnce(new Error("second")).mockResolvedValue("done");
    const { run } = fixture(fn, { ...policy(), initialIntervalMs: 100, maxIntervalMs: 150, jitter: true });
    const pending = settle(run.invoke(null, { threadId: "thread" }));
    await vi.runAllTimersAsync();
    expect(await pending).toEqual({ value: "done" });
    const delays = timer.mock.calls.map(([, delay]) => delay);
    expect(delays).toEqual([100 * random, 150 * random]);
    expect(delays[0]).toBeGreaterThanOrEqual(0);
    expect(delays[0]).toBeLessThanOrEqual(100);
    expect(delays[1]).toBeGreaterThanOrEqual(0);
    expect(delays[1]).toBeLessThanOrEqual(150);
  });

  it("caps the initial interval and clamps multiplication overflow before scheduling", async () => {
    const timer = vi.spyOn(globalThis, "setTimeout");
    const fn = vi.fn().mockRejectedValueOnce(new Error("first"))
      .mockRejectedValueOnce(new Error("second")).mockResolvedValue("done");
    const { run } = fixture(fn, {
      ...policy(), initialIntervalMs: 100, maxIntervalMs: 5, backoffFactor: Number.MAX_VALUE
    });
    const pending = settle(run.invoke(null, { threadId: "thread" }));
    await vi.runAllTimersAsync();
    expect(await pending).toEqual({ value: "done" });
    expect(timer.mock.calls.map(([, delay]) => delay)).toEqual([5, 5]);
  });

  it("captures validated policy values at definition rather than trusting later mutation", async () => {
    const retry = policy(2);
    const fn = vi.fn().mockRejectedValueOnce(new Error("once")).mockResolvedValue("done");
    const { run } = fixture(fn, retry);
    retry.maxAttempts = 1;
    retry.initialIntervalMs = NaN;
    const pending = settle(run.invoke(null, { threadId: "thread" }));
    await vi.runAllTimersAsync();
    expect(await pending).toEqual({ value: "done" });
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("reads task options and retry fields through their own descriptors, not Proxy get answers", async () => {
    const get = vi.fn(() => undefined);
    const retry = new Proxy(policy(2), { get });
    const fn = vi.fn().mockRejectedValueOnce(new Error("transient")).mockResolvedValue("done");
    const options = new Proxy({ retry, trace: { record() {} } }, { get });
    const work = task("work", fn, options);
    const run = entrypoint({ name: "own-options" }, () => work());
    const pending = settle(run.invoke(null, { threadId: "thread" }));
    await vi.runAllTimersAsync();
    expect(await pending).toEqual({ value: "done" });
    expect(get).not.toHaveBeenCalled();
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("reads policy getters once and defaults omitted intervals, factor and jitter", async () => {
    const maxAttempts = vi.fn(() => 3);
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const timer = vi.spyOn(globalThis, "setTimeout");
    const fn = vi.fn().mockRejectedValueOnce(new Error("first"))
      .mockRejectedValueOnce(new Error("second")).mockResolvedValue("done");
    const { run } = fixture(fn, { get maxAttempts() { return maxAttempts(); } });
    const pending = settle(run.invoke(null, { threadId: "thread" }));
    await vi.runAllTimersAsync();
    expect(await pending).toEqual({ value: "done" });
    expect(maxAttempts).toHaveBeenCalledTimes(1);
    expect(timer.mock.calls.map(([, delay]) => delay)).toEqual([250, 500]);
  });

  it("traces error classes without copying mutable error names, messages, stacks or thrown values", async () => {
    const error = new TypeError("message-value");
    error.name = "name-value";
    error.stack = "stack-value";
    const fn = vi.fn().mockRejectedValueOnce(error).mockRejectedValueOnce("thrown-value").mockResolvedValue("done");
    const { run, events } = fixture(fn, policy());
    const pending = settle(run.invoke(null, { threadId: "thread" }));
    await vi.runAllTimersAsync();
    expect(await pending).toEqual({ value: "done" });
    expect(events.map(({ data }) => data)).toEqual([
      { attempt: 1, errorClass: "TypeError" }, { attempt: 2, errorClass: "UnknownError" }
    ]);
    expect(JSON.stringify(events)).not.toContain("-value");
  });

  it("does not let trace sink failures replace the task result or retry decision", async () => {
    const fn = vi.fn().mockRejectedValueOnce(new Error("transient")).mockResolvedValue("done");
    const record = vi.fn(async () => { throw new Error("trace failed"); });
    const work = task("work", fn, { retry: policy(), trace: { record } });
    const run = entrypoint({ name: "trace-failure" }, () => work());
    const pending = settle(run.invoke(null, { threadId: "thread" }));
    await vi.runAllTimersAsync();
    expect(await pending).toEqual({ value: "done" });
    expect(record).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["missing maxAttempts", {}],
    ["zero attempts", { maxAttempts: 0 }],
    ["negative attempts", { maxAttempts: -1 }],
    ["fractional attempts", { maxAttempts: 1.5 }],
    ["over ten attempts", { maxAttempts: 11 }],
    ["infinite attempts", { maxAttempts: Infinity }],
    ["NaN attempts", { maxAttempts: NaN }],
    ["string attempts", { maxAttempts: "3" }],
    ["null attempts", { maxAttempts: null }],
    ["negative initial interval", { maxAttempts: 3, initialIntervalMs: -1 }],
    ["infinite initial interval", { maxAttempts: 3, initialIntervalMs: Infinity }],
    ["NaN initial interval", { maxAttempts: 3, initialIntervalMs: NaN }],
    ["null initial interval", { maxAttempts: 3, initialIntervalMs: null }],
    ["oversized initial interval", { maxAttempts: 3, initialIntervalMs: 2 ** 31 }],
    ["negative factor", { maxAttempts: 3, backoffFactor: -1 }],
    ["subunit factor", { maxAttempts: 3, backoffFactor: 0.5 }],
    ["infinite factor", { maxAttempts: 3, backoffFactor: Infinity }],
    ["NaN factor", { maxAttempts: 3, backoffFactor: NaN }],
    ["negative maximum interval", { maxAttempts: 3, maxIntervalMs: -1 }],
    ["infinite maximum interval", { maxAttempts: 3, maxIntervalMs: Infinity }],
    ["NaN maximum interval", { maxAttempts: 3, maxIntervalMs: NaN }],
    ["oversized maximum interval", { maxAttempts: 3, maxIntervalMs: 2 ** 31 }],
    ["nonboolean jitter", { maxAttempts: 3, jitter: "yes" }],
    ["nonfunction retryOn", { maxAttempts: 3, retryOn: true }],
    ["null retryOn", { maxAttempts: 3, retryOn: null }],
    ["null policy", null],
    ["array policy", []],
    ["primitive policy", 3]
  ])("rejects %s with a TypeError at task definition", (_label, invalid) => {
    const fn = vi.fn(() => "not called");
    expect(() => task("invalid", fn, { retry: invalid as RetryPolicy })).toThrow(TypeError);
    expect(fn).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("accepts the upper attempt bound and zero intervals", async () => {
    let attempts = 0;
    const fn = vi.fn(() => { if (++attempts < 10) throw new Error("transient"); return "done"; });
    const { run } = fixture(fn, { maxAttempts: 10, initialIntervalMs: 0, maxIntervalMs: 0, jitter: false });
    const pending = settle(run.invoke(null, { threadId: "thread" }));
    await vi.runAllTimersAsync();
    expect(await pending).toEqual({ value: "done" });
    expect(fn).toHaveBeenCalledTimes(10);
  });

  it("preserves byte-identical journal and trace output without a retry option", async () => {
    const failure = new Error("legacy failure");
    const fn = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue({ value: 42 });
    const { run, journal, events } = fixture(fn);
    await expect(run.invoke(null, { threadId: "thread" })).rejects.toBe(failure);
    await expect(run.invoke(null, { threadId: "thread" })).resolves.toEqual({ value: 42 });
    const expected = new InMemoryOmegaDurableTaskJournalStore();
    const step = { taskId: "retry-test", epochId: "thread", stepId: '["work",0]', stepKind: "activity" as const };
    for (const attempt of [0, 1]) {
      const record = {
        ...step, idempotencyKey: JSON.stringify(["functional", step.taskId, step.epochId, step.stepId, attempt])
      };
      await expected.save(createOmegaDurableTaskJournalRecord({ ...record, status: "started" }));
      await expected.save(createOmegaDurableTaskJournalRecord(attempt === 0
        ? { ...record, status: "failed", error: "legacy failure" }
        : { ...record, status: "succeeded", result: { value: 42 } }));
    }
    expect(JSON.stringify(await journal.list())).toBe(JSON.stringify(await expected.list()));
    expect(JSON.stringify(events)).toBe("[]");
    expect(fn).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("functional task retry with interrupts", () => {
  it("stops retrying when a detached child interrupts during backoff and is still unwinding", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const save = vi.spyOn(journal, "save");
    const askGate = deferred<null>();
    const cleanupGate = deferred<null>();
    const failure = new Error("fast failure");
    const fastFn = vi.fn().mockRejectedValueOnce(failure).mockRejectedValueOnce(failure).mockResolvedValue("fast");
    const fast = task("fast", fastFn);
    const afterInterrupt = vi.fn();
    const askFn = vi.fn(async () => {
      await askGate.promise;
      try {
        const answer = interrupt("Approve during backoff?");
        afterInterrupt();
        return answer;
      } finally {
        await cleanupGate.promise;
      }
    });
    const ask = task("ask", askFn);
    const retryOn = vi.fn(() => true);
    const record = vi.fn();
    const parentFn = vi.fn(async () => {
      void ask();
      return await fast();
    });
    const parent = task("parent", parentFn, { retry: { ...policy(2), retryOn }, trace: { record } });
    let parentSettled = false;
    const run = entrypoint({ name: "unwinding-backoff-interrupt", journal }, () => {
      const pending = parent();
      void settle(pending).then(() => { parentSettled = true; });
      return pending;
    });
    let returned = false;
    const pending = settle(run.invoke(null, { threadId: "thread" })).then((outcome) => {
      returned = true;
      return outcome;
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(parentFn).toHaveBeenCalledTimes(1);
    expect(fastFn).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);
    askGate.resolve(null);
    await vi.advanceTimersByTimeAsync(11);
    const callsBeforeCleanup = [parentFn.mock.calls.length, fastFn.mock.calls.length, askFn.mock.calls.length];
    const parentSettledBeforeCleanup = parentSettled;
    const returnedBeforeCleanup = returned;
    const parentRecordsBeforeCleanup = await journal.list({ stepId: '["parent",0]' });
    // Release the descendant even on RED so failure is an assertion, not a hanging invoke.
    cleanupGate.resolve(null);
    await vi.runAllTimersAsync();
    const outcome = await pending;
    expect(callsBeforeCleanup).toEqual([1, 1, 1]);
    expect(parentSettledBeforeCleanup).toBe(true);
    expect(returnedBeforeCleanup).toBe(false);
    expect(parentRecordsBeforeCleanup).toMatchObject([{ status: "started" }]);
    expect(parentRecordsBeforeCleanup).toHaveLength(1);
    expect(outcome).toEqual({ value: {
      status: "suspended", interrupts: [{ id: expect.any(String), payload: "Approve during backoff?" }]
    } });
    expect(save.mock.calls.filter(([entry]) => entry.stepId === '["parent",0]')
      .map(([entry]) => entry.status)).toEqual(["started"]);
    expect(afterInterrupt).not.toHaveBeenCalled();
    expect(retryOn.mock.calls).toEqual([[failure]]);
    expect(record).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    const resumed = settle(run.invoke(null, { threadId: "thread", resume: "approved" }));
    await vi.runAllTimersAsync();
    expect(await resumed).toEqual({ value: "fast" });
    expect(parentFn).toHaveBeenCalledTimes(3);
    expect(fastFn).toHaveBeenCalledTimes(3);
    expect(askFn).toHaveBeenCalledTimes(2);
    expect(afterInterrupt).toHaveBeenCalledTimes(1);
    expect(retryOn.mock.calls).toEqual([[failure], [failure]]);
    expect(record).toHaveBeenCalledTimes(2);
    expect(await journal.list({ stepId: '["parent",0]/["ask",0]', status: "succeeded" }))
      .toMatchObject([{ result: "approved" }]);
    await expect(run.invoke(null, { threadId: "thread" })).resolves.toBe("fast");
    expect(parentFn).toHaveBeenCalledTimes(3);
    expect(fastFn).toHaveBeenCalledTimes(3);
    expect(askFn).toHaveBeenCalledTimes(2);
  });

  it.each(["exhausted", "ineligible"] as const)(
    "does not commit an %s failure while a detached child interrupt is still unwinding",
    async (terminal) => {
      const journal = new InMemoryOmegaDurableTaskJournalStore();
      const save = vi.spyOn(journal, "save");
      const askGate = deferred<null>();
      const cleanupGate = deferred<null>();
      const fastGate = deferred<null>();
      const askFn = vi.fn(async () => {
        await askGate.promise;
        try {
          return interrupt("Approve before failure?");
        } finally {
          await cleanupGate.promise;
        }
      });
      const ask = task("ask", askFn);
      const retryOn = vi.fn(() => false);
      const record = vi.fn();
      const parentFn = vi.fn(async () => {
        void ask();
        await fastGate.promise;
        throw new Error("parent failed while child unwinds");
      });
      const parent = task("parent", parentFn, {
        retry: { ...policy(terminal === "exhausted" ? 1 : 2), retryOn }, trace: { record }
      });
      const run = entrypoint({ name: "unwinding-terminal-interrupt", journal }, () => parent());
      const pending = settle(run.invoke(null, { threadId: "thread" }));
      await vi.advanceTimersByTimeAsync(0);
      askGate.resolve(null);
      await vi.advanceTimersByTimeAsync(0);
      fastGate.resolve(null);
      await vi.advanceTimersByTimeAsync(0);
      const parentRecordsBeforeCleanup = await journal.list({ stepId: '["parent",0]' });
      cleanupGate.resolve(null);
      await vi.runAllTimersAsync();
      const outcome = await pending;
      expect(parentRecordsBeforeCleanup).toMatchObject([{ status: "started" }]);
      expect(outcome).toEqual({ value: {
        status: "suspended", interrupts: [{ id: expect.any(String), payload: "Approve before failure?" }]
      } });
      expect(save.mock.calls.filter(([entry]) => entry.stepId === '["parent",0]')
        .map(([entry]) => entry.status)).toEqual(["started"]);
      expect(parentFn).toHaveBeenCalledTimes(1);
      expect(askFn).toHaveBeenCalledTimes(1);
      expect(retryOn).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    }
  );

  it.each(["settled", "still unwinding"] as const)(
    "does not commit a retrying parent while its reused detached child is suspended and %s",
    async (childState) => {
      const journal = new InMemoryOmegaDurableTaskJournalStore();
      const save = vi.spyOn(journal, "save");
      const askGate = deferred<null>();
      const unwindGate = deferred<null>();
      const fastGate = deferred<string>();
      const failure = new Error("retry fast child");
      const fastFn = vi.fn().mockRejectedValueOnce(failure).mockImplementation(() => fastGate.promise);
      const fast = task("fast", fastFn);
      const afterInterrupt = vi.fn();
      const askFn = vi.fn(async () => {
        await askGate.promise;
        try {
          const answer = interrupt("Approve detached child?");
          afterInterrupt();
          return answer;
        } finally {
          if (childState === "still unwinding") await unwindGate.promise;
        }
      });
      const ask = task("ask", askFn);
      const retryOn = vi.fn(() => true);
      const record = vi.fn();
      const parentFn = vi.fn(async () => {
        void ask();
        return await fast();
      });
      const parent = task("parent", parentFn, { retry: { ...policy(3), retryOn }, trace: { record } });
      const run = entrypoint({ name: "detached-retry-interrupt", journal }, () => parent());
      const pending = settle(run.invoke(null, { threadId: "thread" }));

      await vi.advanceTimersByTimeAsync(10);
      expect(parentFn).toHaveBeenCalledTimes(2);
      expect(fastFn).toHaveBeenCalledTimes(2);
      expect(askFn).toHaveBeenCalledTimes(1);
      askGate.resolve(null);
      await vi.advanceTimersByTimeAsync(0);
      fastGate.resolve("fast");
      await vi.advanceTimersByTimeAsync(0);
      const parentRecordsBeforeUnwind = await journal.list({ stepId: '["parent",0]' });
      // The still-unwinding variant suspends the original scope before its identity cache updates.
      unwindGate.resolve(null);
      await vi.runAllTimersAsync();
      expect(await pending).toEqual({ value: {
        status: "suspended", interrupts: [{ id: expect.any(String), payload: "Approve detached child?" }]
      } });
      expect(parentRecordsBeforeUnwind).toMatchObject([{ status: "started" }]);
      expect(await journal.list({ stepId: '["parent",0]' })).toMatchObject([{ status: "started" }]);
      expect(save.mock.calls.filter(([entry]) => entry.stepId === '["parent",0]')
        .map(([entry]) => entry.status)).toEqual(["started"]);
      expect(parentFn).toHaveBeenCalledTimes(2);
      expect(askFn).toHaveBeenCalledTimes(1);
      expect(afterInterrupt).not.toHaveBeenCalled();
      expect(retryOn.mock.calls).toEqual([[failure]]);
      expect(record).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);

      await expect(run.invoke(null, { threadId: "thread", resume: "approved" })).resolves.toBe("fast");
      await vi.runAllTimersAsync();
      expect(afterInterrupt).toHaveBeenCalledTimes(1);
      expect(askFn).toHaveBeenCalledTimes(2);
      expect(parentFn).toHaveBeenCalledTimes(3);
      expect(fastFn).toHaveBeenCalledTimes(2);
      expect(await journal.list({ stepId: '["parent",0]/["ask",0]', status: "succeeded" }))
        .toMatchObject([{ result: "approved" }]);
      expect(await journal.list({ stepId: '["parent",0]', status: "succeeded" }))
        .toMatchObject([{ result: "fast" }]);
      await expect(run.invoke(null, { threadId: "thread" })).resolves.toBe("fast");
      expect(afterInterrupt).toHaveBeenCalledTimes(1);
      expect(parentFn).toHaveBeenCalledTimes(3);
      expect(retryOn.mock.calls).toEqual([[failure]]);
      expect(record).toHaveBeenCalledTimes(1);
    }
  );

  it.each(["during backoff", "after in-flight reuse", "after suspension settles before reuse"] as const)(
    "suspends once when a gated child interrupts %s without retrying the interruption",
    async (timing) => {
      const journal = new InMemoryOmegaDurableTaskJournalStore();
      const save = vi.spyOn(journal, "save");
      const gate = deferred<null>();
      const fastGate = deferred<string>();
      const failure = new Error("fast failure");
      const fastFn = vi.fn().mockRejectedValueOnce(failure).mockImplementation(() =>
        timing === "after suspension settles before reuse" ? fastGate.promise : Promise.resolve("fast")
      );
      const fast = task("fast", fastFn);
      const askFn = vi.fn(async () => {
        await gate.promise;
        return interrupt("Approve gated child?");
      });
      const ask = task("ask", askFn);
      const retryOn = vi.fn(() => true);
      const record = vi.fn();
      let attempts = 0;
      const parentFn = vi.fn(async () => {
        const fastResult = fast();
        if (++attempts > 1 && timing === "after suspension settles before reuse") {
          return [await fastResult, await ask()];
        }
        return Promise.all([fastResult, ask()]);
      });
      const parent = task("parent", parentFn, { retry: { ...policy(3), retryOn }, trace: { record } });
      const run = entrypoint({ name: "gated-retry-interrupt", journal }, () => parent());
      let outcome: unknown;
      const pending = settle(run.invoke(null, { threadId: "thread" }))
        .then((value) => { outcome = value; return value; });
      await vi.advanceTimersByTimeAsync(timing === "during backoff" ? 0 : 10);
      const attemptsBeforeInterrupt = parentFn.mock.calls.length;
      gate.resolve(null);
      if (timing === "after suspension settles before reuse") {
        // Let the old ask promise leave inFlight before the retry reaches ask().
        await vi.advanceTimersByTimeAsync(0);
        fastGate.resolve("fast");
      }
      await vi.runAllTimersAsync();
      expect(outcome).toEqual({ value: {
        status: "suspended", interrupts: [{ id: expect.any(String), payload: "Approve gated child?" }]
      } });
      await pending;
      const expectedAttempts = timing === "during backoff" ? 1 : 2;
      expect(attemptsBeforeInterrupt).toBe(expectedAttempts);
      expect(parentFn).toHaveBeenCalledTimes(expectedAttempts);
      expect(askFn).toHaveBeenCalledTimes(1);
      expect(retryOn.mock.calls).toEqual([[failure]]);
      expect(record).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
      const askStepId = '["parent",0]/["ask",0]';
      expect(save.mock.calls.filter(([entry]) => entry.stepId === askStepId)
        .map(([entry]) => entry.status)).toEqual(["started"]);
      expect(await journal.list({ stepId: '["parent",0]' })).toMatchObject([{ status: "started" }]);

      await expect(run.invoke(null, { threadId: "thread", resume: "approved" }))
        .resolves.toEqual(["fast", "approved"]);
      await expect(run.invoke(null, { threadId: "thread" })).resolves.toEqual(["fast", "approved"]);
      expect(parentFn).toHaveBeenCalledTimes(expectedAttempts + 1);
      expect(askFn).toHaveBeenCalledTimes(2);
      expect(fastFn).toHaveBeenCalledTimes(2);
      expect(retryOn.mock.calls).toEqual([[failure]]);
      expect(record).toHaveBeenCalledTimes(1);
      expect(await journal.list({ stepId: askStepId, status: "succeeded" }))
        .toMatchObject([{ result: "approved" }]);
    }
  );

  it("suspends a retry-enabled task without consuming an attempt and completes with its resume answer", async () => {
    const retryOn = vi.fn(() => true);
    const fn = vi.fn(() => interrupt("Approve task?"));
    const { run, journal, save, events } = fixture(fn, { ...policy(2), retryOn });
    let returned = false;
    const pending = settle(run.invoke(null, { threadId: "thread" })).then((outcome) => {
      returned = true;
      return outcome;
    });
    await vi.runAllTimersAsync();
    expect(returned).toBe(true);
    expect(await pending).toEqual({ value: {
      status: "suspended", interrupts: [{ id: expect.any(String), payload: "Approve task?" }]
    } });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(retryOn).not.toHaveBeenCalled();
    expect(events).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    expect(save.mock.calls.filter(([record]) => record.stepKind === "activity")
      .map(([record]) => record.status)).toEqual(["started"]);
    expect(await journal.list({ status: "failed" })).toEqual([]);

    await expect(run.invoke(null, { threadId: "thread", resume: "approved" })).resolves.toBe("approved");
    await expect(run.invoke(null, { threadId: "thread" })).resolves.toBe("approved");
    expect(fn).toHaveBeenCalledTimes(2);
    expect(retryOn).not.toHaveBeenCalled();
    expect(events).toEqual([]);
    expect(await journal.list({ status: "failed" })).toEqual([]);
    expect(await journal.list({ stepKind: "activity", status: "succeeded" }))
      .toMatchObject([{ result: "approved" }]);
  });

  it("suspends a retry-enabled parent when its child interrupts without retrying or hanging in descendant settling", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const retryOn = vi.fn(() => true);
    const record = vi.fn();
    const childFn = vi.fn(() => interrupt("Approve child?"));
    const child = task("child", childFn);
    const parentFn = vi.fn(async () => await child().then((answer) => answer));
    const parent = task("parent", parentFn, { retry: { ...policy(2), retryOn }, trace: { record } });
    const run = entrypoint({ name: "retry-interrupt-parent", journal }, () => parent());
    let returned = false;
    const pending = settle(run.invoke(null, { threadId: "thread" })).then((outcome) => {
      returned = true;
      return outcome;
    });
    await vi.runAllTimersAsync();
    expect(returned).toBe(true);
    expect(await pending).toEqual({ value: {
      status: "suspended", interrupts: [{ id: expect.any(String), payload: "Approve child?" }]
    } });
    expect(parentFn).toHaveBeenCalledTimes(1);
    expect(childFn).toHaveBeenCalledTimes(1);
    expect(retryOn).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(await journal.list({ status: "failed" })).toEqual([]);
    expect(await journal.list({ stepKind: "activity", status: "succeeded" })).toEqual([]);
    expect(await journal.list({ stepKind: "activity", status: "started" })).toHaveLength(2);

    await expect(run.invoke(null, { threadId: "thread", resume: "child approved" })).resolves.toBe("child approved");
    await expect(run.invoke(null, { threadId: "thread" })).resolves.toBe("child approved");
    expect(parentFn).toHaveBeenCalledTimes(2);
    expect(childFn).toHaveBeenCalledTimes(2);
    expect(retryOn).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
    expect(await journal.list({ status: "failed" })).toEqual([]);
    expect(await journal.list({ stepKind: "activity", status: "succeeded" })).toHaveLength(2);
  });
});
