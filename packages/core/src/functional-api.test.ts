import { describe, expect, it, vi } from "vitest";
import * as core from "./index.js";
import { InMemoryOmegaDurableTaskJournalStore, type OmegaDurableTaskJournalStore } from "./durable-task-journal-store.js";

// A namespace import keeps every RED test runnable before these barrel exports exist.
type InvokeContext = { threadId: string; signal?: AbortSignal };
const { task, entrypoint } = core as typeof core & {
  task<Args extends unknown[], Result>(name: string, fn: (...args: Args) => Result | Promise<Result>): (...args: Args) => Promise<Result>;
  entrypoint<Input, Result>(
    options: { name: string; journal?: OmegaDurableTaskJournalStore },
    fn: (input: Input, context: InvokeContext) => Result | Promise<Result>
  ): { invoke(input: Input, context: InvokeContext): Promise<Result> };
};

describe("functional API", () => {
  it("runs a task once inside an entrypoint and returns its JSON value", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const fn = vi.fn((left: number, right: number) => ({ sum: left + right, values: [null, true, "ok"] }));
    const add = task("add", fn);
    const controller = new AbortController();
    const run = entrypoint({ name: "calculator", journal }, async (input: number, context) => {
      expect(context).toEqual({ threadId: "first", signal: controller.signal });
      return add(input, 2);
    });

    await expect(run.invoke(3, { threadId: "first", signal: controller.signal }))
      .resolves.toEqual({ sum: 5, values: [null, true, "ok"] });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledWith(3, 2);
    expect(await journal.list()).toMatchObject([{
      taskId: "calculator", epochId: "first", stepKind: "activity", status: "succeeded",
      result: { sum: 5, values: [null, true, "ok"] }
    }]);
  });

  it("replays completed tasks after a later failure and reruns only failed and later work", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const firstFn = vi.fn((input: number) => input + 1);
    const middleFn = vi.fn()
      .mockRejectedValueOnce(new Error("later failure"))
      .mockResolvedValue(10);
    const lastFn = vi.fn((input: number) => input * 2);
    const first = task("first", firstFn);
    const middle = task("middle", middleFn);
    const last = task("last", lastFn);
    const body = vi.fn(async (input: number) => last(await first(input) + await middle()));
    const run = entrypoint({ name: "recovery", journal }, body);

    await expect(run.invoke(2, { threadId: "retry" })).rejects.toThrow("later failure");
    expect(firstFn).toHaveBeenCalledTimes(1);
    expect(middleFn).toHaveBeenCalledTimes(1);
    expect(lastFn).not.toHaveBeenCalled();
    await expect(run.invoke(2, { threadId: "retry" })).resolves.toBe(26);
    await expect(run.invoke(2, { threadId: "retry" })).resolves.toBe(26);
    expect(body).toHaveBeenCalledTimes(3);
    expect(firstFn).toHaveBeenCalledTimes(1);
    expect(middleFn).toHaveBeenCalledTimes(2);
    expect(lastFn).toHaveBeenCalledTimes(1);
    expect(await journal.list({ status: "failed" })).toHaveLength(1);
    expect(await journal.list({ status: "succeeded" })).toHaveLength(3);
  });

  it("does not reuse task results for a different threadId", async () => {
    const fn = vi.fn((input: number) => input * 3);
    const triple = task("triple", fn);
    const run = entrypoint({ name: "isolated" }, (input: number) => triple(input));

    await expect(run.invoke(2, { threadId: "a" })).resolves.toBe(6);
    await expect(run.invoke(4, { threadId: "b" })).resolves.toBe(12);
    await expect(run.invoke(2, { threadId: "a" })).resolves.toBe(6);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("gives repeated task calls distinct deterministic keys in call order", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const fn = vi.fn((value: string) => value);
    const pick = task("pick", fn);
    const unrelated = task("other", () => null);
    const run = entrypoint({ name: "ordered", journal }, async () => {
      const first = await pick("first");
      await unrelated();
      return [first, await pick("second")];
    });

    await expect(run.invoke(null, { threadId: "order" })).resolves.toEqual(["first", "second"]);
    const before = await journal.list();
    expect(new Set(before.map((row) => row.idempotencyKey)).size).toBe(3);
    expect(before.filter((row) => row.result !== null).map((row) => JSON.parse(row.stepId)))
      .toEqual([["pick", 0], ["pick", 1]]);
    await expect(run.invoke(null, { threadId: "order" })).resolves.toEqual(["first", "second"]);
    expect(fn.mock.calls).toEqual([["first"], ["second"]]);
    expect(await journal.list()).toEqual(before);
  });

  it("records a task error as failed and rethrows it before retrying the task", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const failure = new Error("try again");
    const fn = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue("recovered");
    const flaky = task("flaky", fn);
    const run = entrypoint({ name: "failure", journal }, () => flaky());

    await expect(run.invoke(null, { threadId: "retry" })).rejects.toBe(failure);
    const failed = await journal.list({ status: "failed" });
    expect(failed).toMatchObject([{ error: "try again", taskId: "failure", epochId: "retry" }]);
    await expect(run.invoke(null, { threadId: "retry" })).resolves.toBe("recovered");
    const completed = await journal.list({ status: "succeeded" });
    expect(completed).toHaveLength(1);
    expect(completed[0]?.stepId).toBe(failed[0]?.stepId);
    expect(completed[0]?.idempotencyKey).not.toBe(failed[0]?.idempotencyKey);
    expect(await journal.list({ status: "failed" })).toEqual(failed);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("rejects non-JSON task results with a clear TypeError and a failed record", async () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const invalid = [
      undefined, () => 1, Symbol("value"), 1n, NaN, Infinity,
      { nested: undefined }, [undefined], new Array(1), cycle,
      new Date("2026-01-01"), new Map([["key", "value"]]), { [Symbol("key")]: true }
    ];
    for (const [index, value] of invalid.entries()) {
      const journal = new InMemoryOmegaDurableTaskJournalStore();
      const invalidTask = task("invalid", () => value);
      const run = entrypoint({ name: "json", journal }, () => invalidTask());
      const invocation = run.invoke(null, { threadId: String(index) });
      await expect(invocation).rejects.toBeInstanceOf(TypeError);
      await expect(invocation).rejects.toThrow(/JSON/);
      expect(await journal.list({ status: "failed" })).toHaveLength(1);
      expect(await journal.list({ status: "succeeded" })).toHaveLength(0);
    }
  });

  it("calls its function directly outside an entrypoint without JSON restrictions", async () => {
    const value = new Map([["key", "value"]]);
    const fn = vi.fn((prefix: string, count: number) => ({ prefix, count, value }));
    const plain = task("plain", fn);
    await expect(plain("a", 2)).resolves.toEqual({ prefix: "a", count: 2, value });
    await plain("a", 2);
    expect(fn).toHaveBeenCalledTimes(2);
    const failure = new Error("outside");
    await expect(task("throw", () => { throw failure; })()).rejects.toBe(failure);
  });

  it("stops an aborted invoke before the next task call including a cached call", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const controller = new AbortController();
    const failure = new Error("cancelled");
    const firstFn = vi.fn(() => "first");
    const nextFn = vi.fn(() => "next");
    const first = task("first", firstFn);
    const next = task("next", nextFn);
    let abort = false;
    const run = entrypoint({ name: "abort", journal }, async () => {
      await first();
      if (abort) controller.abort(failure);
      return next();
    });

    await expect(run.invoke(null, { threadId: "cached" })).resolves.toBe("next");
    abort = true;
    await expect(run.invoke(null, { threadId: "cached", signal: controller.signal })).rejects.toBe(failure);
    expect(firstFn).toHaveBeenCalledTimes(1);
    expect(nextFn).toHaveBeenCalledTimes(1);
    const freshController = new AbortController();
    const uncalled = vi.fn(() => "unexpected");
    const nextFresh = task("next", uncalled);
    const fresh = entrypoint({ name: "fresh-abort", journal }, async () => {
      await first();
      freshController.abort(failure);
      return nextFresh();
    });
    await expect(fresh.invoke(null, { threadId: "fresh", signal: freshController.signal })).rejects.toBe(failure);
    expect(uncalled).not.toHaveBeenCalled();
    expect(await journal.list({ taskId: "fresh-abort" })).toHaveLength(1);
  });

  it("reuses persisted completed tasks across entrypoint instances after a body failure", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const fn = vi.fn(() => 42);
    const saved = task("saved", fn);
    const first = entrypoint({ name: "persisted", journal }, async () => {
      await saved();
      throw new Error("body failed");
    });
    await expect(first.invoke(null, { threadId: "persisted-thread" })).rejects.toThrow("body failed");
    const second = entrypoint({ name: "persisted", journal }, () => saved());
    await expect(second.invoke(null, { threadId: "persisted-thread" })).resolves.toBe(42);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("isolates concurrently invoked thread contexts across asynchronous work", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const fn = vi.fn(async (value: string) => { await Promise.resolve(); return value; });
    const shared = task("shared", fn);
    const run = entrypoint({ name: "parallel", journal }, async (input: string) => {
      await Promise.resolve();
      return [await shared(input), await shared(`${input}-second`)];
    });
    await expect(Promise.all([
      run.invoke("a", { threadId: "a" }), run.invoke("b", { threadId: "b" })
    ])).resolves.toEqual([["a", "a-second"], ["b", "b-second"]]);
    expect(fn).toHaveBeenCalledTimes(4);
    expect((await journal.list({ epochId: "a" })).map((row) => row.result)).toEqual(["a", "a-second"]);
    expect((await journal.list({ epochId: "b" })).map((row) => row.result)).toEqual(["b", "b-second"]);
  });

  it("rejects an already aborted invoke before executing its entrypoint body", async () => {
    const controller = new AbortController();
    const failure = new Error("already cancelled");
    controller.abort(failure);
    const body = vi.fn(() => "not run");
    const run = entrypoint({ name: "pre-aborted" }, body);
    await expect(run.invoke(null, { threadId: "abort", signal: controller.signal })).rejects.toBe(failure);
    expect(body).not.toHaveBeenCalled();
  });

  it("keeps completed JSON snapshots unchanged when returned objects are mutated", async () => {
    const fn = vi.fn(() => ({ nested: { value: 1 } }));
    const snapshot = task("snapshot", fn);
    const run = entrypoint({ name: "snapshot" }, () => snapshot());
    const first = await run.invoke(null, { threadId: "snapshot" });
    first.nested.value = 2;
    const second = await run.invoke(null, { threadId: "snapshot" });
    expect(second.nested.value).toBe(1);
    second.nested.value = 3;
    await expect(run.invoke(null, { threadId: "snapshot" })).resolves.toEqual({ nested: { value: 1 } });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("isolates entrypoint names sharing a journal and threadId", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const fn = vi.fn((value: string) => value);
    const shared = task("shared", fn);
    const first = entrypoint({ name: "first", journal }, () => shared("a"));
    const second = entrypoint({ name: "second", journal }, () => shared("b"));
    await expect(first.invoke(null, { threadId: "same" })).resolves.toBe("a");
    await expect(second.invoke(null, { threadId: "same" })).resolves.toBe("b");
    expect(fn).toHaveBeenCalledTimes(2);
  });
});

describe("functional API nested task replay", () => {
  it("a replayed parent task does not shift the keys of later calls to its nested task", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const innerFn = vi.fn((value: number) => value);
    const inner = task("inner", innerFn);
    const outerFn = vi.fn(() => inner(1));
    const outer = task("outer", outerFn);
    let fail = true;
    const run = entrypoint({ name: "nested-replay", journal }, async () => {
      const result = [await outer(), await inner(2)];
      if (fail) {
        fail = false;
        throw new Error("later failure");
      }
      return result;
    });

    await expect(run.invoke(null, { threadId: "retry" })).rejects.toThrow("later failure");
    const before = await journal.list();
    await expect(run.invoke(null, { threadId: "retry" })).resolves.toEqual([1, 2]);
    await expect(run.invoke(null, { threadId: "retry" })).resolves.toEqual([1, 2]);
    expect(outerFn).toHaveBeenCalledTimes(1);
    expect(innerFn.mock.calls).toEqual([[1], [2]]);
    expect(await journal.list({ stepId: JSON.stringify(["inner", 0]) }))
      .toMatchObject([{ status: "succeeded", result: 2 }]);
    expect(await journal.list()).toEqual(before);
  });

  it("nested task keys are scoped under their parent and replay on retry", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const innerFn = vi.fn(async (value: string) => {
      await Promise.resolve();
      return value;
    });
    const inner = task("inner", innerFn);
    let fail = true;
    const outerFn = vi.fn(async (value: string) => {
      const result = [await inner(value), await inner(`${value}-again`)];
      if (value === "second" && fail) {
        fail = false;
        throw new Error("parent failure");
      }
      return result;
    });
    const outer = task("outer", outerFn);
    const run = entrypoint({ name: "nested-keys", journal }, async () => [
      await outer("first"), await outer("second")
    ]);

    await expect(run.invoke(null, { threadId: "retry" })).rejects.toThrow("parent failure");
    const failed = await journal.list({ status: "failed" });
    expect(failed).toMatchObject([{ stepId: JSON.stringify(["outer", 1]), error: "parent failure" }]);
    await expect(run.invoke(null, { threadId: "retry" })).resolves.toEqual([
      ["first", "first-again"], ["second", "second-again"]
    ]);
    expect(outerFn.mock.calls).toEqual([["first"], ["second"], ["second"]]);
    expect(innerFn.mock.calls).toEqual([["first"], ["first-again"], ["second"], ["second-again"]]);
    for (const [parentIndex, value] of ["first", "second"].entries()) {
      const parentKey = JSON.stringify(["outer", parentIndex]);
      for (const [childIndex, result] of [value, `${value}-again`].entries()) {
        const stepId = `${parentKey}/${JSON.stringify(["inner", childIndex])}`;
        expect(await journal.list({ stepId })).toMatchObject([{ status: "succeeded", result }]);
      }
    }
    expect(await journal.list({ status: "succeeded" })).toHaveLength(6);
    expect(await journal.list({ status: "failed" })).toEqual(failed);
  });
});
