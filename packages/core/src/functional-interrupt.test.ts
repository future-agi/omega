import { describe, expect, it, vi } from "vitest";
import * as core from "./index.js";
import {
  InMemoryOmegaDurableTaskJournalStore,
  type OmegaDurableTaskJournalRecordInput,
  type OmegaDurableTaskJournalStore
} from "./durable-task-journal-store.js";
import type { JsonValue } from "./types.js";
import { InMemoryWorkflowStore, type WorkflowStore } from "./workflow-store.js";

// Namespace access lets the RED revision collect tests before the new exports exist.
type Suspended = { status: "suspended"; interrupts: { id: string; payload: JsonValue }[] };
type InvokeOptions = { threadId: string; signal?: AbortSignal; resume?: JsonValue; orgId?: string; workspaceId?: string };
const { entrypoint, interrupt, isFunctionalInterrupt, isFunctionalSuspended, FunctionalInterruptError } = core as unknown as {
  entrypoint<Input, Result>(
    options: { name: string; journal?: OmegaDurableTaskJournalStore; store?: WorkflowStore },
    fn: (input: Input, context: { threadId: string; signal?: AbortSignal }) => Result | Promise<Result>
  ): { invoke(input: Input, options: InvokeOptions): Promise<Result | Suspended> };
  interrupt(payload: JsonValue): JsonValue;
  isFunctionalInterrupt(error: unknown): error is Error;
  isFunctionalSuspended(value: unknown): value is Suspended;
  FunctionalInterruptError: new (...args: never[]) => Error;
};
const { task } = core;

function pending(value: unknown): Suspended {
  expect(isFunctionalSuspended(value)).toBe(true);
  return value as Suspended;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function invalidJson(): unknown[] {
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  return [undefined, () => 1, Symbol("value"), 1n, NaN, Infinity,
    { nested: undefined }, [undefined], new Array(1), cycle,
    new Date("2026-01-01"), new Map([["key", "value"]]), { [Symbol("key")]: true }];
}

describe("functional interrupts", () => {
  it("suspends between tasks and resumes the same callsite without rerunning completed work", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const aFn = vi.fn(() => "A");
    const bFn = vi.fn((answer: JsonValue) => answer);
    const a = task("A", aFn);
    const b = task("B", bFn);
    const body = async () => {
      await a();
      const answer = interrupt({ question: "Continue?" });
      return b(answer);
    };
    const run = entrypoint({ name: "approval", journal }, body);

    const first = pending(await run.invoke(null, { threadId: "thread" }));
    expect(first.interrupts).toEqual([{ id: expect.any(String), payload: { question: "Continue?" } }]);
    expect(bFn).not.toHaveBeenCalled();
    const savedA = await journal.list({ stepId: JSON.stringify(["A", 0]) });
    expect(savedA).toMatchObject([{ status: "succeeded", result: "A" }]);
    expect(await journal.list({ status: "failed" })).toEqual([]);
    expect(await journal.list({ stepKind: "compute" })).toMatchObject([
      { status: "started", input: { question: "Continue?" } }
    ]);

    // A fresh entrypoint and a serialized journal prove that no process-local answer is required.
    const restored = new InMemoryOmegaDurableTaskJournalStore();
    for (const row of JSON.parse(JSON.stringify(await journal.list())) as OmegaDurableTaskJournalRecordInput[]) {
      await restored.save(row);
    }
    const restart = entrypoint({ name: "approval", journal: restored }, body);
    await expect(restart.invoke(null, { threadId: "thread", resume: "yes" })).resolves.toBe("yes");
    await expect(restart.invoke(null, { threadId: "thread" })).resolves.toBe("yes");
    expect(aFn).toHaveBeenCalledTimes(1);
    expect(bFn).toHaveBeenCalledExactlyOnceWith("yes");
    expect(await restored.list({ stepId: JSON.stringify(["A", 0]) })).toEqual(savedA);
    expect(await restored.list({ stepKind: "compute" })).toMatchObject([{ status: "succeeded", result: "yes" }]);
  });

  it("suspends inside nested tasks without marking them failed and replays completed children", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const childFn = vi.fn(() => "saved child");
    const child = task("child", childFn);
    const approvalFn = vi.fn(async () => {
      await child();
      return interrupt({ question: "Approve task?" });
    });
    const approval = task("approval", approvalFn);
    const parent = task("parent", () => approval());
    const run = entrypoint({ name: "nested", journal }, () => parent());

    const first = pending(await run.invoke(null, { threadId: "t" }));
    expect(await journal.list({ status: "failed" })).toEqual([]);
    expect(await journal.list({ stepKind: "activity", status: "succeeded" })).toHaveLength(1);
    await expect(run.invoke(null, { threadId: "t", resume: { [first.interrupts[0]!.id]: false } }))
      .resolves.toBe(false);
    await expect(run.invoke(null, { threadId: "t" })).resolves.toBe(false);
    expect(childFn).toHaveBeenCalledTimes(1);
    expect(approvalFn).toHaveBeenCalledTimes(2);
    expect(await journal.list({ status: "failed" })).toEqual([]);
  });

  it("resumes two interrupts in call order using a single value then an id map", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const run = entrypoint({ name: "two", journal }, () => {
      const first = interrupt({ question: "First?" });
      return [first, interrupt({ question: "Second?" })];
    });
    const first = pending(await run.invoke(null, { threadId: "t" }));
    expect(pending(await run.invoke(null, { threadId: "t" }))).toEqual(first);
    const second = pending(await run.invoke(null, { threadId: "t", resume: "one" }));
    expect(second.interrupts).toEqual([{ id: expect.any(String), payload: { question: "Second?" } }]);
    expect(second.interrupts[0]!.id).not.toBe(first.interrupts[0]!.id);
    expect(pending(await run.invoke(null, { threadId: "t" }))).toEqual(second);
    await expect(run.invoke(null, { threadId: "t", resume: { [second.interrupts[0]!.id]: null } }))
      .resolves.toEqual(["one", null]);
    await expect(run.invoke(null, { threadId: "t" })).resolves.toEqual(["one", null]);
    expect(await journal.list({ stepKind: "compute" })).toHaveLength(2);
  });

  it.each([
    ["Object", "entrypoint"], ["Array", "entrypoint"],
    ["Object", "task"], ["Array", "task"]
  ] as const)("ignores %s.prototype.toJSON in %s callsite identities", async (prototypeName, callsite) => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const ask = task("ask", (question: string) => interrupt(question));
    const body = callsite === "entrypoint"
      ? () => [interrupt("first"), interrupt("second")]
      : async () => [await ask("first"), await ask("second")];
    const run = entrypoint({ name: "to-json", journal }, body);
    const prototype = prototypeName === "Object" ? Object.prototype : Array.prototype;
    const previous = Object.getOwnPropertyDescriptor(prototype, "toJSON");
    let first: unknown;
    let second: unknown;
    try {
      Object.defineProperty(prototype, "toJSON", { value: () => "constant", configurable: true });
      first = await run.invoke(null, { threadId: "t" });
      second = await run.invoke(null, {
        threadId: "t", resume: { [(first as Suspended).interrupts[0]!.id]: "yes" }
      });
    } finally {
      if (previous) Object.defineProperty(prototype, "toJSON", previous);
      else Reflect.deleteProperty(prototype, "toJSON");
    }
    // Restore prototypes before calling assertion/reporting code.
    const firstInterrupt = pending(first).interrupts[0]!;
    const secondInterrupt = pending(second).interrupts[0]!;
    expect(firstInterrupt.payload).toBe("first");
    expect(secondInterrupt.payload).toBe("second");
    expect(secondInterrupt.id).not.toBe(firstInterrupt.id);
    const steps = callsite === "entrypoint"
      ? [["functional-interrupt", null, 0], ["functional-interrupt", null, 1]]
      : [["functional-interrupt", JSON.stringify(["ask", 0]), 0],
        ["functional-interrupt", JSON.stringify(["ask", 1]), 0]];
    expect((await journal.list({ stepKind: "compute" })).map((record) => record.stepId).sort())
      .toEqual(steps.map((step) => JSON.stringify(step)).sort());
    // Clean-prototype replay must find the same ids, not create a different identity scheme.
    expect(pending(await run.invoke(null, { threadId: "t" }))).toEqual(second);
    await expect(run.invoke(null, { threadId: "t", resume: { [secondInterrupt.id]: "no" } }))
      .resolves.toEqual(["yes", "no"]);
  });

  it("keeps entrypoint and repeated task interrupt identities in separate replay scopes", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const ask = task("ask", () => interrupt("question"));
    const run = entrypoint({ name: "scopes", journal }, async () => [
      await ask(), await ask(), interrupt("question")
    ]);
    const first = pending(await run.invoke(null, { threadId: "t" }));
    const second = pending(await run.invoke(null, { threadId: "t", resume: 1 }));
    const third = pending(await run.invoke(null, { threadId: "t", resume: 2 }));
    expect(new Set([first, second, third].map((value) => value.interrupts[0]!.id)).size).toBe(3);
    await expect(run.invoke(null, { threadId: "t", resume: 3 })).resolves.toEqual([1, 2, 3]);
    await expect(run.invoke(null, { threadId: "t" })).resolves.toEqual([1, 2, 3]);
  });

  it("rejects absent and unknown pending ids with typed errors before replay or journal writes", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const body = vi.fn(() => interrupt("question"));
    const run = entrypoint({ name: "invalid-resume", journal }, body);
    const fresh = run.invoke(null, { threadId: "t", resume: "orphan" });
    await expect(fresh).rejects.toBeInstanceOf(FunctionalInterruptError);
    await expect(fresh).rejects.toMatchObject({ code: "no_pending_interrupt" });
    expect(body).not.toHaveBeenCalled();
    const first = pending(await run.invoke(null, { threadId: "t" }));
    const before = JSON.stringify(await journal.list());
    const unknown = run.invoke(null, {
      threadId: "t", resume: { [first.interrupts[0]!.id]: "valid", unknown: "invalid" }
    });
    await expect(unknown).rejects.toBeInstanceOf(FunctionalInterruptError);
    await expect(unknown).rejects.toMatchObject({ code: "unknown_interrupt" });
    expect(JSON.stringify(await journal.list())).toBe(before);
    expect(body).toHaveBeenCalledTimes(1);
    await expect(run.invoke(null, { threadId: "t", resume: "done" })).resolves.toBe("done");
    await expect(run.invoke(null, { threadId: "t", resume: "again" }))
      .rejects.toMatchObject({ code: "no_pending_interrupt" });
  });

  it("rejects non-JSON interrupt payloads without creating a suspension", async () => {
    for (const value of invalidJson()) {
      const journal = new InMemoryOmegaDurableTaskJournalStore();
      const run = entrypoint({ name: "payload-json", journal }, () => interrupt(value as JsonValue));
      const invocation = run.invoke(null, { threadId: "t" });
      await expect(invocation).rejects.toBeInstanceOf(TypeError);
      await expect(invocation).rejects.toThrow(/JSON/);
      expect(await journal.list()).toEqual([]);
    }
  });

  it("rejects non-JSON resume values without consuming the pending interrupt", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const run = entrypoint({ name: "resume-json", journal }, () => interrupt("question"));
    const first = pending(await run.invoke(null, { threadId: "t" }));
    const before = JSON.stringify(await journal.list());
    for (const value of invalidJson()) {
      const invocation = run.invoke(null, { threadId: "t", resume: value as JsonValue });
      await expect(invocation).rejects.toBeInstanceOf(TypeError);
      await expect(invocation).rejects.toThrow(/JSON/);
      expect(JSON.stringify(await journal.list())).toBe(before);
    }
    await expect(run.invoke(null, { threadId: "t", resume: { [first.interrupts[0]!.id]: { answer: true } } }))
      .resolves.toEqual({ answer: true });
  });

  it("deep-copies payloads, resume inputs, and replayed answers", async () => {
    const payload = { question: { text: "Original?" } };
    const run = entrypoint({ name: "snapshots" }, () => interrupt(payload));
    const first = pending(await run.invoke(null, { threadId: "t" }));
    payload.question.text = "Changed source";
    (first.interrupts[0]!.payload as typeof payload).question.text = "Changed result";
    expect(pending(await run.invoke(null, { threadId: "t" })).interrupts[0]!.payload)
      .toEqual({ question: { text: "Original?" } });
    const resume = { answer: { text: "yes" } };
    const invocation = run.invoke(null, { threadId: "t", resume: { [first.interrupts[0]!.id]: resume } });
    resume.answer.text = "Changed input";
    const answer = await invocation as typeof resume;
    expect(answer).toEqual({ answer: { text: "yes" } });
    answer.answer.text = "Changed returned answer";
    await expect(run.invoke(null, { threadId: "t" })).resolves.toEqual({ answer: { text: "yes" } });
  });

  it("propagates cancellation during suspension persistence and can subsequently resume", async () => {
    const controller = new AbortController();
    const failure = new Error("cancelled while suspending");
    class AbortingJournal extends InMemoryOmegaDurableTaskJournalStore {
      override async save(input: OmegaDurableTaskJournalRecordInput) {
        const saved = await super.save(input);
        if (input.stepKind === "compute" && input.status === "started") controller.abort(failure);
        return saved;
      }
    }
    const journal = new AbortingJournal();
    const afterFn = vi.fn((value: JsonValue) => value);
    const after = task("after", afterFn);
    const run = entrypoint({ name: "abort", journal }, () => after(interrupt("question")));
    await expect(run.invoke(null, { threadId: "t", signal: controller.signal })).rejects.toBe(failure);
    expect(afterFn).not.toHaveBeenCalled();
    expect(await journal.list({ stepKind: "compute", status: "started" })).toHaveLength(1);
    await expect(run.invoke(null, { threadId: "t", signal: controller.signal, resume: "ignored" }))
      .rejects.toBe(failure);
    await expect(run.invoke(null, { threadId: "t", resume: "yes" })).resolves.toBe("yes");
    expect(afterFn).toHaveBeenCalledExactlyOnceWith("yes");
  });

  it("checks cancellation at a replayed interrupt callsite", async () => {
    const controller = new AbortController();
    const failure = new Error("cancelled before interrupt");
    let cancel = false;
    const run = entrypoint({ name: "abort-replay" }, () => {
      if (cancel) controller.abort(failure);
      return interrupt("question");
    });
    pending(await run.invoke(null, { threadId: "t" }));
    await expect(run.invoke(null, { threadId: "t", resume: "yes" })).resolves.toBe("yes");
    cancel = true;
    await expect(run.invoke(null, { threadId: "t", signal: controller.signal })).rejects.toBe(failure);
  });

  it("isolates interrupt answers across entrypoint names and concurrent threads", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const run = entrypoint({ name: "isolated", journal }, async (input: string) => {
      await Promise.resolve();
      return interrupt(input);
    });
    const other = entrypoint({ name: "other", journal }, () => interrupt("other"));
    const results = (await Promise.all([
      run.invoke("a", { threadId: "a" }), run.invoke("b", { threadId: "b" }),
      other.invoke(null, { threadId: "a" })
    ])).map(pending);
    expect(new Set(results.map((value) => value.interrupts[0]!.id)).size).toBe(3);
    await expect(run.invoke("b", { threadId: "b", resume: { [results[0]!.interrupts[0]!.id]: "wrong" } }))
      .rejects.toMatchObject({ code: "unknown_interrupt" });
    await expect(run.invoke("a", { threadId: "a", resume: "answer a" })).resolves.toBe("answer a");
    expect(pending(await run.invoke("b", { threadId: "b" }))).toEqual(results[1]);
    expect(pending(await other.invoke(null, { threadId: "a" }))).toEqual(results[2]);
  });

  it.each(["scoped-first", "unscoped-first"] as const)(
    "isolates root interrupts across colliding scoped and unscoped epochs (%s)", async (order) => {
      const journal = new InMemoryOmegaDurableTaskJournalStore();
      const scopedOptions = { orgId: "o", workspaceId: "w", threadId: "t" };
      const unscopedOptions = { threadId: '["o","w","t"]' };
      const scoped = {
        run: entrypoint({ name: "domain-collision", journal, store: new InMemoryWorkflowStore() }, () => interrupt("scoped question")),
        options: scopedOptions, question: "scoped question", answer: "scoped answer"
      };
      const unscoped = {
        run: entrypoint({ name: "domain-collision", journal }, () => interrupt("unscoped question")),
        options: unscopedOptions, question: "unscoped question", answer: "unscoped answer"
      };
      const [first, second] = order === "scoped-first" ? [scoped, unscoped] as const : [unscoped, scoped] as const;
      const firstPause = pending(await first.run.invoke(null, first.options));
      const firstId = firstPause.interrupts[0]!.id;
      const before = JSON.stringify(await journal.list());
      // Neither a scalar nor a known foreign id may answer another domain's question.
      for (const resume of ["foreign answer", { [firstId]: "foreign answer" }]) {
        await expect(second.run.invoke(null, { ...second.options, resume }))
          .rejects.toMatchObject({ code: "no_pending_interrupt" });
      }
      expect(JSON.stringify(await journal.list())).toBe(before);
      const secondPause = pending(await second.run.invoke(null, second.options));
      expect(firstPause.interrupts).toEqual([{ id: firstId, payload: first.question }]);
      expect(secondPause.interrupts).toEqual([{ id: expect.any(String), payload: second.question }]);
      const secondId = secondPause.interrupts[0]!.id;
      expect(secondId).not.toBe(firstId);
      await expect(second.run.invoke(null, { ...second.options, resume: { [firstId]: "foreign answer" } }))
        .rejects.toMatchObject({ code: "unknown_interrupt" });
      await expect(first.run.invoke(null, { ...first.options, resume: { [secondId]: "foreign answer" } }))
        .rejects.toMatchObject({ code: "unknown_interrupt" });
      expect(pending(await first.run.invoke(null, first.options))).toEqual(firstPause);
      await expect(second.run.invoke(null, { ...second.options, resume: second.answer })).resolves.toBe(second.answer);
      expect(pending(await first.run.invoke(null, first.options))).toEqual(firstPause);
      await expect(first.run.invoke(null, { ...first.options, resume: { [firstId]: first.answer } })).resolves.toBe(first.answer);
      await expect(scoped.run.invoke(null, scopedOptions)).resolves.toBe("scoped answer");
      await expect(unscoped.run.invoke(null, unscopedOptions)).resolves.toBe("unscoped answer");
      const records = await journal.list({ stepKind: "compute" });
      expect(records).toHaveLength(2);
      expect(records.every((record) => record.epochId === unscopedOptions.threadId)).toBe(true);
      expect(records.find((record) => record.input === "scoped question")!.metadata)
        .toEqual({ functionalInterrupt: 1, domain: "workflow-store", ...scopedOptions });
      expect(records.find((record) => record.input === "unscoped question")!.metadata)
        .toEqual({ functionalInterrupt: 1, domain: "unscoped", ...unscopedOptions });
    }
  );

  it.each(["orgId", "workspaceId", "threadId"] as const)(
    "isolates scoped root interrupt payloads and answers by %s", async (field) => {
      const journal = new InMemoryOmegaDurableTaskJournalStore();
      const run = entrypoint({ name: "tenant-interrupt", journal, store: new InMemoryWorkflowStore() }, (question: string) => interrupt(question));
      const aOptions = { orgId: "o", workspaceId: "w", threadId: "t" };
      const bOptions = { ...aOptions, [field]: "other" };
      const a = pending(await run.invoke("A question", aOptions));
      const b = pending(await run.invoke("B question", bOptions));
      expect(a.interrupts).toEqual([{ id: expect.any(String), payload: "A question" }]);
      expect(b.interrupts).toEqual([{ id: expect.any(String), payload: "B question" }]);
      expect(a.interrupts[0]!.id).not.toBe(b.interrupts[0]!.id);
      await expect(run.invoke("B question", { ...bOptions, resume: { [a.interrupts[0]!.id]: "foreign" } }))
        .rejects.toMatchObject({ code: "unknown_interrupt" });
      await expect(run.invoke("A question", { ...aOptions, resume: "A answer" })).resolves.toBe("A answer");
      expect(pending(await run.invoke("B question", bOptions))).toEqual(b);
      await expect(run.invoke("B question", { ...bOptions, resume: "B answer" })).resolves.toBe("B answer");
      await expect(run.invoke("A question", aOptions)).resolves.toBe("A answer");
    }
  );

  it.each([
    ["domain", undefined], ["domain", "unscoped"],
    ["orgId", undefined], ["orgId", "other"],
    ["workspaceId", undefined], ["workspaceId", "other"],
    ["threadId", undefined], ["threadId", "other"]
  ] as const)("filters interrupt records with %s=%s before exposing payloads or accepting answers", async (field, value) => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const body = vi.fn((ask: boolean) => ask ? interrupt("private question") : "no question");
    const run = entrypoint({ name: "checked-interrupt", journal, store: new InMemoryWorkflowStore() }, body);
    const options = { orgId: "o", workspaceId: "w", threadId: "t" };
    const paused = pending(await run.invoke(true, options));
    const record = (await journal.list({ stepKind: "compute" }))[0]!;
    const metadata = { ...record.metadata };
    if (value === undefined) Reflect.deleteProperty(metadata, field);
    else metadata[field] = value;
    const list = vi.spyOn(journal, "list").mockResolvedValue([{ ...record, metadata }]);
    const save = vi.spyOn(journal, "save");
    body.mockClear();
    try {
      await expect(run.invoke(false, options)).resolves.toBe("no question");
      for (const resume of ["foreign", { [paused.interrupts[0]!.id]: "foreign" }]) {
        await expect(run.invoke(false, { ...options, resume })).rejects.toMatchObject({ code: "no_pending_interrupt" });
      }
      expect(body).toHaveBeenCalledTimes(1);
      expect(save).not.toHaveBeenCalled();
      expect(await journal.get(record.idempotencyKey)).toEqual(record);
    } finally { list.mockRestore(); save.mockRestore(); }
    await expect(run.invoke(true, { ...options, resume: "checked answer" })).resolves.toBe("checked answer");
  });

  it.each([
    ["missing", undefined], ["another org", "orgId"],
    ["another workspace", "workspaceId"], ["another thread", "threadId"]
  ] as const)("refuses scoped task records with %s tenancy metadata loaded before interrupt resume", async (_label, field) => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const options = { orgId: "o", workspaceId: "w", threadId: "t" };
    const rememberFn = vi.fn(() => "saved");
    const remember = task("remember", rememberFn);
    const body = vi.fn(async () => {
      const value = await remember();
      interrupt("Continue?");
      return value;
    });
    const store = new InMemoryWorkflowStore();
    const makeRun = () => entrypoint({ name: "checked-task-resume", journal, store }, body);
    const paused = pending(await makeRun().invoke(null, options));
    const record = { ...(await journal.list({ stepKind: "activity", status: "succeeded" }))[0]! };
    if (field === undefined) Reflect.deleteProperty(record, "metadata");
    else Object.defineProperty(record, "metadata", { value: { ...options, [field]: "other" } });
    const interrupts = await journal.list({ stepKind: "compute" });
    // A journal adapter returning an activity during interrupt preload must not bypass its check.
    const list = vi.spyOn(journal, "list").mockResolvedValueOnce([record, ...interrupts]);
    const save = vi.spyOn(journal, "save");
    try {
      await expect(makeRun().invoke(null, { ...options, resume: { [paused.interrupts[0]!.id]: "yes" } }))
        .rejects.toThrow("Workflow task journal tenancy does not match this invocation");
      expect(body).toHaveBeenCalledTimes(1);
      expect(rememberFn).toHaveBeenCalledTimes(1);
      expect(save).not.toHaveBeenCalled();
    } finally { list.mockRestore(); save.mockRestore(); }
    // Refusal must leave the pending answer intact for a subsequent valid read.
    await expect(makeRun().invoke(null, { ...options, resume: "yes" })).resolves.toBe("saved");
    expect(rememberFn).toHaveBeenCalledTimes(1);
  });

  it.each(["missing", "mismatched-org"] as const)(
    "refuses %s task replay tenancy when only a preloaded interrupt would suspend", async (tenancy) => {
      const journal = new InMemoryOmegaDurableTaskJournalStore();
      const options = { orgId: "o", workspaceId: "w", threadId: "t" };
      const rememberFn = vi.fn(() => "saved");
      const remember = task("remember", rememberFn);
      const ask = vi.fn(() => interrupt("Continue?"));
      const fallback = vi.fn((_error: unknown) => "ordinary-error fallback");
      const run = entrypoint({ name: "preloaded-tenancy", journal, store: new InMemoryWorkflowStore() }, async () => {
        try {
          const value = await remember();
          ask();
          return value;
        } catch (error) {
          if (isFunctionalInterrupt(error)) throw error;
          return fallback(error);
        }
      });
      const paused = pending(await run.invoke(null, options));
      const before = await journal.list();
      const record = { ...(await journal.list({ stepKind: "activity", status: "succeeded" }))[0]! };
      if (tenancy === "missing") Reflect.deleteProperty(record, "metadata");
      else Object.defineProperty(record, "metadata", { value: { ...options, orgId: "other" } });
      const read = journal.list.bind(journal);
      // Preload returns the real pending interrupt; only the subsequent activity replay is invalid.
      const list = vi.spyOn(journal, "list").mockImplementation(async (filter) =>
        filter?.stepKind === "activity" ? [record] : read(filter));
      const save = vi.spyOn(journal, "save");
      try {
        await expect(run.invoke(null, options))
          .rejects.toThrow("Workflow task journal tenancy does not match this invocation");
        expect(fallback).toHaveBeenCalledExactlyOnceWith(new Error("Workflow task journal tenancy does not match this invocation"));
        expect(ask).toHaveBeenCalledTimes(1);
        expect(rememberFn).toHaveBeenCalledTimes(1);
        expect(save).not.toHaveBeenCalled();
      } finally { list.mockRestore(); save.mockRestore(); }
      expect(await journal.list()).toEqual(before);
      expect(pending(await run.invoke(null, options))).toEqual(paused);
      await expect(run.invoke(null, { ...options, resume: "yes" })).resolves.toBe("saved");
      expect(rememberFn).toHaveBeenCalledTimes(1);
    }
  );

  it.each(["before", "during"] as const)(
    "refuses a nested task tenancy failure handled %s interrupt draining", async (timing) => {
      const readStarted = deferred(), releaseRead = deferred(), handled = deferred(), interrupted = deferred();
      const options = { orgId: "o", workspaceId: "w", threadId: "t" };
      const stepId = `workflow-store/${JSON.stringify(["parent", 0])}/${JSON.stringify(["remember", 0])}`;
      const backing = new InMemoryOmegaDurableTaskJournalStore();
      await backing.save({
        taskId: "tenancy-drain", epochId: JSON.stringify([options.orgId, options.workspaceId, options.threadId]),
        stepId, idempotencyKey: "foreign-task", stepKind: "activity", status: "succeeded", result: "foreign result",
        metadata: { ...options, orgId: "other" }
      });
      const journal: OmegaDurableTaskJournalStore = {
        get: (key) => backing.get(key),
        save: (input) => backing.save(input),
        async list(filter) {
          const records = await backing.list(filter);
          if (filter?.stepKind === "activity" && filter.stepId === stepId) {
            readStarted.resolve();
            await releaseRead.promise;
          }
          return records;
        }
      };
      const rememberFn = vi.fn(() => "fresh");
      const remember = task("remember", rememberFn);
      const parent = task("parent", () => remember());
      const ask = task("ask", async () => {
        await (timing === "before" ? handled.promise : readStarted.promise);
        try { return interrupt("question"); } finally { interrupted.resolve(); }
      });
      const run = entrypoint({ name: "tenancy-drain", journal, store: new InMemoryWorkflowStore() }, () => Promise.all([
        parent().catch(() => { handled.resolve(); return "handled tenancy failure"; }), ask()
      ]));
      const invocation = run.invoke(null, options);
      // Observe rejection immediately, and release the read even if an assertion fails.
      const outcome = invocation.then((value) => ({ value }), (error: unknown) => ({ error }));
      try {
        await readStarted.promise;
        if (timing === "during") {
          await interrupted.promise;
          await new Promise<void>((resolve) => { setImmediate(resolve); });
        }
      } finally { releaseRead.resolve(); }
      expect(await outcome).toEqual({ error: new Error("Workflow task journal tenancy does not match this invocation") });
      await expect(invocation).rejects.toThrow("Workflow task journal tenancy does not match this invocation");
      expect(rememberFn).not.toHaveBeenCalled();
      expect(await backing.list({ stepKind: "compute" })).toEqual([]);
    }
  );

  it("collects parallel task suspensions and requires id-keyed answers when more than one is pending", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const aFn = vi.fn(() => interrupt("A?"));
    const bFn = vi.fn(async () => { await Promise.resolve(); return interrupt("B?"); });
    const a = task("a", aFn);
    const b = task("b", bFn);
    const run = entrypoint({ name: "parallel", journal }, () => Promise.all([a(), b()]));
    const first = pending(await run.invoke(null, { threadId: "t" }));
    expect(first.interrupts).toHaveLength(2);
    expect(first.interrupts.map((value) => value.payload).sort()).toEqual(["A?", "B?"]);
    await expect(run.invoke(null, { threadId: "t", resume: "ambiguous" }))
      .rejects.toMatchObject({ code: "ambiguous_resume" });
    const aId = first.interrupts.find((value) => value.payload === "A?")!.id;
    const bId = first.interrupts.find((value) => value.payload === "B?")!.id;
    const second = pending(await run.invoke(null, { threadId: "t", resume: { [aId]: "answer A" } }));
    expect(second.interrupts).toEqual([{ id: bId, payload: "B?" }]);
    await expect(run.invoke(null, { threadId: "t", resume: { [bId]: "answer B" } }))
      .resolves.toEqual(["answer A", "answer B"]);
    expect(aFn).toHaveBeenCalledTimes(2);
    expect(bFn).toHaveBeenCalledTimes(3);
    expect(await journal.list({ status: "failed" })).toEqual([]);
  });

  it.each(["before", "after"] as const)("keeps suspension when a handled sibling rejects %s draining starts", async (timing) => {
    const release = deferred();
    const started = deferred();
    const handled = deferred();
    const failure = new Error("handled sibling failure");
    class OrderedJournal extends InMemoryOmegaDurableTaskJournalStore {
      override async save(input: OmegaDurableTaskJournalRecordInput) {
        const saved = await super.save(input);
        // For the early case, finish the sibling before the interrupting task body can run.
        if (timing === "before" && input.stepKind === "activity" && input.status === "started"
          && input.stepId === JSON.stringify(["ask", 0])) await handled.promise;
        return saved;
      }
    }
    const journal = new OrderedJournal();
    const ask = task("ask", () => interrupt("question"));
    const slow = task("slow", async () => {
      started.resolve();
      await release.promise;
      throw failure;
    });
    const run = entrypoint({ name: "handled-sibling", journal }, () => Promise.all([
      ask(), slow().catch(() => { handled.resolve(); return null; })
    ]));
    const invocation = run.invoke(null, { threadId: "t" });
    let settled = false;
    void invocation.then(() => { settled = true; }, () => { settled = true; });
    try {
      await started.promise;
      // In-memory journal work uses microtasks: the next turn lets ask unwind into the drain.
      // The early case instead remains gated on the sibling's catch above.
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      expect(settled).toBe(false);
    } finally {
      release.resolve();
    }
    expect(pending(await invocation).interrupts).toEqual([{ id: expect.any(String), payload: "question" }]);
    expect(await journal.list({ stepKind: "activity", status: "failed" }))
      .toMatchObject([{ stepId: JSON.stringify(["slow", 0]), error: failure.message }]);
  });

  it("propagates an unhandled sibling rejection from Promise.all", async () => {
    const release = deferred();
    const failure = new Error("unhandled sibling failure");
    const ready = task("ready", () => "ready");
    const slow = task("slow", async () => { await release.promise; throw failure; });
    const run = entrypoint({ name: "unhandled-sibling" }, () => Promise.all([ready(), slow()]));
    const rejection = expect(run.invoke(null, { threadId: "t" })).rejects.toBe(failure);
    release.resolve();
    await rejection;
  });

  it("preserves a sibling error explicitly propagated by a suspended entrypoint", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const release = deferred();
    const failure = new Error("propagated sibling failure");
    const ask = task("ask", () => interrupt("question"));
    const slow = task("slow", async () => { await release.promise; throw failure; });
    const run = entrypoint({ name: "propagated-sibling", journal }, async () => {
      const [, sibling] = await Promise.allSettled([ask(), slow()]);
      if (sibling.status === "rejected") throw sibling.reason;
      return sibling.value;
    });
    const rejection = expect(run.invoke(null, { threadId: "t" })).rejects.toBe(failure);
    release.resolve();
    await rejection;
    expect(await journal.list({ stepKind: "compute", status: "started" }))
      .toMatchObject([{ input: "question" }]);
  });

  it("keeps uninterrupted entrypoint results and activity journal bytes unchanged", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const value = { nested: { value: 1 }, values: [true, null, "text"] };
    const work = task("work", () => value);
    const run = entrypoint({ name: "unchanged", journal }, async (pause: boolean, context) => {
      expect(context).toEqual({ threadId: "t" });
      const result = await work();
      if (pause) interrupt("question");
      return result;
    });
    const first = await run.invoke(false, { threadId: "t" });
    expect(first).toBe(value);
    expect(JSON.stringify(first)).toBe(JSON.stringify(value));
    const before = JSON.stringify(await journal.list({ stepKind: "activity" }));
    pending(await run.invoke(true, { threadId: "t" }));
    await expect(run.invoke(true, { threadId: "t", resume: "yes" })).resolves.toEqual(value);
    expect(JSON.stringify(await run.invoke(false, { threadId: "t" }))).toBe(JSON.stringify(value));
    expect(JSON.stringify(await journal.list({ stepKind: "activity" }))).toBe(before);
    const opaque = new Map([["not", "JSON"]]);
    await expect(entrypoint({ name: "plain" }, () => opaque).invoke(null, { threadId: "t" })).resolves.toBe(opaque);
  });

  it("does not let a caught interrupt complete its task or invocation", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const wrapped = task("caught", () => {
      try { return interrupt("question"); } catch { return "swallowed"; }
    });
    const run = entrypoint({ name: "caught", journal }, async () => {
      try { return await wrapped(); } catch { return "swallowed again"; }
    });
    pending(await run.invoke(null, { threadId: "t" }));
    expect(await journal.list({ stepKind: "activity", status: "succeeded" })).toEqual([]);
    expect(await journal.list({ status: "failed" })).toEqual([]);
    await expect(run.invoke(null, { threadId: "t", resume: "yes" })).resolves.toBe("yes");
  });

  it("ignores Object.prototype resume defaults and accepts own id-map values", async () => {
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "resume");
    Object.defineProperty(Object.prototype, "resume", { value: "inherited", configurable: true });
    try {
      const run = entrypoint({ name: "own-options" }, () => interrupt("question"));
      const first = pending(await run.invoke(null, { threadId: "t" }));
      expect(pending(await run.invoke(null, { threadId: "t" }))).toEqual(first);
      await expect(run.invoke(null, { threadId: "t", resume: { [first.interrupts[0]!.id]: [false, null, 0] } }))
        .resolves.toEqual([false, null, 0]);
    } finally {
      if (previous) Object.defineProperty(Object.prototype, "resume", previous);
      else Reflect.deleteProperty(Object.prototype, "resume");
    }
  });

  // Handoff ports preserve the suspension envelope, parallel id maps and non-failed task records.
  // The handoff's outside-entrypoint case duplicates the existing typed-error test below.
  it("interrupt stops the run and reports its value", async () => {
    let afterInterrupt = 0;
    const ask = task("approval", () => {
      const answer = interrupt({ question: "Approve?", amount: 7 });
      afterInterrupt += 1;
      return answer;
    });
    const run = entrypoint({ name: "approval" }, async () => {
      const result = await ask();
      afterInterrupt += 1;
      return result;
    });
    const first = pending(await run.invoke(null, { threadId: "approval-thread" }));
    expect(first.interrupts).toEqual([{ id: expect.any(String), payload: { question: "Approve?", amount: 7 } }]);
    expect(pending(await run.invoke(null, { threadId: "approval-thread" }))).toEqual(first);
    expect(afterInterrupt).toBe(0);
  });

  it("resuming with a value makes interrupt return it and the run completes", async () => {
    for (const answer of [null, false, 0, "", { approved: true }, ["yes", 1]] satisfies JsonValue[]) {
      const journal = new InMemoryOmegaDurableTaskJournalStore();
      const ask = task("ask", () => interrupt("answer"));
      const makeRun = () => entrypoint({ name: "resume", journal }, () => ask());
      const first = pending(await makeRun().invoke(null, { threadId: "thread" }));
      const resume = answer !== null && typeof answer === "object" && !Array.isArray(answer)
        ? { [first.interrupts[0]!.id]: answer } : answer;
      await expect(makeRun().invoke(null, { threadId: "thread", resume })).resolves.toEqual(answer);
      await expect(makeRun().invoke(null, { threadId: "thread" })).resolves.toEqual(answer);
    }
  });

  it("tasks completed before the interrupt are not re-executed on resume", async () => {
    const counts = { prepare: 0, nested: 0, review: 0, finish: 0 };
    const prepare = task("prepare", () => { counts.prepare += 1; return "prepared"; });
    const nested = task("nested", () => { counts.nested += 1; return "context"; });
    const review = task("review", async () => {
      counts.review += 1;
      const context = await nested();
      return { context, answer: interrupt("review") };
    });
    const finish = task("finish", () => { counts.finish += 1; return "finished"; });
    const run = entrypoint({ name: "no-repeat" }, async () => ({
      prepared: await prepare(), review: await review(), finished: await finish()
    }));
    pending(await run.invoke(null, { threadId: "thread" }));
    expect(counts).toEqual({ prepare: 1, nested: 1, review: 1, finish: 0 });
    const expected = { prepared: "prepared", review: { context: "context", answer: "approved" }, finished: "finished" };
    await expect(run.invoke(null, { threadId: "thread", resume: "approved" })).resolves.toEqual(expected);
    await expect(run.invoke(null, { threadId: "thread" })).resolves.toEqual(expected);
    expect(counts).toEqual({ prepare: 1, nested: 1, review: 2, finish: 1 });
  });

  it.each(["direct", "caught", "nested-caught"] as const)(
    "a sibling task that succeeded while another interrupts runs once across pause and resume (%s)", async (placement) => {
      const journal = new InMemoryOmegaDurableTaskJournalStore();
      const finishFn = vi.fn(() => "finished");
      const finish = task("finish", finishFn);
      const askFn = vi.fn(() => {
        try { return interrupt("question"); } catch (error) {
          if (placement === "caught") return "swallowed";
          throw error;
        }
      });
      const ask = task("ask", askFn);
      const parent = task("parent", async () => {
        try { return await ask(); } catch { return "swallowed"; }
      });
      const run = entrypoint({ name: placement, journal }, () =>
        Promise.all([finish(), placement === "nested-caught" ? parent() : ask()]));
      pending(await run.invoke(null, { threadId: "thread" }));
      expect(finishFn).toHaveBeenCalledTimes(1);
      expect(askFn).toHaveBeenCalledTimes(1);
      expect(await journal.list({ stepKind: "activity", status: "succeeded" })).toMatchObject([
        { stepId: JSON.stringify(["finish", 0]), result: "finished" }
      ]);
      expect(await journal.list({ status: "failed" })).toEqual([]);
      await expect(run.invoke(null, { threadId: "thread", resume: "answer" })).resolves.toEqual(["finished", "answer"]);
      await expect(run.invoke(null, { threadId: "thread" })).resolves.toEqual(["finished", "answer"]);
      expect(finishFn).toHaveBeenCalledTimes(1);
      expect(askFn).toHaveBeenCalledTimes(2);
      expect(await journal.list({ stepId: JSON.stringify(["finish", 0]) })).toHaveLength(1);
    }
  );

  it("an interrupted invoke settles only after a running sibling journals its success, and resume does not re-run it", async () => {
    const callbackStarted = deferred(), releaseCallback = deferred();
    const saveStarted = deferred(), releaseSave = deferred(), interrupted = deferred();
    const backing = new InMemoryOmegaDurableTaskJournalStore();
    const journal: OmegaDurableTaskJournalStore = {
      get: (key) => backing.get(key),
      list: (filter) => backing.list(filter),
      async save(input) {
        if (input.stepId === JSON.stringify(["finish", 0]) && input.status === "succeeded") {
          saveStarted.resolve();
          await releaseSave.promise;
        }
        return backing.save(input);
      }
    };
    const finishFn = vi.fn(async () => {
      callbackStarted.resolve();
      await releaseCallback.promise;
      return "finished";
    });
    const finish = task("finish", finishFn);
    const ask = task("ask", async () => {
      await callbackStarted.promise;
      try { return interrupt("question"); } finally { interrupted.resolve(); }
    });
    const laterFn = vi.fn(() => "later");
    const later = task("later", laterFn);
    const makeRun = () => entrypoint({ name: "drain-siblings", journal }, async () => {
      const results = await Promise.all([finish(), ask()]);
      return [...results, await later()];
    });
    let settled = false;
    const invocation = makeRun().invoke(null, { threadId: "thread" });
    const outcome = invocation.then(
      (result) => { settled = true; return result; },
      (error: unknown) => { settled = true; return error; }
    );
    try {
      await interrupted.promise;
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      expect(settled).toBe(false);
      expect(laterFn).not.toHaveBeenCalled();
      releaseCallback.resolve();
      await saveStarted.promise;
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      expect(settled).toBe(false);
      expect(await backing.list({ stepKind: "activity", status: "succeeded" })).toEqual([]);
    } finally {
      releaseCallback.resolve();
      releaseSave.resolve();
      await outcome;
    }
    pending(await invocation);
    expect(await backing.list({ stepKind: "activity", status: "succeeded" })).toMatchObject([
      { stepId: JSON.stringify(["finish", 0]), result: "finished" }
    ]);
    expect(laterFn).not.toHaveBeenCalled();
    await expect(makeRun().invoke(null, { threadId: "thread", resume: "answer" }))
      .resolves.toEqual(["finished", "answer", "later"]);
    await expect(makeRun().invoke(null, { threadId: "thread" })).resolves.toEqual(["finished", "answer", "later"]);
    expect(finishFn).toHaveBeenCalledTimes(1);
    expect(laterFn).toHaveBeenCalledTimes(1);
  });

  it.each(["caught", "nested-caught"] as const)(
    "two tasks that both interrupt get two interrupts answered in call order, with neither skipped (%s)", async (placement) => {
      const journal = new InMemoryOmegaDurableTaskJournalStore();
      const firstFn = vi.fn(() => interrupt("first question"));
      const first = task("first", firstFn);
      const question = task("question", () => interrupt("second question"));
      const secondFn = vi.fn(async () => {
        try { return placement === "caught" ? interrupt("second question") : await question(); }
        catch { return "swallowed"; }
      });
      const second = task("second", secondFn);
      const makeRun = () => entrypoint({ name: `two-siblings-${placement}`, journal }, () => Promise.all([first(), second()]));
      const paused = pending(await makeRun().invoke(null, { threadId: "thread" }));
      // Our API collects both independent pending callsites and permits answering one id at a time.
      expect(paused.interrupts).toHaveLength(2);
      const firstId = paused.interrupts.find((item) => item.payload === "first question")!.id;
      const secondId = paused.interrupts.find((item) => item.payload === "second question")!.id;
      expect(firstId).not.toBe(secondId);
      expect(firstFn).toHaveBeenCalledTimes(1);
      expect(secondFn).toHaveBeenCalledTimes(1);
      expect(await journal.list({ stepKind: "activity", status: "succeeded" })).toEqual([]);
      expect(await journal.list({ status: "failed" })).toEqual([]);
      const next = pending(await makeRun().invoke(null, { threadId: "thread", resume: { [firstId]: "one" } }));
      expect(next.interrupts).toEqual([{ id: secondId, payload: "second question" }]);
      expect(await journal.list({ stepKind: "activity", status: "succeeded" })).toMatchObject([
        { stepId: JSON.stringify(["first", 0]), result: "one" }
      ]);
      expect(pending(await makeRun().invoke(null, { threadId: "thread" }))).toEqual(next);
      await expect(makeRun().invoke(null, { threadId: "thread", resume: "two" })).resolves.toEqual(["one", "two"]);
      await expect(makeRun().invoke(null, { threadId: "thread" })).resolves.toEqual(["one", "two"]);
      expect(firstFn).toHaveBeenCalledTimes(2);
      expect(secondFn).toHaveBeenCalledTimes(4);
      expect(await journal.list({ stepKind: "compute", status: "started" })).toEqual([]);
      expect(await journal.list({ stepKind: "compute", status: "succeeded" })).toHaveLength(2);
      expect((await journal.list({ stepKind: "activity", status: "succeeded" }))
        .some((record) => record.result === "swallowed")).toBe(false);
    }
  );

  it("an inherited error property does not affect ordinary invokes or interrupt/resume", async () => {
    const original = Object.getOwnPropertyDescriptor(Object.prototype, "error");
    let inheritedReads = 0;
    const poison = () => Object.defineProperty(Object.prototype, "error", {
      configurable: true,
      get() { inheritedReads += 1; throw new Error("inherited error must not be read"); }
    });
    const restore = () => {
      if (original) Object.defineProperty(Object.prototype, "error", original);
      else Reflect.deleteProperty(Object.prototype, "error");
    };
    let plainResult: unknown, paused: unknown, resumed: unknown, replayed: unknown;
    try {
      poison();
      plainResult = await entrypoint({ name: "plain" }, () => 42).invoke(null, { threadId: "thread" });
      restore();
      const ask = task("ask", () => {
        // Keep the unrelated journal serializer outside the poisoned interval.
        poison();
        try { return interrupt("question"); } finally { restore(); }
      });
      const run = entrypoint({ name: "prototype" }, () => ask());
      paused = await run.invoke(null, { threadId: "thread" });
      resumed = await run.invoke(null, { threadId: "thread", resume: "answer" });
      replayed = await run.invoke(null, { threadId: "thread" });
    } finally { restore(); }
    expect(plainResult).toBe(42);
    expect(pending(paused).interrupts).toEqual([{ id: expect.any(String), payload: "question" }]);
    expect(resumed).toBe("answer");
    expect(replayed).toBe("answer");
    expect(inheritedReads).toBe(0);
  });

  it.each(["body", "same-task", "separate-tasks", "task-then-body"] as const)(
    "two interrupts in one run are answered in call order across two resumes (%s)", async (placement) => {
      const firstFn = vi.fn(() => interrupt("first question"));
      const firstTask = task("first", firstFn);
      const secondTask = task("second", () => interrupt("second question"));
      const both = () => [interrupt("first question"), interrupt("second question")];
      const bothTask = task("both", both);
      const journal = new InMemoryOmegaDurableTaskJournalStore();
      const makeRun = () => entrypoint({ name: placement, journal }, async () => {
        if (placement === "body") return both();
        if (placement === "same-task") return bothTask();
        const first = await firstTask();
        return [first, placement === "separate-tasks" ? await secondTask() : interrupt("second question")];
      });
      const first = pending(await makeRun().invoke(null, { threadId: "thread" }));
      expect(first.interrupts[0]!.payload).toBe("first question");
      const second = pending(await makeRun().invoke(null, { threadId: "thread", resume: "one" }));
      expect(second.interrupts).toEqual([{ id: expect.any(String), payload: "second question" }]);
      expect(second.interrupts[0]!.id).not.toBe(first.interrupts[0]!.id);
      expect(pending(await makeRun().invoke(null, { threadId: "thread" }))).toEqual(second);
      await expect(makeRun().invoke(null, { threadId: "thread", resume: "two" })).resolves.toEqual(["one", "two"]);
      await expect(makeRun().invoke(null, { threadId: "thread" })).resolves.toEqual(["one", "two"]);
      if (placement === "separate-tasks" || placement === "task-then-body") expect(firstFn).toHaveBeenCalledTimes(2);
    }
  );

  it("a resume value without a pending interrupt is refused", async () => {
    const body = vi.fn(() => "done");
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const run = entrypoint({ name: "plain", journal }, body);
    for (const resume of [null, false, 0, "", "extra"] satisfies JsonValue[]) {
      await expect(run.invoke(null, { threadId: "fresh", resume })).rejects.toMatchObject({ code: "no_pending_interrupt" });
    }
    expect(body).not.toHaveBeenCalled();
    await expect(run.invoke(null, { threadId: "fresh" })).resolves.toBe("done");
    await expect(run.invoke(null, { threadId: "fresh", resume: "extra" })).rejects.toMatchObject({ code: "no_pending_interrupt" });
    expect(body).toHaveBeenCalledTimes(1);
    const ask = entrypoint({ name: "ask", journal }, () => interrupt("question"));
    pending(await ask.invoke(null, { threadId: "pending" }));
    await expect(ask.invoke(null, { threadId: "other", resume: "wrong thread" })).rejects.toMatchObject({ code: "no_pending_interrupt" });
    await expect(run.invoke(null, { threadId: "pending", resume: "wrong entrypoint" })).rejects.toMatchObject({ code: "no_pending_interrupt" });
    await expect(ask.invoke(null, { threadId: "pending", resume: "answer" })).resolves.toBe("answer");
    await expect(ask.invoke(null, { threadId: "pending", resume: "duplicate" })).rejects.toMatchObject({ code: "no_pending_interrupt" });
    await expect(ask.invoke(null, { threadId: "pending" })).resolves.toBe("answer");
  });

  it.each(["await", "catch", "then-chain"] as const)(
    "a task catching an awaited sibling's interrupt does not journal a placeholder and the invocation suspends (%s)", async (placement) => {
      const journal = new InMemoryOmegaDurableTaskJournalStore();
      const first = task("first", () => interrupt("first question"));
      const finishFn = vi.fn(() => "independent");
      const finish = task("finish", finishFn);
      const second = task("second", async (firstPromise: Promise<JsonValue>) => {
        if (placement === "catch") {
          return firstPromise.then(() => interrupt("second question")).catch(() => "swallowed");
        }
        try {
          await (placement === "then-chain" ? firstPromise.then((value) => value) : firstPromise);
          return interrupt("second question");
        } catch { return "swallowed"; }
      });
      const makeRun = () => entrypoint({ name: `dependent-${placement}`, journal }, () => {
        const firstPromise = first();
        return Promise.all([firstPromise, second(firstPromise), finish()]);
      });
      const firstPause = pending(await makeRun().invoke(null, { threadId: "thread" }));
      expect(firstPause.interrupts).toEqual([{ id: expect.any(String), payload: "first question" }]);
      expect(await journal.list({ stepKind: "activity", status: "succeeded" })).toMatchObject([
        { stepId: JSON.stringify(["finish", 0]), result: "independent" }
      ]);
      expect(await journal.list({ stepId: JSON.stringify(["second", 0]), status: "succeeded" })).toEqual([]);
      expect(await journal.list({ status: "failed" })).toEqual([]);
      const secondPause = pending(await makeRun().invoke(null, { threadId: "thread", resume: "one" }));
      expect(secondPause.interrupts).toEqual([{ id: expect.any(String), payload: "second question" }]);
      expect(secondPause.interrupts[0]!.id).not.toBe(firstPause.interrupts[0]!.id);
      await expect(makeRun().invoke(null, { threadId: "thread", resume: "two" }))
        .resolves.toEqual(["one", "two", "independent"]);
      await expect(makeRun().invoke(null, { threadId: "thread" })).resolves.toEqual(["one", "two", "independent"]);
      expect(finishFn).toHaveBeenCalledTimes(1);
      expect((await journal.list({ status: "succeeded" })).some((record) => record.result === "swallowed")).toBe(false);
    }
  );

  it.each(["direct", "Promise.resolve", "Promise.all", "Promise.race"] as const)(
    "rethrowing an awaited sibling interrupt preserves the dependent task's next question (%s)", async (placement) => {
      const journal = new InMemoryOmegaDurableTaskJournalStore();
      const fallback = vi.fn(() => "ordinary-error fallback");
      const first = task("first", () => interrupt("first question"));
      const second = task("second", async (firstPromise: Promise<JsonValue>) => {
        try {
          await firstPromise;
          return interrupt("second question");
        } catch (error) {
          if (isFunctionalInterrupt(error)) throw error;
          return fallback();
        }
      });
      const makeRun = () => entrypoint({ name: `rethrow-${placement}`, journal }, () => {
        const source = first();
        // Native adoption/composition happens in the entrypoint, outside the receiving task.
        const firstPromise = placement === "Promise.resolve" ? Promise.resolve(source)
          : placement === "Promise.all" ? Promise.all([source]).then(([value]) => value!)
          : placement === "Promise.race" ? Promise.race([source]) : source;
        return Promise.all([firstPromise, second(firstPromise)]);
      });
      const firstPause = pending(await makeRun().invoke(null, { threadId: "thread" }));
      expect(firstPause.interrupts).toEqual([{ id: expect.any(String), payload: "first question" }]);
      expect(await journal.list({ stepKind: "activity", status: "succeeded" })).toEqual([]);
      expect(await journal.list({ status: "failed" })).toEqual([]);
      const secondPause = pending(await makeRun().invoke(null, { threadId: "thread", resume: "one" }));
      expect(secondPause.interrupts).toEqual([{ id: expect.any(String), payload: "second question" }]);
      expect(secondPause.interrupts[0]!.id).not.toBe(firstPause.interrupts[0]!.id);
      expect(await journal.list({ stepId: JSON.stringify(["second", 0]), status: "succeeded" })).toEqual([]);
      await expect(makeRun().invoke(null, { threadId: "thread", resume: "two" })).resolves.toEqual(["one", "two"]);
      await expect(makeRun().invoke(null, { threadId: "thread" })).resolves.toEqual(["one", "two"]);
      expect(fallback).not.toHaveBeenCalled();
      expect(await journal.list({ status: "failed" })).toEqual([]);
    }
  );

  it.each(["before", "during"] as const)(
    "a journal-store save that throws %s drain rejects the invoke", async (timing) => {
      const saveStarted = deferred(), releaseSave = deferred(), handled = deferred(), interrupted = deferred();
      const failure = new Error("sibling success could not be persisted");
      let rejectOnce = true;
      class FailingJournal extends InMemoryOmegaDurableTaskJournalStore {
        override async save(input: OmegaDurableTaskJournalRecordInput) {
          if (rejectOnce && input.stepId === JSON.stringify(["finish", 0]) && input.status === "succeeded") {
            rejectOnce = false;
            saveStarted.resolve();
            await releaseSave.promise;
            throw failure;
          }
          return super.save(input);
        }
      }
      const journal = new FailingJournal();
      const finishFn = vi.fn(() => "finished");
      const finish = task("finish", finishFn);
      const ask = task("ask", async () => {
        await (timing === "before" ? handled.promise : saveStarted.promise);
        try { return interrupt("question"); } finally { interrupted.resolve(); }
      });
      const run = entrypoint({ name: "failed-drain", journal }, () => Promise.all([
        finish().catch(() => { handled.resolve(); return "handled storage failure"; }), ask()
      ]));
      const invocation = run.invoke(null, { threadId: "thread" });
      // Observe both branches immediately; assert after releasing every gate, even on the RED revision.
      const outcome = invocation.then((value) => ({ value }), (error: unknown) => ({ error }));
      try {
        await saveStarted.promise;
        if (timing === "during") {
          await interrupted.promise;
          await new Promise<void>((resolve) => { setImmediate(resolve); });
        }
      } finally { releaseSave.resolve(); }
      expect(await outcome).toEqual({ error: failure });
      await expect(invocation).rejects.toBe(failure);
      expect(finishFn).toHaveBeenCalledTimes(1);
      expect(await journal.list({ stepId: JSON.stringify(["finish", 0]), status: "succeeded" })).toEqual([]);
    }
  );

  it("isFunctionalInterrupt identifies control flow for rethrow without accepting ordinary errors", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    let caught: unknown;
    const ask = task("ask", () => {
      try { return interrupt("question"); } catch (error) {
        caught = error;
        if (isFunctionalInterrupt(error)) throw error;
        return "ordinary fallback";
      }
    });
    const run = entrypoint({ name: "guard", journal }, () => ask());
    const paused = pending(await run.invoke(null, { threadId: "thread" }));
    expect(isFunctionalInterrupt(caught)).toBe(true);
    for (const ordinary of [new Error("ordinary"), null, undefined, "error", {}, paused]) {
      expect(isFunctionalInterrupt(ordinary)).toBe(false);
    }
    try { interrupt("outside"); } catch (error) { expect(isFunctionalInterrupt(error)).toBe(false); }
    expect(await journal.list({ status: "succeeded" })).toEqual([]);
    await expect(run.invoke(null, { threadId: "thread", resume: "answer" })).resolves.toBe("answer");
  });

  it("rejects interrupt calls outside an active entrypoint with a typed error", () => {
    expect(() => interrupt("question")).toThrow(FunctionalInterruptError);
    try { interrupt("question"); } catch (error) {
      expect(error).toMatchObject({ code: "outside_entrypoint" });
    }
  });
});

describe("native promise inputs to functional tasks", () => {
  it.each(["Promise.resolve", "Promise.all", "Promise.race", "array element"] as const)(
    "a task that swallows a sibling interrupt received through %s does not journal its fallback", async (placement) => {
      const journal = new InMemoryOmegaDurableTaskJournalStore();
      const first = task("first", () => interrupt("first question"));
      const secondFn = vi.fn(async (input: Promise<JsonValue> | Promise<JsonValue>[]) => {
        try {
          await (Array.isArray(input) ? Promise.all(input) : input);
          return interrupt("second question");
        } catch { return "swallowed"; }
      });
      const second = task("second", secondFn);
      const makeRun = () => entrypoint({ name: `native-input-${placement}`, journal }, () => {
        const source = first();
        // Native adoption/composition happens in the entrypoint, outside the receiving task.
        const composed = placement === "Promise.all" ? Promise.all([source]).then(([value]) => value!)
          : placement === "Promise.race" ? Promise.race([source]) : Promise.resolve(source);
        return Promise.all([composed, second(placement === "array element" ? [composed] : composed)]);
      });
      const firstPause = pending(await makeRun().invoke(null, { threadId: "thread" }));
      expect(firstPause.interrupts).toEqual([{ id: expect.any(String), payload: "first question" }]);
      expect(await journal.list({ stepKind: "activity", status: "succeeded" })).toEqual([]);
      expect(await journal.list({ status: "failed" })).toEqual([]);
      const secondPause = pending(await makeRun().invoke(null, { threadId: "thread", resume: "one" }));
      expect(secondPause.interrupts).toEqual([{ id: expect.any(String), payload: "second question" }]);
      expect(secondPause.interrupts[0]!.id).not.toBe(firstPause.interrupts[0]!.id);
      await expect(makeRun().invoke(null, { threadId: "thread", resume: "two" })).resolves.toEqual(["one", "two"]);
      await expect(makeRun().invoke(null, { threadId: "thread" })).resolves.toEqual(["one", "two"]);
      expect((await journal.list({ status: "succeeded" })).some((record) => record.result === "swallowed")).toBe(false);
    }
  );

  it("a task that swallows a native-input interrupt and then asks its own question does not record that question", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const first = task("first", () => interrupt("first question"));
    const second = task("second", async (input: Promise<JsonValue>) => {
      try { await input; } catch { /* swallowed */ }
      return interrupt("second question");
    });
    const makeRun = () => entrypoint({ name: "native-input-swallow-then-interrupt", journal }, () => {
      const composed = Promise.resolve(first());
      return Promise.all([composed, second(composed)]);
    });
    const firstPause = pending(await makeRun().invoke(null, { threadId: "thread" }));
    expect(firstPause.interrupts).toEqual([{ id: expect.any(String), payload: "first question" }]);
    const secondPause = pending(await makeRun().invoke(null, { threadId: "thread", resume: "one" }));
    expect(secondPause.interrupts).toEqual([{ id: expect.any(String), payload: "second question" }]);
    await expect(makeRun().invoke(null, { threadId: "thread", resume: "two" })).resolves.toEqual(["one", "two"]);
  });

  it("a fulfilled native promise argument journals the task result once", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    const echoFn = vi.fn(async (input: Promise<string>) => `got ${await input}`);
    const echo = task("echo", echoFn);
    const makeRun = () => entrypoint({ name: "native-input-fulfilled", journal }, () => echo(Promise.resolve("value")));
    await expect(makeRun().invoke(null, { threadId: "thread" })).resolves.toBe("got value");
    await expect(makeRun().invoke(null, { threadId: "thread" })).resolves.toBe("got value");
    expect(echoFn).toHaveBeenCalledTimes(1);
    expect(await journal.list({ stepKind: "activity", status: "succeeded" })).toMatchObject([{ result: "got value" }]);
  });

  it("an ordinary rejection of a native promise argument still reaches the task's catch and its fallback is journaled", async () => {
    const journal = new InMemoryOmegaDurableTaskJournalStore();
    let caught: unknown;
    const guardedFn = vi.fn(async (input: Promise<string>) => {
      try { return await input; } catch (error) { caught = error; return "fallback"; }
    });
    const guarded = task("guarded", guardedFn);
    let calls = 0;
    const makeRun = () => entrypoint({ name: "native-input-ordinary-rejection", journal }, () => {
      const input = calls++ === 0
        ? new Promise<string>((_, reject) => { setImmediate(() => reject(new Error("ordinary"))); })
        : Promise.resolve("replayed");
      return guarded(input);
    });
    await expect(makeRun().invoke(null, { threadId: "thread" })).resolves.toBe("fallback");
    expect(caught).toEqual(new Error("ordinary"));
    expect(await journal.list({ stepKind: "activity", status: "succeeded" })).toMatchObject([{ result: "fallback" }]);
    await expect(makeRun().invoke(null, { threadId: "thread" })).resolves.toBe("fallback");
    expect(guardedFn).toHaveBeenCalledTimes(1);
  });
});
