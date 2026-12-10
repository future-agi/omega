import { describe, expect, it, vi } from "vitest";
import * as core from "./index.js";
import { InMemoryOmegaDurableTaskJournalStore, type OmegaDurableTaskJournalStore } from "./durable-task-journal-store.js";
import * as functionalStream from "./functional-stream.js";
import type { EntrypointTaskEvent } from "./functional-stream.js";
import type { AgentSpec, JsonValue, ModelProvider } from "./types.js";

// Namespace access types `stream` loosely; the functional-stream.js namespace import reads the exported limit.
interface Suspended { status: "suspended"; interrupts: { id: string; payload: JsonValue }[] }
interface StreamOptions { threadId: string; signal?: AbortSignal; resume?: JsonValue; streamMode?: unknown }
interface Streamed extends AsyncGenerator<unknown, void, unknown> { [Symbol.asyncDispose](): Promise<void> }
interface Handle {
  invoke(input: unknown, options: { threadId: string; signal?: AbortSignal; resume?: JsonValue }): Promise<unknown>;
  getState(options: { threadId: string }): Promise<{ previous?: JsonValue; tasks: { stepId: string; status: string; result?: JsonValue }[] }>;
  stream(input: unknown, options: StreamOptions): Streamed;
}
const { createOmega, entrypoint, interrupt, reportModelStreamEvent, reportToolProgress, task } = core as unknown as {
  createOmega(options: { providers: ModelProvider[]; agents: AgentSpec[]; tools: []; defaultAgent: string }): {
    run(input: string, options: { onModelStreamEvent: unknown }): Promise<unknown>;
  };
  entrypoint(options: { name: string; journal?: OmegaDurableTaskJournalStore; stateJournal?: OmegaDurableTaskJournalStore }, fn: (input: unknown) => unknown): Handle;
  reportModelStreamEvent(event: unknown, context: unknown): void;
  interrupt(payload: JsonValue): JsonValue;
  reportToolProgress(update: JsonValue): boolean;
  task<Result>(name: string, fn: () => Result | Promise<Result>): () => Promise<Result>;
};

const THREAD = "t-1";
const PATH = ["alpha-flow"];
// streamWorkflow's unknown-mode text (stream-modes.ts) for a given mode, copied so this file loads before that module exists.
const unknownModeText = (mode: string) => `Unknown stream mode: ${mode}`;
const update = (nodeId: string, output: unknown) => ({ path: PATH, nodeId, output });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function collect(stream: AsyncIterable<unknown>): Promise<unknown[]> {
  const chunks: unknown[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

function fixture() {
  const journal = new InMemoryOmegaDurableTaskJournalStore();
  const firstFn = vi.fn(() => ({ n: 1 }));
  const secondFn = vi.fn(() => ({ n: 2 }));
  return { journal, firstFn, secondFn, first: task("first", firstFn), second: task("second", secondFn) };
}

describe("entrypoint stream", () => {
  it("stream with no streamMode yields { path, nodeId, output } for each finished task, then the return with the entrypoint name as nodeId", async () => {
    const { journal, first, second } = fixture();
    const run = entrypoint({ name: "alpha-flow", journal }, async () => ({ a: await first(), b: await second() }));
    const chunks = await collect(run.stream(null, { threadId: THREAD }));
    expect(chunks).toEqual([update("first", { n: 1 }), update("second", { n: 2 }), update("alpha-flow", { a: { n: 1 }, b: { n: 2 } })]);
  });

  it("streamMode values yields { path, state } once, with the value invoke returns as state", async () => {
    const { journal, first, second } = fixture();
    const run = entrypoint({ name: "alpha-flow", journal }, async () => ({ a: await first(), b: await second() }));
    const chunks = await collect(run.stream(null, { threadId: THREAD, streamMode: "values" }));
    expect(chunks).toEqual([{ path: PATH, state: { a: { n: 1 }, b: { n: 2 } } }]);
    // Previous state is saved before the value chunk is delivered.
    expect((await run.getState({ threadId: THREAD })).previous).toEqual({ a: { n: 1 }, b: { n: 2 } });
  });

  it("custom yields reportToolProgress values from the entrypoint body and its tasks in order", async () => {
    const first = task("first", () => { reportToolProgress("first-1"); return { n: 1 }; });
    const second = task("second", () => { reportToolProgress({ step: "second-1" }); return { n: 2 }; });
    const run = entrypoint({ name: "alpha-flow" }, async () => {
      reportToolProgress("body-1");
      await first();
      reportToolProgress("body-2");
      await second();
      return "end";
    });
    const chunks = await collect(run.stream(null, { threadId: THREAD, streamMode: "custom" }));
    expect(chunks).toEqual(["body-1", "first-1", "body-2", { step: "second-1" }]);
  });

  it("a list of modes yields { mode, chunk } pairs for the listed modes only, the final update before values", async () => {
    const first = task("first", () => { reportToolProgress("progress"); return { n: 1 }; });
    const run = entrypoint({ name: "alpha-flow" }, async () => ({ a: await first() }));
    const chunks = await collect(run.stream(null, { threadId: THREAD, streamMode: ["values", "updates"] }));
    expect(chunks).toEqual([
      { mode: "updates", chunk: update("first", { n: 1 }) },
      { mode: "updates", chunk: update("alpha-flow", { a: { n: 1 } }) },
      { mode: "values", chunk: { path: PATH, state: { a: { n: 1 } } } }
    ]);
  });

  it("a repeated mode counts once and yields each chunk once", async () => {
    const first = task("first", () => ({ n: 1 }));
    const run = entrypoint({ name: "alpha-flow" }, async () => ({ a: await first() }));
    const chunks = await collect(run.stream(null, { threadId: THREAD, streamMode: ["updates", "updates"] }));
    expect(chunks).toEqual([
      { mode: "updates", chunk: update("first", { n: 1 }) },
      { mode: "updates", chunk: update("alpha-flow", { a: { n: 1 } }) }
    ]);
  });

  it("debug yields started and succeeded events with getState's step ids, and failed for a task that throws", async () => {
    const { journal, first, second } = fixture();
    const run = entrypoint({ name: "alpha-flow", journal }, async () => ({ a: await first(), b: await second() }));
    const events = await collect(run.stream(null, { threadId: THREAD, streamMode: "debug" })) as EntrypointTaskEvent[];
    const steps = (await run.getState({ threadId: THREAD })).tasks.map((step) => step.stepId);
    expect(steps).toHaveLength(2);
    expect(events).toEqual([
      { name: "first", stepId: steps[0], status: "started" },
      { name: "first", stepId: steps[0], status: "succeeded", result: { n: 1 } },
      { name: "second", stepId: steps[1], status: "started" },
      { name: "second", stepId: steps[1], status: "succeeded", result: { n: 2 } }
    ]);

    const boom = task("boom", () => { throw new Error("boom"); });
    const failing = entrypoint({ name: "beta-flow" }, async () => boom());
    const seen: EntrypointTaskEvent[] = [];
    await expect((async () => { for await (const event of failing.stream(null, { threadId: THREAD, streamMode: "debug" })) seen.push(event as EntrypointTaskEvent); })())
      .rejects.toThrow("boom");
    const [step] = (await failing.getState({ threadId: THREAD })).tasks;
    expect(seen).toEqual([
      { name: "boom", stepId: step!.stepId, status: "started" },
      { name: "boom", stepId: step!.stepId, status: "failed" }
    ]);
  });

  it("a suspension yields an update with nodeId __interrupt__ and invoke's interrupts as output, and values yields the suspended envelope as state; a resumed stream completes", async () => {
    const { journal, first } = fixture();
    const run = entrypoint({ name: "alpha-flow", journal }, async () => {
      const a = await first();
      return { a, answer: interrupt({ question: "Continue?" }) };
    });
    const chunks = await collect(run.stream(null, { threadId: THREAD, streamMode: ["updates", "values"] })) as { mode: string; chunk: unknown }[];
    expect(chunks.map((entry) => entry.mode)).toEqual(["updates", "updates", "values"]);
    expect(chunks[0]!.chunk).toEqual(update("first", { n: 1 }));
    const values = chunks[2]!.chunk as { path: string[]; state: Suspended };
    expect(values.path).toEqual(PATH);
    const envelope = values.state;
    expect(envelope.status).toBe("suspended");
    expect(envelope.interrupts).toEqual([{ id: expect.any(String), payload: { question: "Continue?" } }]);
    expect(chunks[1]!.chunk).toEqual(update("__interrupt__", envelope.interrupts));

    const resumed = await collect(run.stream(null, { threadId: THREAD, resume: "yes" }));
    expect(resumed).toEqual([update("alpha-flow", { a: { n: 1 }, answer: "yes" })]);
  });

  it("a streamed run leaves the same previous state and task steps as invoke", async () => {
    const streamed = fixture();
    const invoked = fixture();
    const body = (tasks: ReturnType<typeof fixture>) => async () => ({ a: await tasks.first(), b: await tasks.second() });
    const viaStream = entrypoint({ name: "alpha-flow", journal: streamed.journal }, body(streamed));
    const viaInvoke = entrypoint({ name: "alpha-flow", journal: invoked.journal }, body(invoked));
    expect(await collect(viaStream.stream(null, { threadId: THREAD }))).toHaveLength(3);
    await viaInvoke.invoke(null, { threadId: THREAD });
    expect(await viaStream.getState({ threadId: THREAD })).toEqual(await viaInvoke.getState({ threadId: THREAD }));
    expect((await viaStream.getState({ threadId: THREAD })).previous).toEqual({ a: { n: 1 }, b: { n: 2 } });
  });

  it("tasks replayed from the journal yield no update on the next stream", async () => {
    const { journal, firstFn, secondFn, first, second } = fixture();
    const run = entrypoint({ name: "alpha-flow", journal }, async () => ({ a: await first(), b: await second() }));
    expect(await collect(run.stream(null, { threadId: THREAD }))).toHaveLength(3);
    const again = await collect(run.stream(null, { threadId: THREAD }));
    expect(again).toEqual([update("alpha-flow", { a: { n: 1 }, b: { n: 2 } })]);
    expect(firstFn).toHaveBeenCalledTimes(1);
    expect(secondFn).toHaveBeenCalledTimes(1);
  });

  it("a task error throws from the iterator after earlier chunks and leaves previous unchanged", async () => {
    const { journal, first } = fixture();
    const extra = task("extra", () => ({ n: 3 }));
    const boom = task("boom", () => { throw new Error("boom"); });
    const run = entrypoint({ name: "alpha-flow", journal }, async (input) => {
      await first();
      if (input === "fail") { await extra(); await boom(); }
      return { saved: true };
    });
    await run.invoke("ok", { threadId: THREAD });
    const stream = run.stream("fail", { threadId: THREAD });
    expect(await stream.next()).toEqual({ done: false, value: update("extra", { n: 3 }) });
    await expect(stream.next()).rejects.toThrow("boom");
    expect((await run.getState({ threadId: THREAD })).previous).toEqual({ saved: true });
  });

  it("breaking after the first update aborts the run: the second task does not run and previous stays unset", async () => {
    const { journal, secondFn, first, second } = fixture();
    const gate = deferred();
    const settled = deferred();
    const run = entrypoint({ name: "alpha-flow", journal }, async () => {
      try {
        await first();
        await gate.promise;
        await second();
        return "end";
      } finally { settled.resolve(); }
    });
    const seen: unknown[] = [];
    for await (const chunk of run.stream(null, { threadId: THREAD })) { seen.push(chunk); break; }
    expect(seen).toEqual([update("first", { n: 1 })]);
    gate.resolve();
    await settled.promise;
    expect(secondFn).not.toHaveBeenCalled();
    expect((await run.getState({ threadId: THREAD })).previous).toBeUndefined();
  });

  it("return() and asyncDispose before the end abort the run and settle without throwing", async () => {
    for (const leave of ["return", "dispose"] as const) {
      const { journal, secondFn, first, second } = fixture();
      const gate = deferred();
      const settled = deferred();
      const run = entrypoint({ name: "alpha-flow", journal }, async () => {
        try {
          await first();
          await gate.promise;
          await second();
          return "end";
        } finally { settled.resolve(); }
      });
      const stream = run.stream(null, { threadId: THREAD });
      expect(await stream.next()).toEqual({ done: false, value: update("first", { n: 1 }) });
      if (leave === "return") expect(await stream.return()).toEqual({ done: true, value: undefined });
      else await stream[Symbol.asyncDispose]();
      expect(await stream.next()).toEqual({ done: true, value: undefined });
      gate.resolve();
      await settled.promise;
      expect(secondFn).not.toHaveBeenCalled();
      expect((await run.getState({ threadId: THREAD })).previous).toBeUndefined();
    }
  });

  it("a caller signal aborted mid-run throws its reason from the iterator", async () => {
    const { journal, secondFn, first, second } = fixture();
    const gate = deferred();
    const run = entrypoint({ name: "alpha-flow", journal }, async () => {
      await first();
      await gate.promise;
      return second();
    });
    const controller = new AbortController();
    const reason = new Error("stop now");
    const stream = run.stream(null, { threadId: THREAD, signal: controller.signal });
    expect(await stream.next()).toEqual({ done: false, value: update("first", { n: 1 }) });
    controller.abort(reason);
    gate.resolve();
    await expect(stream.next()).rejects.toBe(reason);
    expect(secondFn).not.toHaveBeenCalled();
  });

  it("an unknown mode, a non-string or an empty list throws a TypeError naming the mode or streamMode before the body runs", async () => {
    const body = vi.fn(() => "end");
    const run = entrypoint({ name: "alpha-flow" }, body);
    expect(await collect(run.stream(null, { threadId: THREAD, streamMode: "values" }))).toEqual([{ path: PATH, state: "end" }]);
    body.mockClear();
    const bad: unknown[] = ["bogus-mode", 7, null, {}, [], ["updates", "bogus-mode"], [3]];
    for (const streamMode of bad) {
      let error: unknown;
      try { run.stream(null, { threadId: THREAD, streamMode }); } catch (caught) { error = caught; }
      expect(error).toBeInstanceOf(TypeError);
      expect((error as Error).message).toMatch(/^Unknown stream mode: |streamMode/);
    }
    expect(body).not.toHaveBeenCalled();
  });

  it("an unknown mode throws exactly streamWorkflow's unknown-mode TypeError", () => {
    const body = vi.fn(() => "end");
    const run = entrypoint({ name: "alpha-flow" }, body);
    const cases: [unknown, string][] = [["bogus-mode", "bogus-mode"], [["updates", "bogus-mode"], "bogus-mode"], [7, "7"]];
    for (const [streamMode, shown] of cases) {
      let error: unknown;
      try { run.stream(null, { threadId: THREAD, streamMode }); } catch (caught) { error = caught; }
      expect(error).toBeInstanceOf(TypeError);
      expect((error as Error).message).toBe(unknownModeText(shown));
    }
    expect(body).not.toHaveBeenCalled();
  });

  it("messages, tasks and checkpoints are accepted at the call and the body runs once", async () => {
    for (const streamMode of ["messages", "tasks", "checkpoints", ["updates", "messages"]] as unknown[]) {
      const body = vi.fn(() => "end");
      const run = entrypoint({ name: "alpha-flow" }, body);
      await collect(run.stream(null, { threadId: THREAD, streamMode }));
      expect(body).toHaveBeenCalledTimes(1);
    }
  });

  it("messages yields { path, nodeId, event, context } per reported event, nodeId the task name or the entrypoint name in the body", async () => {
    const inTask = { kind: "model.stream.delta", content: "from-task" };
    const inBody = { kind: "model.stream.delta", content: "from-body" };
    const context = { turn: 1, model: "echo-fixture" };
    const first = task("first", () => { reportModelStreamEvent(inTask, context); return { n: 1 }; });
    const run = entrypoint({ name: "alpha-flow" }, async () => {
      reportModelStreamEvent(inBody, context);
      await first();
      return "end";
    });
    const chunks = await collect(run.stream(null, { threadId: THREAD, streamMode: "messages" }));
    expect(chunks).toEqual([
      { path: PATH, nodeId: "alpha-flow", event: inBody, context },
      { path: PATH, nodeId: "first", event: inTask, context }
    ]);
  });

  it("messages carries an agent run's model events through reportModelStreamEvent", async () => {
    const provider: ModelProvider = {
      id: "echo-fixture", supports: ["text"],
      async generate() { return { content: "scripted answer" }; },
      async *stream() {
        yield { kind: "model.stream.delta", content: "scripted answer" };
        yield { kind: "model.stream.completed", response: { content: "scripted answer" } };
      }
    };
    const helper: AgentSpec = {
      id: "helper", name: "Helper", instructions: "Answer.", model: provider.id, tools: [],
      sandbox: { mode: "none" }, learning: { mode: "off" }
    };
    const app = createOmega({ providers: [provider], agents: [helper], tools: [], defaultAgent: "helper" });
    const ask = task("ask", async () => {
      await app.run("go", { onModelStreamEvent: reportModelStreamEvent });
      return "done";
    });
    const run = entrypoint({ name: "alpha-flow" }, async () => ask());
    const chunks = await collect(run.stream(null, { threadId: THREAD, streamMode: "messages" })) as { path: string[]; nodeId: string; event: { kind: string; content?: string }; context: { model: unknown } }[];
    const delta = chunks.find((chunk) => chunk.event.kind === "model.stream.delta");
    expect(delta).toBeDefined();
    expect(delta!.path).toEqual(PATH);
    expect(delta!.nodeId).toBe("ask");
    expect(delta!.event.content).toBe("scripted answer");
    expect(typeof delta!.context.model).toBe("string");
  });

  it("messages skips synthetic events; reportModelStreamEvent outside a stream does nothing", async () => {
    const context = { turn: 1, model: "echo-fixture" };
    expect(() => reportModelStreamEvent({ kind: "model.stream.delta", content: "alone" }, context)).not.toThrow();
    const real = { kind: "model.stream.delta", content: "real" };
    const run = entrypoint({ name: "alpha-flow" }, async () => {
      reportModelStreamEvent({ kind: "model.stream.delta", content: "copy", metadata: { synthetic: true } }, context);
      reportModelStreamEvent(real, context);
      return "end";
    });
    const chunks = await collect(run.stream(null, { threadId: THREAD, streamMode: "messages" }));
    expect(chunks).toEqual([{ path: PATH, nodeId: "alpha-flow", event: real, context }]);
  });

  it("tasks yields { channel, path, nodeId, status, stepId } for started, succeeded and failed", async () => {
    const { journal, first, second } = fixture();
    const run = entrypoint({ name: "alpha-flow", journal }, async () => ({ a: await first(), b: await second() }));
    const chunks = await collect(run.stream(null, { threadId: THREAD, streamMode: "tasks" }));
    const steps = (await run.getState({ threadId: THREAD })).tasks.map((step) => step.stepId);
    const row = (nodeId: string, status: string, stepId: string | undefined) => ({ channel: "step", path: PATH, nodeId, status, stepId });
    expect(chunks).toEqual([
      row("first", "started", steps[0]), row("first", "succeeded", steps[0]),
      row("second", "started", steps[1]), row("second", "succeeded", steps[1])
    ]);

    const boom = task("boom", () => { throw new Error("boom"); });
    const failing = entrypoint({ name: "beta-flow" }, async () => boom());
    const seen: unknown[] = [];
    await expect((async () => { for await (const chunk of failing.stream(null, { threadId: THREAD, streamMode: "tasks" })) seen.push(chunk); })())
      .rejects.toThrow("boom");
    const [step] = (await failing.getState({ threadId: THREAD })).tasks;
    expect(seen).toEqual([
      { channel: "step", path: ["beta-flow"], nodeId: "boom", status: "started", stepId: step!.stepId },
      { channel: "step", path: ["beta-flow"], nodeId: "boom", status: "failed", stepId: step!.stepId }
    ]);
  });

  it("tasks yields only started for a task that suspends, and nothing for tasks replayed from the journal", async () => {
    const { journal, first } = fixture();
    const run = entrypoint({ name: "alpha-flow", journal }, async () => {
      const a = await first();
      return { a, answer: interrupt({ question: "Continue?" }) };
    });
    const suspended = await collect(run.stream(null, { threadId: THREAD, streamMode: "tasks" })) as { nodeId: string; status: string }[];
    expect(suspended.map((chunk) => `${chunk.nodeId}:${chunk.status}`)).toEqual(["first:started", "first:succeeded"]);

    const hold = task("hold", () => interrupt({ question: "Wait?" }));
    const pausing = entrypoint({ name: "beta-flow", journal }, async () => hold());
    const paused = await collect(pausing.stream(null, { threadId: THREAD, streamMode: "tasks" })) as { nodeId: string; status: string }[];
    expect(paused.map((chunk) => `${chunk.nodeId}:${chunk.status}`)).toEqual(["hold:started"]);

    const resumed = await collect(run.stream(null, { threadId: THREAD, resume: "yes", streamMode: "tasks" }));
    expect(resumed).toEqual([]);
  });

  it("checkpoints yields one chunk per finished task, then one after previous state is saved, before the final updates", async () => {
    const { journal, first, second } = fixture();
    const run = entrypoint({ name: "alpha-flow", journal }, async () => ({ a: await first(), b: await second() }));
    const chunks = await collect(run.stream(null, { threadId: THREAD, streamMode: ["checkpoints", "updates"] }));
    const [s0, s1] = (await run.getState({ threadId: THREAD })).tasks.map((step) => step.stepId);
    const point = (superstep: number, completedNodeIds: string[]) => ({ mode: "checkpoints", chunk: { channel: "checkpoint", path: PATH, superstep, completedNodeIds, nextNodeIds: [] } });
    expect(chunks).toEqual([
      { mode: "updates", chunk: update("first", { n: 1 }) },
      point(0, [s0!]),
      { mode: "updates", chunk: update("second", { n: 2 }) },
      point(1, [s0!, s1!]),
      point(2, [s0!, s1!, "alpha-flow"]),
      { mode: "updates", chunk: update("alpha-flow", { a: { n: 1 }, b: { n: 2 } }) }
    ]);
  });

  it("checkpoints yields the saved-state chunk with a stateJournal, and none on a suspension, failure or non-JSON return", async () => {
    const { journal, first } = fixture();
    const stateJournal = new InMemoryOmegaDurableTaskJournalStore();
    const saved = entrypoint({ name: "alpha-flow", journal, stateJournal }, async () => first());
    const savedChunks = await collect(saved.stream(null, { threadId: THREAD, streamMode: "checkpoints" })) as { superstep: number; completedNodeIds: string[] }[];
    expect(savedChunks.map((chunk) => chunk.superstep)).toEqual([0, 1]);
    expect(savedChunks[1]!.completedNodeIds.at(-1)).toBe("alpha-flow");

    const boom = task("boom", () => { throw new Error("boom"); });
    const failing = entrypoint({ name: "beta-flow" }, async () => boom());
    const failed: unknown[] = [];
    await expect((async () => { for await (const chunk of failing.stream(null, { threadId: THREAD, streamMode: "checkpoints" })) failed.push(chunk); })())
      .rejects.toThrow("boom");
    expect(failed).toHaveLength(1);

    const pausing = entrypoint({ name: "gamma-flow" }, async () => interrupt({ question: "Continue?" }));
    expect(await collect(pausing.stream(null, { threadId: THREAD, streamMode: "checkpoints" }))).toEqual([]);

    const opaque = entrypoint({ name: "delta-flow" }, async () => ({ call: () => 1 }));
    expect(await collect(opaque.stream(null, { threadId: THREAD, streamMode: "checkpoints" }))).toEqual([]);
  });

  it("a list orders each task event tasks, debug, updates, checkpoints", async () => {
    const { journal, first } = fixture();
    const run = entrypoint({ name: "alpha-flow", journal }, async () => first());
    const chunks = await collect(run.stream(null, { threadId: THREAD, streamMode: ["checkpoints", "updates", "debug", "tasks"] })) as { mode: string }[];
    expect(chunks.map((entry) => entry.mode).slice(0, 5)).toEqual(["tasks", "debug", "tasks", "debug", "updates"]);
    expect(chunks.map((entry) => entry.mode).slice(5, 6)).toEqual(["checkpoints"]);
  });

  it("a repeated new mode counts once", async () => {
    const { journal, first } = fixture();
    const run = entrypoint({ name: "alpha-flow", journal }, async () => first());
    const chunks = await collect(run.stream(null, { threadId: THREAD, streamMode: ["tasks", "tasks"] })) as { mode: string }[];
    expect(chunks.map((entry) => entry.mode)).toEqual(["tasks", "tasks"]);
  });

  it("breaking a tasks stream after the first chunk aborts the run: the second task does not run", async () => {
    const { journal, secondFn, first, second } = fixture();
    const gate = deferred();
    const settled = deferred();
    const run = entrypoint({ name: "alpha-flow", journal }, async () => {
      try {
        await first();
        await gate.promise;
        await second();
        return "end";
      } finally { settled.resolve(); }
    });
    for await (const chunk of run.stream(null, { threadId: THREAD, streamMode: "tasks" })) { expect(chunk).toMatchObject({ nodeId: "first", status: "started" }); break; }
    gate.resolve();
    await settled.promise;
    expect(secondFn).not.toHaveBeenCalled();
  });

  it("more than 1024 unread messages chunks ends the run with stream_buffer_full", async () => {
    const { journal, secondFn, first, second } = fixture();
    const context = { turn: 1, model: "echo-fixture" };
    const run = entrypoint({ name: "alpha-flow", journal }, async () => {
      await first();
      for (let index = 0; index < 1100; index += 1) reportModelStreamEvent({ kind: "model.stream.delta", content: String(index) }, context);
      await second();
      return "end";
    });
    const chunks: unknown[] = [];
    let error: unknown;
    try { for await (const chunk of run.stream(null, { threadId: THREAD, streamMode: "messages" })) chunks.push(chunk); } catch (caught) { error = caught; }
    expect(chunks).toHaveLength(1024);
    expect((error as { code?: string }).code).toBe("stream_buffer_full");
    expect(secondFn).not.toHaveBeenCalled();
  });

  it("the 1024 unread-chunk limit is the exported ENTRYPOINT_STREAM_BUFFER_LIMIT", () => {
    expect(Object.hasOwn(functionalStream, "ENTRYPOINT_STREAM_BUFFER_LIMIT")).toBe(true);
    expect((functionalStream as unknown as Record<string, unknown>)["ENTRYPOINT_STREAM_BUFFER_LIMIT"]).toBe(1024);
  });

  it("more than 1024 unread chunks ends the run with stream_buffer_full and the next task does not run", async () => {
    const { journal, secondFn, first, second } = fixture();
    const run = entrypoint({ name: "alpha-flow", journal }, async () => {
      await first();
      for (let index = 0; index < 1100; index += 1) reportToolProgress(index);
      await second();
      return "end";
    });
    const chunks: unknown[] = [];
    let error: unknown;
    try { for await (const chunk of run.stream(null, { threadId: THREAD, streamMode: "custom" })) chunks.push(chunk); } catch (caught) { error = caught; }
    expect(chunks).toHaveLength(1024);
    expect(chunks[0]).toBe(0);
    expect(chunks[1023]).toBe(1023);
    expect(error).toBeInstanceOf(Error);
    expect((error as { code?: string }).code).toBe("stream_buffer_full");
    expect((error as Error).message).toContain("1024");
    expect(secondFn).not.toHaveBeenCalled();
  });

  it("a stream method taken off the entrypoint object still runs the run", async () => {
    const { journal, first } = fixture();
    const run = entrypoint({ name: "alpha-flow", journal }, async () => first());
    const { stream } = run;
    expect(await collect(stream(null, { threadId: THREAD }))).toEqual([update("first", { n: 1 }), update("alpha-flow", { n: 1 })]);
  });
});
