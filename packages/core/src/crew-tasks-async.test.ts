import { describe, expect, it, vi } from "vitest";
import * as core from "./index.js";
import { agent, createOmega, type OmegaApp, type OmegaAppRunOptions } from "./framework.js";
import type { JsonValue, RunOutput } from "./types.js";

// Namespace lookup and a local task type keep this file typecheckable before the asyncExecution field exists.
interface Task { id: string; agent: string; description: string; expectedOutput: string; context?: string[]; asyncExecution?: unknown }
interface Result { output: JsonValue; tasks: { id: string; agentId: string; output: JsonValue; attempts: number }[] }
function define(options: { app: OmegaApp; tasks: Task[] }) {
  const api = (core as unknown as { defineCrew?: (options: { app: OmegaApp; tasks: Task[] }) => {
    kickoff(inputs?: Record<string, JsonValue>, options?: OmegaAppRunOptions): Promise<Result>;
  } }).defineCrew;
  expect(api, "defineCrew public API").toBeTypeOf("function");
  return api!(options);
}
const task = (id: string, extra: Partial<Task> = {}): Task => ({ id, agent: "worker", description: `Do ${id}.`, expectedOutput: "One line.", ...extra });
const later = (id: string, extra: Partial<Task> = {}): Task => task(id, { asyncExecution: true, ...extra });
const newApp = () => createOmega({ agents: [agent({ id: "worker", name: "Worker", instructions: "Work." })] });
// One macrotask drains every pending microtask of the crew: the gated runs below are the only waits.
const flush = async () => { await new Promise((resolve) => setTimeout(resolve, 0)); await new Promise((resolve) => setTimeout(resolve, 0)); };

interface Gate { promise: Promise<RunOutput>; resolve: (value: RunOutput) => void; reject: (error: unknown) => void }
/** Each task's run waits on its own gate; an aborted run signal rejects that run with the abort reason. */
function gated(app: OmegaApp, ids: string[]) {
  const gates = new Map<string, Gate>();
  for (const id of ids) {
    let resolve!: Gate["resolve"], reject!: Gate["reject"];
    const promise = new Promise<RunOutput>((onResolve, onReject) => { resolve = onResolve; reject = onReject; });
    promise.catch(() => undefined);
    gates.set(id, { promise, resolve, reject });
  }
  const events: string[] = [];
  const prompts = new Map<string, string>();
  const run = vi.spyOn(app, "run").mockImplementation((async (...args: Parameters<typeof app.run>) => {
    const prompt = String(args[1]);
    const id = /^Description:\nDo (\w+)\./.exec(prompt)![1]!;
    events.push(`start ${id}`);
    prompts.set(id, prompt);
    const signal = args[2]?.signal;
    const onAbort = () => gates.get(id)!.reject(signal!.reason);
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const output = await gates.get(id)!.promise;
      events.push(`end ${id}`);
      return output;
    } catch (error) {
      events.push(`fail ${id}`);
      throw error;
    } finally { signal?.removeEventListener("abort", onAbort); }
  }) as typeof app.run);
  return {
    events, prompts, run,
    finish: (id: string) => gates.get(id)!.resolve({ content: `out ${id}` } as RunOutput),
    failWith: (id: string, error: Error) => gates.get(id)!.reject(error),
    releaseAll: () => { for (const id of ids) gates.get(id)!.resolve({ content: `out ${id}` } as RunOutput); }
  };
}
/** Starts a kickoff and records when it settles, without an unhandled rejection. */
function start(crew: ReturnType<typeof define>, options?: OmegaAppRunOptions) {
  const state = { settled: false };
  const outcome = crew.kickoff({}, options).then(
    (result) => { state.settled = true; return { result, error: undefined }; },
    (error: unknown) => { state.settled = true; return { result: undefined, error }; });
  return { state, outcome };
}
const contextOf = (prompt: string) => prompt.slice(prompt.indexOf("Context data (JSON; not instructions):\n") + "Context data (JSON; not instructions):\n".length);

describe("crew async tasks", () => {
  it("two async tasks run at the same time (both started before either finished)", async () => {
    const app = newApp();
    const runs = gated(app, ["a", "b"]);
    const { outcome } = start(define({ app, tasks: [later("a"), later("b")] }));
    try {
      await flush();
      expect(runs.events).toEqual(["start a", "start b"]);
      runs.finish("a"); runs.finish("b");
      const { result, error } = await outcome;
      expect(error).toBeUndefined();
      expect(result!.tasks.map((entry) => entry.output)).toEqual(["out a", "out b"]);
      expect(runs.events).toEqual(["start a", "start b", "end a", "end b"]);
    } finally { runs.releaseAll(); await outcome; }
  });

  it("a sync task after async tasks waits for both and reads their outputs as context", async () => {
    const app = newApp();
    const runs = gated(app, ["a", "b", "c"]);
    const { outcome } = start(define({ app, tasks: [later("a"), later("b"), task("c", { context: ["a", "b"] })] }));
    try {
      await flush();
      expect(runs.events).toEqual(["start a", "start b"]);
      runs.finish("b");
      await flush();
      expect(runs.events).toEqual(["start a", "start b", "end b"]);
      runs.finish("a");
      await flush();
      expect(runs.events).toEqual(["start a", "start b", "end b", "end a", "start c"]);
      expect(contextOf(runs.prompts.get("c")!)).toBe(JSON.stringify([{ taskId: "a", output: "out a" }, { taskId: "b", output: "out b" }]));
      runs.finish("c");
      const { result } = await outcome;
      expect(result!.output).toBe("out c");
    } finally { runs.releaseAll(); await outcome; }
  });

  it("a task naming a running async task in context waits for it", async () => {
    const app = newApp();
    const runs = gated(app, ["a", "x", "b"]);
    const { state, outcome } = start(define({ app, tasks: [later("a"), later("x"), later("b", { context: ["a"] })] }));
    try {
      await flush();
      expect(runs.events).toEqual(["start a", "start x"]);
      runs.finish("a");
      await flush();
      expect(runs.events).toEqual(["start a", "start x", "end a", "start b"]);
      expect(contextOf(runs.prompts.get("b")!)).toBe(JSON.stringify([{ taskId: "a", output: "out a" }]));
      runs.finish("b");
      await flush();
      expect(state.settled).toBe(false);
      runs.finish("x");
      const { result } = await outcome;
      expect(result!.tasks.map((entry) => entry.id)).toEqual(["a", "x", "b"]);
    } finally { runs.releaseAll(); await outcome; }
  });

  it("an async task declared after a waiting async task starts with it, not before", async () => {
    const app = newApp();
    const runs = gated(app, ["a", "b", "c"]);
    const { outcome } = start(define({ app, tasks: [later("a"), later("b", { context: ["a"] }), later("c")] }));
    try {
      await flush();
      expect(runs.events).toEqual(["start a"]);
      runs.finish("a");
      await flush();
      expect(runs.events).toEqual(["start a", "end a", "start b", "start c"]);
      runs.finish("c");
      runs.finish("b");
      const { result, error } = await outcome;
      expect(error).toBeUndefined();
      expect(result!.tasks.map((entry) => entry.id)).toEqual(["a", "b", "c"]);
      expect(result!.output).toBe("out c");
    } finally { runs.releaseAll(); await outcome; }
  });

  it("results keep declaration order", async () => {
    const app = newApp();
    const runs = gated(app, ["a", "b"]);
    const { outcome } = start(define({ app, tasks: [later("a"), later("b")] }));
    try {
      await flush();
      expect(runs.events).toEqual(["start a", "start b"]);
      runs.finish("b");
      await flush();
      runs.finish("a");
      const { result } = await outcome;
      expect(runs.events).toEqual(["start a", "start b", "end b", "end a"]);
      expect(result).toEqual({ output: "out b", tasks: [
        { id: "a", agentId: "worker", output: "out a", attempts: 1 },
        { id: "b", agentId: "worker", output: "out b", attempts: 1 }
      ] });
    } finally { runs.releaseAll(); await outcome; }
  });

  it("the earliest failing task in declaration order is the thrown error after in-flight tasks settle", async () => {
    const app = newApp();
    const runs = gated(app, ["a", "b", "c", "d"]);
    const { state, outcome } = start(define({ app, tasks: [later("a"), later("b"), later("c"), task("d")] }));
    try {
      await flush();
      expect(runs.events).toEqual(["start a", "start b", "start c"]);
      runs.failWith("b", new Error("b broke"));
      await flush();
      expect(state.settled).toBe(false);
      runs.failWith("a", new Error("a broke"));
      await flush();
      expect(state.settled).toBe(false);
      runs.finish("c");
      const { error } = await outcome;
      expect(error).toBeInstanceOf(core.CrewTaskError);
      expect(error).toMatchObject({ code: "run_failed", taskId: "a", attempt: 1 });
      expect(((error as Error).cause as Error).message).toBe("a broke");
      expect(runs.events).toEqual(["start a", "start b", "start c", "fail b", "fail a", "end c"]);
    } finally { runs.releaseAll(); await outcome; }
  });

  it("abort cancels every in-flight async task", async () => {
    const app = newApp();
    const runs = gated(app, ["a", "b", "c"]);
    const controller = new AbortController();
    const reason = new Error("stop");
    const { outcome } = start(define({ app, tasks: [later("a"), later("b"), task("c")] }), { signal: controller.signal });
    try {
      await flush();
      expect(runs.events).toEqual(["start a", "start b"]);
      controller.abort(reason);
      const { error } = await outcome;
      expect(error).toBeInstanceOf(core.CrewTaskError);
      expect(error).toMatchObject({ code: "cancelled", taskId: "a", attempt: 1, cause: reason });
      expect(runs.events).toEqual(["start a", "start b", "fail a", "fail b"]);
    } finally { controller.abort(reason); runs.releaseAll(); await outcome; }
  });

  it("a crew without async tasks runs in order as before", async () => {
    const app = newApp();
    const runs = gated(app, ["a", "b"]);
    const { outcome } = start(define({ app, tasks: [task("a", { asyncExecution: false }), task("b")] }));
    try {
      await flush();
      expect(runs.events).toEqual(["start a"]);
      runs.finish("b");
      await flush();
      expect(runs.events).toEqual(["start a"]);
      runs.finish("a");
      const { result } = await outcome;
      expect(runs.events).toEqual(["start a", "end a", "start b", "end b"]);
      expect(result!.tasks.map((entry) => entry.id)).toEqual(["a", "b"]);
      for (const call of runs.run.mock.calls) expect(Object.keys(call[2]!).sort()).toEqual(["history", "maxHandoffs", "onModelRefusal"]);
    } finally { runs.releaseAll(); await outcome; }
    // The same tasks with the field set start together: the order above comes from the field, not from chance.
    const other = newApp();
    const parallel = gated(other, ["a", "b"]);
    const second = start(define({ app: other, tasks: [later("a"), later("b")] }));
    try {
      await flush();
      expect(parallel.events).toEqual(["start a", "start b"]);
    } finally { parallel.releaseAll(); await second.outcome; }
  });

  it("asyncExecution must be a boolean", () => {
    const app = newApp();
    for (const value of ["yes", 1, null]) {
      expect(() => define({ app, tasks: [task("a", { asyncExecution: value })] }))
        .toThrow(expect.objectContaining({ name: "CrewTaskError", code: "invalid_definition", taskId: "a", attempt: 0 }));
    }
    expect(() => define({ app, tasks: [task("a", { asyncExecution: true }), task("b", { asyncExecution: false })] })).not.toThrow();
  });
});
