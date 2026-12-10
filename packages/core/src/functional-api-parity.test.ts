import { describe, expect, it, vi } from "vitest";
import * as core from "./index.js";
import {
  InMemoryOmegaDurableTaskJournalStore,
  type OmegaDurableTaskJournalRecordInput,
  type OmegaDurableTaskJournalStore
} from "./durable-task-journal-store.js";
import type { JsonValue } from "./types.js";
import { InMemoryWorkflowStore, type WorkflowStore } from "./workflow-store.js";

// A namespace import keeps every RED test runnable before these exports exist.
type Suspended = { status: "suspended"; interrupts: { id: string; payload: JsonValue }[] };
type InvokeOptions = { threadId: string; signal?: AbortSignal; resume?: JsonValue; orgId?: string; workspaceId?: string };
type TaskState = { stepId: string; status: string; result?: JsonValue };
type State = { previous?: JsonValue; tasks: TaskState[] };
type Runner<Input, Result> = {
  invoke(input: Input, options: InvokeOptions): Promise<Result | Suspended>;
  getState(options: InvokeOptions): Promise<State>;
};
type EntrypointFn = {
  <Input, Result>(
    options: { name: string; journal?: OmegaDurableTaskJournalStore; store?: WorkflowStore; stateJournal?: OmegaDurableTaskJournalStore },
    fn: (input: Input, context: { threadId: string; signal?: AbortSignal }) => unknown
  ): Runner<Input, Result>;
  final?: unknown;
};
const { entrypoint, getPreviousState, entrypointFinal, interrupt, isFunctionalSuspended } = core as unknown as {
  entrypoint: EntrypointFn;
  getPreviousState<State extends JsonValue = JsonValue>(): State | undefined;
  entrypointFinal(final: { value: unknown; save: unknown }): unknown;
  interrupt(payload: JsonValue): JsonValue;
  isFunctionalSuspended(value: unknown): value is Suspended;
};
const { task } = core;

function pending(value: unknown): Suspended {
  expect(isFunctionalSuspended(value)).toBe(true);
  return value as Suspended;
}

const scope = (orgId: string) => ({ threadId: "t", orgId, workspaceId: "w" });

describe("functional API thread state", () => {
  it("getPreviousState is undefined on a thread's first invoke and returns the last return value on the next", async () => {
    expect(typeof getPreviousState).toBe("function");
    expect(getPreviousState()).toBeUndefined();
    const seen: unknown[] = [];
    const run = entrypoint<number, number>({ name: "counter" }, (input) => {
      seen.push(getPreviousState());
      return input;
    });
    await run.invoke(1, { threadId: "t" });
    await run.invoke(2, { threadId: "t" });
    await run.invoke(3, { threadId: "t" });
    expect(seen).toEqual([undefined, 1, 2]);
    expect(getPreviousState()).toBeUndefined();
  });

  it("previous is kept per entrypoint name and per threadId", async () => {
    expect(typeof getPreviousState).toBe("function");
    const seen: Record<string, unknown> = {};
    const make = (name: string) => entrypoint<string, string>({ name }, (input, context) => {
      seen[`${name}/${context.threadId}`] = getPreviousState();
      return input;
    });
    const alpha = make("alpha"), beta = make("beta");
    await alpha.invoke("alpha-a", { threadId: "a" });
    await beta.invoke("beta-a", { threadId: "a" });
    await alpha.invoke("alpha-b", { threadId: "b" });
    expect(seen).toEqual({ "alpha/a": undefined, "beta/a": undefined, "alpha/b": undefined });
    await alpha.invoke("x", { threadId: "a" });
    await beta.invoke("y", { threadId: "a" });
    await alpha.invoke("z", { threadId: "b" });
    expect(seen).toEqual({ "alpha/a": "alpha-a", "beta/a": "beta-a", "alpha/b": "alpha-b" });
  });

  it("previous and getState are scoped by orgId and workspaceId for store-enabled entrypoints", async () => {
    expect(typeof getPreviousState).toBe("function");
    const seen: unknown[] = [];
    const run = entrypoint<string, string>({ name: "scoped", store: new InMemoryWorkflowStore() }, (input) => {
      seen.push(getPreviousState());
      return input;
    });
    await run.invoke("one", scope("o1"));
    await run.invoke("two", scope("o2"));
    await run.invoke("three", scope("o1"));
    expect(seen).toEqual([undefined, undefined, "one"]);
    expect((await run.getState(scope("o1"))).previous).toBe("three");
    expect((await run.getState(scope("o2"))).previous).toBe("two");
    expect(await run.getState({ threadId: "t", orgId: "o3", workspaceId: "w" })).toEqual({ tasks: [] });
    await expect(run.getState({ threadId: "t" })).rejects.toThrow();
    await expect(run.invoke("x", { threadId: "t" })).rejects.toThrow();
  });

  it("entrypointFinal returns value to the caller and saves save as the next previous", async () => {
    expect(typeof entrypointFinal).toBe("function");
    expect(entrypoint.final).toBe(entrypointFinal);
    const seen: unknown[] = [];
    const run = entrypoint<number, unknown>({ name: "final" }, (input) => {
      seen.push(getPreviousState());
      return entrypointFinal({ value: `returned ${input}`, save: { carried: input } });
    });
    await expect(run.invoke(1, { threadId: "t" })).resolves.toBe("returned 1");
    await expect(run.invoke(2, { threadId: "t" })).resolves.toBe("returned 2");
    expect(seen).toEqual([undefined, { carried: 1 }]);
    expect((await run.getState({ threadId: "t" })).previous).toEqual({ carried: 2 });
  });

  it("entrypointFinal rejects a missing field or a save that is not JSON with TypeError", () => {
    expect(typeof entrypointFinal).toBe("function");
    expect(() => entrypointFinal({ value: 1 } as never)).toThrow(TypeError);
    expect(() => entrypointFinal({ save: 1 } as never)).toThrow(TypeError);
    expect(() => entrypointFinal({ value: 1 } as never)).toThrow("entrypointFinal needs own value and save fields");
    expect(() => entrypointFinal({ value: 1, save: new Map() })).toThrow(TypeError);
    expect(() => entrypointFinal({ value: 1, save: undefined })).toThrow("entrypointFinal save must contain only JSON values");
    const inherited = Object.create({ value: 1, save: 2 }) as { value: unknown; save: unknown };
    expect(inherited.value).toBe(1);
    expect(() => entrypointFinal(inherited)).not.toThrow();
    expect(Object.isFrozen(entrypointFinal({ value: 1, save: 2 }))).toBe(true);
  });

  it("a suspended or failed invoke leaves previous unchanged", async () => {
    expect(typeof getPreviousState).toBe("function");
    const seen: unknown[] = [];
    const run = entrypoint<string, string>({ name: "steady" }, (mode) => {
      seen.push(getPreviousState());
      if (mode === "ask") return interrupt("q") as string;
      if (mode === "fail") throw new Error("boom");
      return mode;
    });
    await run.invoke("first", { threadId: "t" });
    pending(await run.invoke("ask", { threadId: "t" }));
    expect((await run.getState({ threadId: "t" })).previous).toBe("first");
    await expect(run.invoke("fail", { threadId: "t" })).rejects.toThrow("boom");
    expect((await run.getState({ threadId: "t" })).previous).toBe("first");
    await expect(run.invoke("ask", { threadId: "t", resume: "answer" })).resolves.toBe("answer");
    expect((await run.getState({ threadId: "t" })).previous).toBe("answer");
    expect(seen).toEqual([undefined, "first", "first", "first"]);
  });

  it("a non-JSON return value is returned as is and leaves previous unchanged", async () => {
    expect(typeof getPreviousState).toBe("function");
    const opaque = new Map([["not", "JSON"]]);
    const run = entrypoint<unknown, unknown>({ name: "opaque" }, (input) => input);
    await run.invoke("kept", { threadId: "t" });
    await expect(run.invoke(opaque, { threadId: "t" })).resolves.toBe(opaque);
    await expect(run.invoke(undefined, { threadId: "t" })).resolves.toBeUndefined();
    expect((await run.getState({ threadId: "t" })).previous).toBe("kept");
    const fresh = entrypoint<unknown, unknown>({ name: "opaque-fresh" }, (input) => input);
    await fresh.invoke(opaque, { threadId: "t" });
    expect(await fresh.getState({ threadId: "t" })).toEqual({ tasks: [] });
  });

  it("previous persists across entrypoint instances sharing a stateJournal and a mutated copy does not change it", async () => {
    expect(typeof getPreviousState).toBe("function");
    const stateJournal = new InMemoryOmegaDurableTaskJournalStore();
    const first = entrypoint<null, unknown>({ name: "shared", stateJournal }, () => ({ n: 1, list: [1] }));
    const returned = await first.invoke(null, { threadId: "t" }) as { n: number; list: number[] };
    returned.n = 50;
    returned.list.push(2);
    const seen: unknown[] = [];
    const second = entrypoint<null, unknown>({ name: "shared", stateJournal }, () => {
      const previous = getPreviousState<{ n: number; list: number[] }>()!;
      seen.push(JSON.parse(JSON.stringify(previous)));
      previous.n = 999;
      previous.list.push(999);
      return new Map();
    });
    await second.invoke(null, { threadId: "t" });
    await second.invoke(null, { threadId: "t" });
    expect(seen).toEqual([{ n: 1, list: [1] }, { n: 1, list: [1] }]);
    const state = await second.getState({ threadId: "t" });
    expect(state.previous).toEqual({ n: 1, list: [1] });
    (state.previous as { n: number }).n = 7;
    expect((await second.getState({ threadId: "t" })).previous).toEqual({ n: 1, list: [1] });
    const stranger = entrypoint<null, unknown>({ name: "shared" }, () => null);
    expect(await stranger.getState({ threadId: "t" })).toEqual({ tasks: [] });
  });

  it("getState returns previous and one entry per task step with its latest status and succeeded result", async () => {
    expect(typeof getPreviousState).toBe("function");
    let attempts = 0;
    const flaky = task("flaky", () => {
      attempts += 1;
      if (attempts === 1) throw new Error("once");
      return { attempts };
    });
    const inner = task("inner", (value: number) => value + 1);
    const outer = task("outer", async () => inner(1));
    const never = task("never", (): number => { throw new Error("always"); });
    const run = entrypoint<string, unknown>({ name: "states" }, async (mode) => {
      if (mode === "never") return never();
      return [await flaky(), await outer()];
    });
    await expect(run.invoke("go", { threadId: "t" })).rejects.toThrow("once");
    const failedOnce = await run.getState({ threadId: "t" });
    expect(failedOnce.previous).toBeUndefined();
    expect(Object.hasOwn(failedOnce, "previous")).toBe(false);
    expect(failedOnce.tasks).toEqual([{ stepId: '["flaky",0]', status: "failed" }]);
    await expect(run.invoke("go", { threadId: "t" })).resolves.toEqual([{ attempts: 2 }, 2]);
    const state = await run.getState({ threadId: "t" });
    expect(state.previous).toEqual([{ attempts: 2 }, 2]);
    const byStep = [...state.tasks].sort((left, right) => left.stepId.localeCompare(right.stepId));
    expect(byStep).toEqual([
      { stepId: '["flaky",0]', status: "succeeded", result: { attempts: 2 } },
      { stepId: '["outer",0]', status: "succeeded", result: 2 },
      { stepId: '["outer",0]/["inner",0]', status: "succeeded", result: 2 }
    ].sort((left, right) => left.stepId.localeCompare(right.stepId)));
    await expect(run.invoke("never", { threadId: "other" })).rejects.toThrow("always");
    expect((await run.getState({ threadId: "other" })).tasks).toEqual([{ stepId: '["never",0]', status: "failed" }]);
    expect(await run.getState({ threadId: "unknown" })).toEqual({ tasks: [] });
  });

  it("the host journal gains no records from previous state", async () => {
    expect(typeof getPreviousState).toBe("function");
    const statuses: string[] = [];
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const save = journal.save.bind(journal);
    journal.save = async (input: OmegaDurableTaskJournalRecordInput) => {
      statuses.push(input.status);
      return save(input);
    };
    const stateJournal = new InMemoryOmegaDurableTaskJournalStore();
    const work = task("work", () => "done");
    const run = entrypoint<null, string>({ name: "host", journal, stateJournal }, () => work());
    await run.invoke(null, { threadId: "t" });
    await run.invoke(null, { threadId: "t" });
    expect(statuses).toEqual(["started", "succeeded"]);
    const records = await journal.list();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ stepKind: "activity", status: "succeeded" });
    const saved = await stateJournal.list();
    expect(saved).toHaveLength(2);
    expect(saved.every((record) => record.stepId === "entrypoint-previous" && record.stepKind === "compute")).toBe(true);
    expect(saved.every((record) => !Object.hasOwn(record.metadata ?? {}, "functionalInterrupt"))).toBe(true);

    // One store may serve as both journals: replay and interrupts keep working.
    const shared = new InMemoryOmegaDurableTaskJournalStore();
    const calls = vi.fn(() => 1);
    const counted = task("counted", calls);
    const seen: unknown[] = [];
    const both = entrypoint<boolean, unknown>({ name: "both", journal: shared, stateJournal: shared }, async (ask) => {
      seen.push(getPreviousState());
      const value = await counted();
      return ask ? [value, interrupt("q")] : value;
    });
    await both.invoke(false, { threadId: "t" });
    await both.invoke(false, { threadId: "t" });
    pending(await both.invoke(true, { threadId: "t" }));
    await expect(both.invoke(true, { threadId: "t", resume: "a" })).resolves.toEqual([1, "a"]);
    expect(calls).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([undefined, 1, 1, 1]);
    expect((await both.getState({ threadId: "t" })).previous).toEqual([1, "a"]);
  });

  it("without a stateJournal only the latest previous of each thread is kept and no journal record is listed or saved", async () => {
    const isPrevious = (value: unknown) => typeof value === "object" && value !== null
      && Object.hasOwn(value, "stepId") && Object.getOwnPropertyDescriptor(value, "stepId")?.value === "entrypoint-previous";
    const save = vi.spyOn(InMemoryOmegaDurableTaskJournalStore.prototype, "save");
    const list = vi.spyOn(InMemoryOmegaDurableTaskJournalStore.prototype, "list");
    try {
      const seen: unknown[] = [];
      const run = entrypoint<number, unknown>({ name: "bounded" }, (input) => {
        seen.push(getPreviousState());
        return { n: input };
      });
      for (let n = 1; n <= 5; n += 1) await run.invoke(n, { threadId: "t" });
      await run.invoke(10, { threadId: "u" });
      expect(seen).toEqual([undefined, { n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }, undefined]);
      const state = await run.getState({ threadId: "t" });
      expect(state.previous).toEqual({ n: 5 });
      (state.previous as { n: number }).n = 7;
      expect((await run.getState({ threadId: "t" })).previous).toEqual({ n: 5 });
      expect((await run.getState({ threadId: "u" })).previous).toEqual({ n: 10 });
      expect(save.mock.calls.filter(([input]) => isPrevious(input))).toHaveLength(0);
      expect(list.mock.calls.filter(([filter]) => isPrevious(filter))).toHaveLength(0);
    } finally {
      save.mockRestore();
      list.mockRestore();
    }
  });

  it("getPreviousState returns a new copy on each call within one invoke", async () => {
    const seen: unknown[] = [];
    const run = entrypoint<number, unknown>({ name: "copies" }, (input) => {
      const first = getPreviousState<{ n: number }>();
      if (first !== undefined) first.n = 999;
      seen.push(getPreviousState());
      return { n: input };
    });
    await run.invoke(1, { threadId: "t" });
    await run.invoke(2, { threadId: "t" });
    expect(seen).toEqual([undefined, { n: 1 }]);
  });

  it("a journal save under a polluted Object.prototype.error writes no error field", async () => {
    const original = Object.getOwnPropertyDescriptor(Object.prototype, "error");
    let inheritedReads = 0;
    const store = new InMemoryOmegaDurableTaskJournalStore();
    const record = {
      taskId: "t", epochId: "e", stepId: "s", idempotencyKey: "k", stepKind: "compute" as const, status: "succeeded" as const,
      result: "done" as JsonValue
    };
    Object.defineProperty(Object.prototype, "error", {
      configurable: true,
      get() { inheritedReads += 1; return "polluted"; }
    });
    let saved: Awaited<ReturnType<typeof store.save>> | undefined;
    try {
      saved = await store.save(record);
      saved = await store.save(saved);
    } finally {
      if (original) Object.defineProperty(Object.prototype, "error", original);
      else Reflect.deleteProperty(Object.prototype, "error");
    }
    expect(inheritedReads).toBe(0);
    expect(Object.hasOwn(saved, "error")).toBe(false);
    expect(Object.hasOwn((await store.list())[0]!, "error")).toBe(false);
  });
});
