import { describe, expect, expectTypeOf, it, vi } from "vitest";

// A lazy import keeps every test runnable, and failing by name, before the module exists.
const api = () => import(/* @vite-ignore */ "./event-workflow.js").catch(() => ({})) as Promise<Partial<typeof import("./event-workflow.js")>>;

async function load(): Promise<typeof import("./event-workflow.js")> {
  const loaded = await api();
  expect(typeof loaded.createEventWorkflow).toBe("function");
  expect(typeof loaded.workflowEvent).toBe("function");
  return loaded as typeof import("./event-workflow.js");
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function settleMicrotasks(rounds = 20): Promise<void> {
  for (let index = 0; index < rounds; index += 1) await Promise.resolve();
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}

describe("event-driven workflows", () => {
  it("routes a start event through two handlers to the stop event and run() resolves with its data", async () => {
    const { workflowEvent, createEventWorkflow } = await load();
    const startEv = workflowEvent<{ topic: string }>({ name: "start" });
    const stepEv = workflowEvent<string>({ name: "step" });
    const doneEv = workflowEvent<{ summary: string }>({ name: "done" });
    const workflow = createEventWorkflow<{ seen: string[] }>();
    workflow.handle([startEv], (ctx, event) => {
      ctx.state.seen.push(event.type.name);
      return stepEv.with(`outline:${event.data.topic}`);
    });
    workflow.handle([stepEv], (ctx, event) => {
      ctx.state.seen.push(event.type.name);
      return doneEv.with({ summary: event.data.toUpperCase() });
    });
    const result = await workflow.run(startEv.with({ topic: "ice" }), { until: doneEv, state: { seen: [] } });
    expect(result.data).toEqual({ summary: "OUTLINE:ICE" });
    expect(result.state.seen).toEqual(["start", "step"]);
  });

  it("a handler that sends three events fans out and collectEvents joins them once all three arrived", async () => {
    const { workflowEvent, createEventWorkflow } = await load();
    const startEv = workflowEvent({ name: "start" });
    const partEv = workflowEvent<number>({ name: "part" });
    const otherEv = workflowEvent<number>({ name: "other" });
    const doneEv = workflowEvent<number[]>({ name: "done" });
    const joins: unknown[] = [];
    const workflow = createEventWorkflow();
    workflow.handle([startEv], (ctx) => {
      ctx.sendEvent(partEv.with(1));
      ctx.sendEvent(partEv.with(2));
      ctx.sendEvent(partEv.with(3));
    });
    workflow.handle([partEv, otherEv], (ctx, event) => {
      const joined = ctx.collectEvents(event, [partEv, partEv, partEv]);
      joins.push(joined === undefined ? undefined : joined.map((item) => item.data));
      return joined === undefined ? undefined : doneEv.with(joined.map((item) => item.data));
    });
    const result = await workflow.run(startEv.with(), { until: doneEv });
    expect(joins).toEqual([undefined, undefined, [1, 2, 3]]);
    expect(result.data).toEqual([1, 2, 3]);
  });

  it("caller sendEvent into a live run reaches its handler", async () => {
    const { workflowEvent, createEventWorkflow } = await load();
    const pingEv = workflowEvent<string>({ name: "ping" });
    const doneEv = workflowEvent<string>({ name: "done" });
    const workflow = createEventWorkflow();
    workflow.handle([pingEv], (_ctx, event) => doneEv.with(`pong:${event.data}`));
    const run = workflow.createRun();
    run.sendEvent(pingEv.with("a"));
    const events = await run.stream.until(doneEv).toArray();
    expect(events.map((event) => event.type)).toEqual([pingEv, doneEv]);
    expect(events[1]?.data).toBe("pong:a");
    await expect(run.done).resolves.toBeUndefined();
  });

  it("stream yields every event in send order and until(stop) ends it", async () => {
    const { workflowEvent, createEventWorkflow } = await load();
    const startEv = workflowEvent({ name: "start" });
    const stepEv = workflowEvent<number>({ name: "step" });
    const doneEv = workflowEvent({ name: "done" });
    const workflow = createEventWorkflow();
    workflow.handle([startEv], (ctx) => {
      ctx.sendEvent(stepEv.with(1));
      ctx.sendEvent(stepEv.with(2));
      return doneEv.with();
    });
    const run = workflow.createRun();
    run.sendEvent(startEv.with());
    const seen: unknown[] = [];
    for await (const event of run.stream.until(doneEv)) seen.push(event.type);
    expect(seen).toEqual([startEv, stepEv, stepEv, doneEv]);
    await expect(run.done).resolves.toBeUndefined();
  });

  it("an event with no handler appears on the stream and does not fail the run", async () => {
    const { workflowEvent, createEventWorkflow } = await load();
    const lonelyEv = workflowEvent<string>({ name: "lonely" });
    const doneEv = workflowEvent({ name: "done" });
    const workflow = createEventWorkflow();
    const run = workflow.createRun();
    run.sendEvent(lonelyEv.with("x"));
    run.sendEvent(doneEv.with());
    const events = await run.stream.until(doneEv).toArray();
    expect(events.map((event) => event.type)).toEqual([lonelyEv, doneEv]);
    await expect(run.done).resolves.toBeUndefined();
  });

  it("a throwing handler fails the run with handler_failed and the stream rejects", async () => {
    const { workflowEvent, createEventWorkflow, EventWorkflowError } = await load();
    const startEv = workflowEvent({ name: "start" });
    const doneEv = workflowEvent({ name: "done" });
    const boom = new Error("boom");
    const workflow = createEventWorkflow();
    workflow.handle([startEv], () => {
      throw boom;
    });
    const run = workflow.createRun();
    run.sendEvent(startEv.with());
    const streamError = await caught(run.stream.until(doneEv).toArray());
    expect(streamError).toBeInstanceOf(EventWorkflowError);
    expect(streamError).toMatchObject({ code: "handler_failed", cause: boom });
    expect((streamError as Error).message).not.toContain("boom");
    await expect(run.done).rejects.toBe(streamError);
  });

  it("a non-event return value fails with invalid_handler_result", async () => {
    const { workflowEvent, createEventWorkflow } = await load();
    const startEv = workflowEvent({ name: "start" });
    const doneEv = workflowEvent({ name: "done" });
    const workflow = createEventWorkflow();
    workflow.handle([startEv], (() => ({ type: startEv, data: undefined })) as never);
    const error = await caught(workflow.run(startEv.with(), { until: doneEv }));
    expect(error).toMatchObject({ code: "invalid_handler_result" });
  });

  it("concurrency 1 runs one invocation at a time; concurrency 3 overlaps three", async () => {
    const { workflowEvent, createEventWorkflow } = await load();
    const jobEv = workflowEvent<number>({ name: "job" });
    const doneEv = workflowEvent({ name: "done" });
    const measure = async (concurrency: number): Promise<number> => {
      const gates = [deferred(), deferred(), deferred(), deferred()];
      let active = 0;
      let peak = 0;
      let finished = 0;
      const workflow = createEventWorkflow();
      workflow.handle([jobEv], async (_ctx, event) => {
        active += 1;
        peak = Math.max(peak, active);
        await gates[event.data]!.promise;
        active -= 1;
        finished += 1;
        return finished === 4 ? doneEv.with() : undefined;
      }, { concurrency });
      const run = workflow.createRun();
      for (let index = 0; index < 4; index += 1) run.sendEvent(jobEv.with(index));
      await settleMicrotasks();
      const started = active;
      expect(started).toBe(Math.min(concurrency, 4));
      for (const gate of gates) {
        gate.resolve();
        await settleMicrotasks();
      }
      await run.stream.until(doneEv).toArray();
      return peak;
    };
    expect(await measure(1)).toBe(1);
    expect(await measure(3)).toBe(3);
  });

  it("a self-looping handler stops at the default 1000 runs with max_handler_runs", async () => {
    const { workflowEvent, createEventWorkflow } = await load();
    const loopEv = workflowEvent({ name: "loop" });
    const doneEv = workflowEvent({ name: "done" });
    let calls = 0;
    const workflow = createEventWorkflow();
    workflow.handle([loopEv], () => {
      calls += 1;
      return loopEv.with();
    });
    const error = await caught(workflow.run(loopEv.with(), { until: doneEv }));
    expect(error).toMatchObject({ code: "max_handler_runs" });
    expect(calls).toBe(1000);
  });

  it("abort via signal settles with aborted and running handlers see ctx.signal fire", async () => {
    const { workflowEvent, createEventWorkflow } = await load();
    const startEv = workflowEvent({ name: "start" });
    const lateEv = workflowEvent({ name: "late" });
    const gate = deferred();
    let handlerSignal: AbortSignal | undefined;
    const workflow = createEventWorkflow();
    workflow.handle([startEv], async (ctx) => {
      handlerSignal = ctx.signal;
      await gate.promise;
      return lateEv.with();
    });
    const controller = new AbortController();
    const reason = new Error("stop now");
    const run = workflow.createRun({ signal: controller.signal });
    run.sendEvent(startEv.with());
    await settleMicrotasks();
    expect(handlerSignal?.aborted).toBe(false);
    controller.abort(reason);
    const streamed: unknown[] = [];
    const error = await caught((async () => {
      for await (const event of run.stream) streamed.push(event.type);
    })());
    expect(error).toMatchObject({ code: "aborted", cause: reason });
    expect(handlerSignal?.aborted).toBe(true);
    gate.resolve();
    await settleMicrotasks();
    expect(streamed).toEqual([startEv]);
    await expect(run.done).rejects.toMatchObject({ code: "aborted" });
  });

  it("sendEvent after the run settled throws run_closed", async () => {
    const { workflowEvent, createEventWorkflow } = await load();
    const doneEv = workflowEvent({ name: "done" });
    const workflow = createEventWorkflow();
    const run = workflow.createRun();
    run.sendEvent(doneEv.with());
    await run.stream.until(doneEv).toArray();
    let thrown: unknown;
    try {
      run.sendEvent(doneEv.with());
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ code: "run_closed" });
  });

  it("two runs of one workflow keep separate state", async () => {
    const { workflowEvent, createEventWorkflow } = await load();
    const addEv = workflowEvent<number>({ name: "add" });
    const doneEv = workflowEvent({ name: "done" });
    const workflow = createEventWorkflow<{ total: number }>();
    workflow.handle([addEv], (ctx, event) => {
      ctx.state.total += event.data;
      return doneEv.with();
    });
    const first = await workflow.run(addEv.with(2), { until: doneEv, state: { total: 0 } });
    const second = await workflow.run(addEv.with(5), { until: doneEv, state: { total: 10 } });
    expect(first.state.total).toBe(2);
    expect(second.state.total).toBe(15);
    const left = workflow.createRun();
    const right = workflow.createRun();
    expect(left.state).not.toBe(right.state);
  });

  it("handle() refuses an empty event list, a non-function and a bad concurrency", async () => {
    const { workflowEvent, createEventWorkflow } = await load();
    const startEv = workflowEvent({ name: "start" });
    const workflow = createEventWorkflow();
    const refuse = (call: () => unknown): unknown => {
      try {
        call();
      } catch (error) {
        return error;
      }
      return undefined;
    };
    const ok = () => undefined;
    for (const call of [
      () => workflow.handle([], ok),
      () => workflow.handle("start" as never, ok),
      () => workflow.handle([startEv], "nope" as never),
      () => workflow.handle([startEv], ok, { concurrency: 0 }),
      () => workflow.handle([startEv], ok, { concurrency: 65 }),
      () => workflow.handle([startEv], ok, { concurrency: 1.5 }),
      () => workflow.handle([{ name: "fake" } as never], ok)
    ]) {
      const error = refuse(call);
      expect(error).toBeInstanceOf(TypeError);
      expect(error).toMatchObject({ code: "invalid_handler" });
    }
  });

  it("handle() after createRun refuses with workflow_sealed", async () => {
    const { workflowEvent, createEventWorkflow, EventWorkflowError } = await load();
    const startEv = workflowEvent({ name: "start" });
    const workflow = createEventWorkflow();
    workflow.createRun();
    let thrown: unknown;
    try {
      workflow.handle([startEv], () => undefined);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(EventWorkflowError);
    expect(thrown).toMatchObject({ code: "workflow_sealed" });
  });

  it("include narrows the event data type", async () => {
    const { workflowEvent } = await load();
    const countEv = workflowEvent<number>({ name: "count" });
    const labelEv = workflowEvent<string>({ name: "label" });
    const event: ReturnType<typeof labelEv.with> | ReturnType<typeof countEv.with> = countEv.with(4);
    if (countEv.include(event)) {
      expectTypeOf(event.data).toEqualTypeOf<number>();
      expect(event.data).toBe(4);
    } else {
      throw new Error("expected the count event to match");
    }
    expect(labelEv.include(event)).toBe(false);
    expect(countEv.include({ type: countEv, data: 4 })).toBe(false);
    expect(countEv.include(null)).toBe(false);
  });

  it("a run that failed with the stop event already buffered rejects run(), the stream and done with one error", async () => {
    const { workflowEvent, createEventWorkflow } = await load();
    const startEv = workflowEvent({ name: "start" });
    const doneEv = workflowEvent({ name: "done" });
    const boom = new Error("boom");
    const workflow = createEventWorkflow();
    workflow.handle([startEv], (ctx) => {
      ctx.sendEvent(doneEv.with());
      throw boom;
    });
    const runError = await caught(workflow.run(startEv.with(), { until: doneEv }));
    expect(runError).toMatchObject({ code: "handler_failed", cause: boom });
    const run = workflow.createRun();
    run.sendEvent(startEv.with());
    const streamError = await caught(run.stream.until(doneEv).toArray());
    expect(streamError).toMatchObject({ code: "handler_failed", cause: boom });
    await expect(run.done).rejects.toBe(streamError);
  });

  it("run() with an already aborted signal rejects with aborted and the reason as cause", async () => {
    const { workflowEvent, createEventWorkflow } = await load();
    const startEv = workflowEvent({ name: "start" });
    const doneEv = workflowEvent({ name: "done" });
    const workflow = createEventWorkflow();
    workflow.handle([startEv], () => doneEv.with());
    const controller = new AbortController();
    const reason = new Error("stop first");
    controller.abort(reason);
    const error = await caught(workflow.run(startEv.with(), { until: doneEv, signal: controller.signal }));
    expect(error).toMatchObject({ code: "aborted", cause: reason });
  });

  it("run() refuses a non-def until before it starts a run", async () => {
    const { workflowEvent, createEventWorkflow } = await load();
    const startEv = workflowEvent({ name: "start" });
    let calls = 0;
    const workflow = createEventWorkflow();
    workflow.handle([startEv], () => {
      calls += 1;
    });
    const error = await caught(workflow.run(startEv.with(), { until: "done" as never }));
    expect(error).toBeInstanceOf(TypeError);
    expect(calls).toBe(0);
    expect(() => workflow.handle([startEv], () => undefined)).not.toThrow();
  });

  it("handle() keeps its own copy of the events list", async () => {
    const { workflowEvent, createEventWorkflow } = await load();
    const aEv = workflowEvent({ name: "a" });
    const bEv = workflowEvent({ name: "b" });
    let calls = 0;
    const events = [aEv];
    const workflow = createEventWorkflow();
    workflow.handle(events, () => {
      calls += 1;
    });
    events.push(bEv);
    const run = workflow.createRun();
    run.sendEvent(bEv.with());
    expect(calls).toBe(0);
    run.abort();
    await expect(run.done).rejects.toMatchObject({ code: "aborted" });
  });
});

describe("event workflow human-in-the-loop waits", () => {
  function tail(run: { stream: AsyncIterable<unknown> }): { seen: any[]; ended: Promise<void> } {
    const seen: any[] = [];
    const ended = (async () => {
      try {
        for await (const event of run.stream) seen.push(event);
      } catch {
        // The run error is read from run.done.
      }
    })();
    return { seen, ended };
  }

  it("a handler waits for a human response, the stream shows the request, and the run finishes with the answer", async () => {
    const { workflowEvent, createEventWorkflow, inputRequiredEvent, humanResponseEvent } = await load();
    const startEv = workflowEvent({ name: "start" });
    const doneEv = workflowEvent<string>({ name: "done" });
    const workflow = createEventWorkflow();
    workflow.handle([startEv], async (ctx) => {
      const answer = await ctx.waitForEvent(humanResponseEvent!, { waiterEvent: inputRequiredEvent!.with({ prompt: "Name?" }), waiterId: "q1" });
      return doneEv.with(`hello ${answer.data.response}`);
    });
    const run = workflow.createRun();
    const reader = tail(run);
    run.sendEvent(startEv.with());
    await settleMicrotasks();
    const request = reader.seen.find((event) => inputRequiredEvent!.include(event));
    expect(request?.data).toEqual({ prompt: "Name?" });
    expect(reader.seen.some((event) => doneEv.include(event))).toBe(false);
    run.sendEvent(humanResponseEvent!.with({ response: "Ada", waiterId: "q1" }));
    await settleMicrotasks();
    expect(reader.seen.find((event) => doneEv.include(event))?.data).toBe("hello Ada");
    run.sendEvent(workflowEvent({ name: "stop" }).with());
    run.abort();
    await reader.ended;
  });

  it("two concurrent waiters each get only their own response, and an unknown waiterId resolves neither", async () => {
    const { workflowEvent, createEventWorkflow, inputRequiredEvent, humanResponseEvent } = await load();
    const startEv = workflowEvent<string>({ name: "start" });
    const doneEv = workflowEvent<string>({ name: "done" });
    const got: Record<string, string> = {};
    const workflow = createEventWorkflow();
    workflow.handle([startEv], async (ctx, event) => {
      const answer = await ctx.waitForEvent(humanResponseEvent!, { waiterEvent: inputRequiredEvent!.with({ prompt: event.data }), waiterId: event.data });
      got[event.data] = answer.data.response;
      return Object.keys(got).length === 2 ? doneEv.with("both") : undefined;
    }, { concurrency: 2 });
    const run = workflow.createRun();
    run.sendEvent(startEv.with("a"));
    run.sendEvent(startEv.with("b"));
    await settleMicrotasks();
    run.sendEvent(humanResponseEvent!.with({ response: "nobody", waiterId: "zzz" }));
    await settleMicrotasks();
    expect(got).toEqual({});
    run.sendEvent(humanResponseEvent!.with({ response: "for-b", waiterId: "b" }));
    await settleMicrotasks();
    expect(got).toEqual({ b: "for-b" });
    run.sendEvent(humanResponseEvent!.with({ response: "for-a", waiterId: "a" }));
    const events = await run.stream.until(doneEv).toArray();
    expect(got).toEqual({ a: "for-a", b: "for-b" });
    expect(events[events.length - 1]?.data).toBe("both");
    await expect(run.done).resolves.toBeUndefined();
  });

  it("two waits with one waiterId emit the waiter event once", async () => {
    const { workflowEvent, createEventWorkflow, inputRequiredEvent, humanResponseEvent } = await load();
    const startEv = workflowEvent({ name: "start" });
    const doneEv = workflowEvent<string[]>({ name: "done" });
    const workflow = createEventWorkflow();
    workflow.handle([startEv], async (ctx) => {
      const options = { waiterEvent: inputRequiredEvent!.with({ prompt: "Again?" }), waiterId: "dup" };
      const both = await Promise.all([ctx.waitForEvent(humanResponseEvent!, options), ctx.waitForEvent(humanResponseEvent!, options)]);
      return doneEv.with(both.map((event) => event.data.response));
    });
    const run = workflow.createRun();
    run.sendEvent(startEv.with());
    await settleMicrotasks();
    run.sendEvent(humanResponseEvent!.with({ response: "yes", waiterId: "dup" }));
    const events = await run.stream.until(doneEv).toArray();
    expect(events.filter((event) => inputRequiredEvent!.include(event))).toHaveLength(1);
    expect(events[events.length - 1]?.data).toEqual(["yes", "yes"]);
  });

  it("requirements skip events of the same type that do not match", async () => {
    const { workflowEvent, createEventWorkflow } = await load();
    const startEv = workflowEvent({ name: "start" });
    const replyEv = workflowEvent<{ userId: string; text: string }>({ name: "reply" });
    const doneEv = workflowEvent<string>({ name: "done" });
    const workflow = createEventWorkflow();
    workflow.handle([startEv], async (ctx) => {
      const reply = await ctx.waitForEvent(replyEv, { requirements: { userId: "u2" } });
      return doneEv.with(reply.data.text);
    });
    const run = workflow.createRun();
    run.sendEvent(startEv.with());
    await settleMicrotasks();
    run.sendEvent(replyEv.with({ userId: "u1", text: "wrong" }));
    await settleMicrotasks();
    expect(run.pendingWaiters()).toHaveLength(1);
    run.sendEvent(replyEv.with({ userId: "u2", text: "right" }));
    const events = await run.stream.until(doneEv).toArray();
    expect(events[events.length - 1]?.data).toBe("right");
    expect(run.pendingWaiters()).toEqual([]);
  });

  it("pendingWaiters lists waiterId, event type and requirements of each open wait", async () => {
    const { workflowEvent, createEventWorkflow } = await load();
    const startEv = workflowEvent({ name: "start" });
    const replyEv = workflowEvent<{ userId: string }>({ name: "reply" });
    const workflow = createEventWorkflow();
    workflow.handle([startEv], async (ctx) => {
      await ctx.waitForEvent(replyEv, { waiterId: "w1", requirements: { userId: "u1" } });
    });
    const run = workflow.createRun();
    expect(run.pendingWaiters()).toEqual([]);
    run.sendEvent(startEv.with());
    await settleMicrotasks();
    expect(run.pendingWaiters()).toEqual([{ waiterId: "w1", type: replyEv, requirements: { userId: "u1" } }]);
    run.abort();
    await expect(run.done).rejects.toMatchObject({ code: "aborted" });
    expect(run.pendingWaiters()).toEqual([]);
  });

  it("a wait that times out rejects with wait_timeout and fails the run with that error", async () => {
    vi.useFakeTimers();
    try {
      const { workflowEvent, createEventWorkflow, EventWorkflowError } = await load();
      const startEv = workflowEvent({ name: "start" });
      const replyEv = workflowEvent<string>({ name: "reply" });
      const workflow = createEventWorkflow();
      workflow.handle([startEv], async (ctx) => {
        await ctx.waitForEvent(replyEv, { timeoutMs: 50 });
      });
      const run = workflow.createRun();
      const failure = caught(run.done);
      run.sendEvent(startEv.with());
      await vi.advanceTimersByTimeAsync(49);
      expect(run.pendingWaiters()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(2);
      const error = await failure;
      expect(error).toBeInstanceOf(EventWorkflowError);
      expect(error).toMatchObject({ code: "wait_timeout" });
      expect(run.pendingWaiters()).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a handler can catch wait_timeout and the run goes on", async () => {
    vi.useFakeTimers();
    try {
      const { workflowEvent, createEventWorkflow } = await load();
      const startEv = workflowEvent({ name: "start" });
      const replyEv = workflowEvent<string>({ name: "reply" });
      const doneEv = workflowEvent<string>({ name: "done" });
      const workflow = createEventWorkflow();
      workflow.handle([startEv], async (ctx) => {
        try {
          await ctx.waitForEvent(replyEv, { timeoutMs: 10 });
          return doneEv.with("answered");
        } catch (error) {
          return doneEv.with(`caught:${(error as { code?: string }).code}`);
        }
      });
      const run = workflow.createRun();
      run.sendEvent(startEv.with());
      const pending = run.stream.until(doneEv).toArray();
      await vi.advanceTimersByTimeAsync(11);
      const events = await pending;
      expect(events[events.length - 1]?.data).toBe("caught:wait_timeout");
    } finally {
      vi.useRealTimers();
    }
  });

  it("run.abort() and the run signal reject a pending wait and leave no timers or listeners", async () => {
    vi.useFakeTimers();
    try {
      const { workflowEvent, createEventWorkflow } = await load();
      const startEv = workflowEvent({ name: "start" });
      const replyEv = workflowEvent<string>({ name: "reply" });
      const outcomes: unknown[] = [];
      const workflow = createEventWorkflow();
      workflow.handle([startEv], async (ctx) => {
        try {
          await ctx.waitForEvent(replyEv, { timeoutMs: 60000 });
        } catch (error) {
          outcomes.push((error as { code?: string }).code);
          throw error;
        }
      }, { concurrency: 2 });
      // abort()
      const first = workflow.createRun();
      first.done.catch(() => {});
      first.sendEvent(startEv.with());
      await vi.advanceTimersByTimeAsync(0);
      expect(first.pendingWaiters()).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(1);
      first.abort(new Error("stop"));
      await vi.advanceTimersByTimeAsync(0);
      expect(outcomes).toEqual(["aborted"]);
      expect(first.pendingWaiters()).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
      // outer signal
      const controller = new AbortController();
      const added: string[] = [];
      const removed: string[] = [];
      const originalAdd = controller.signal.addEventListener.bind(controller.signal);
      const originalRemove = controller.signal.removeEventListener.bind(controller.signal);
      controller.signal.addEventListener = ((type: string, ...rest: [any, any]) => { added.push(type); return originalAdd(type, ...rest); }) as never;
      controller.signal.removeEventListener = ((type: string, ...rest: [any, any]) => { removed.push(type); return originalRemove(type, ...rest); }) as never;
      const second = workflow.createRun({ signal: controller.signal });
      second.done.catch(() => {});
      second.sendEvent(startEv.with());
      await vi.advanceTimersByTimeAsync(0);
      expect(second.pendingWaiters()).toHaveLength(1);
      controller.abort();
      await vi.advanceTimersByTimeAsync(0);
      expect(outcomes).toEqual(["aborted", "aborted"]);
      expect(second.pendingWaiters()).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
      expect(added.filter((type) => type === "abort").length).toBe(removed.filter((type) => type === "abort").length);
      await expect(second.done).rejects.toMatchObject({ code: "aborted" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("waitForEvent after the run settled rejects with run_closed", async () => {
    const { workflowEvent, createEventWorkflow } = await load();
    const startEv = workflowEvent({ name: "start" });
    const replyEv = workflowEvent<string>({ name: "reply" });
    const gate = deferred();
    let late: unknown;
    const workflow = createEventWorkflow();
    workflow.handle([startEv], async (ctx) => {
      await gate.promise;
      late = await caught(ctx.waitForEvent(replyEv));
    });
    const run = workflow.createRun();
    run.done.catch(() => {});
    run.sendEvent(startEv.with());
    run.abort();
    gate.resolve();
    await settleMicrotasks();
    expect(late).toMatchObject({ code: "run_closed" });
  });

  it("a waiting invocation holds its slot: concurrency 1 queues the next event, concurrency 2 does not", async () => {
    const { workflowEvent, createEventWorkflow } = await load();
    const jobEv = workflowEvent<string>({ name: "job" });
    const replyEv = workflowEvent<string>({ name: "reply" });
    const run = async (concurrency: number): Promise<string[]> => {
      const started: string[] = [];
      const workflow = createEventWorkflow();
      workflow.handle([jobEv], async (ctx, event) => {
        started.push(event.data);
        if (event.data === "first") await ctx.waitForEvent(replyEv);
      }, { concurrency });
      const live = workflow.createRun();
      live.done.catch(() => {});
      live.sendEvent(jobEv.with("first"));
      live.sendEvent(jobEv.with("second"));
      await settleMicrotasks();
      const whileWaiting = [...started];
      live.abort();
      await settleMicrotasks();
      return whileWaiting;
    };
    expect(await run(1)).toEqual(["first"]);
    expect(await run(2)).toEqual(["first", "second"]);
  });

  it("a response event that resolves a wait is not also routed to handlers of its type", async () => {
    const { workflowEvent, createEventWorkflow } = await load();
    const startEv = workflowEvent({ name: "start" });
    const replyEv = workflowEvent<string>({ name: "reply" });
    const doneEv = workflowEvent<string>({ name: "done" });
    let routed = 0;
    const workflow = createEventWorkflow();
    workflow.handle([startEv], async (ctx) => {
      const reply = await ctx.waitForEvent(replyEv);
      return doneEv.with(reply.data);
    });
    workflow.handle([replyEv], () => {
      routed += 1;
    });
    const run = workflow.createRun();
    run.sendEvent(startEv.with());
    await settleMicrotasks();
    run.sendEvent(replyEv.with("one"));
    const events = await run.stream.until(doneEv).toArray();
    expect(events.map((event) => event.type)).toEqual([startEv, replyEv, doneEv]);
    expect(routed).toBe(0);
  });

  it("waitForEvent refuses a non-def, a bad waiterEvent, a bad waiterId, bad requirements and a bad timeout", async () => {
    const { workflowEvent, createEventWorkflow } = await load();
    const startEv = workflowEvent({ name: "start" });
    const replyEv = workflowEvent<string>({ name: "reply" });
    const errors: unknown[] = [];
    const workflow = createEventWorkflow();
    workflow.handle([startEv], async (ctx) => {
      const bad: unknown[] = [
        [{}],
        [replyEv, { waiterEvent: { type: replyEv, data: "forged" } }],
        [replyEv, { waiterId: 7 }],
        [replyEv, { requirements: "userId" }],
        [replyEv, { timeoutMs: 0 }],
        [replyEv, { timeoutMs: 1.5 }]
      ];
      for (const args of bad) errors.push(await caught((ctx.waitForEvent as (...a: unknown[]) => Promise<unknown>)(...(args as unknown[]))));
    });
    const run = workflow.createRun();
    run.sendEvent(startEv.with());
    await settleMicrotasks(60);
    expect(errors).toHaveLength(6);
    for (const error of errors) expect(error).toMatchObject({ code: "invalid_handler" });
    expect(run.pendingWaiters()).toEqual([]);
    run.abort();
    await run.done.catch(() => {});
  });

  it("the built-in input events carry typed payloads", async () => {
    const { inputRequiredEvent, humanResponseEvent } = await load();
    const request = inputRequiredEvent!.with({ prompt: "p", waiterId: "w" });
    const response = humanResponseEvent!.with({ response: "r" });
    expect(request.data).toEqual({ prompt: "p", waiterId: "w" });
    expect(response.data).toEqual({ response: "r" });
    expect(inputRequiredEvent!.name).toBe("inputRequired");
    expect(humanResponseEvent!.name).toBe("humanResponse");
    expectTypeOf(request.data.prompt).toEqualTypeOf<string>();
    expectTypeOf(response.data.response).toEqualTypeOf<string>();
  });

  it("the how-to example asks a person and finishes with the answer", async () => {
    const { createEventWorkflow, humanResponseEvent, inputRequiredEvent, workflowEvent } = await load();
    const startEv = workflowEvent({ name: "start" });
    const doneEv = workflowEvent<string>({ name: "done" });
    let report = "";

    const workflow = createEventWorkflow();
    workflow.handle([startEv], async (ctx) => {
      const answer = await ctx.waitForEvent(humanResponseEvent, {
        waiterEvent: inputRequiredEvent.with({ prompt: "Which name should the report use?", waiterId: "q1" }),
        waiterId: "q1",
        timeoutMs: 60_000
      });
      return doneEv.with(`Report for ${answer.data.response}`);
    });

    const run = workflow.createRun();
    run.sendEvent(startEv.with());
    for await (const event of run.stream.until(doneEv)) {
      if (inputRequiredEvent.include(event)) {
        run.sendEvent(humanResponseEvent.with({ response: "Ada", waiterId: event.data.waiterId ?? "q1" }));
      }
      if (doneEv.include(event)) report = event.data;
    }
    expect(report).toBe("Report for Ada");
    await expect(run.done).resolves.toBeUndefined();
  });

  it("a wait resolved by its event clears its timeout timer", async () => {
    vi.useFakeTimers();
    try {
      const { workflowEvent, createEventWorkflow } = await load();
      const startEv = workflowEvent({ name: "start" });
      const replyEv = workflowEvent<string>({ name: "reply" });
      const doneEv = workflowEvent<string>({ name: "done" });
      const workflow = createEventWorkflow();
      workflow.handle([startEv], async (ctx) => doneEv.with((await ctx.waitForEvent(replyEv, { timeoutMs: 60000 })).data));
      const run = workflow.createRun();
      run.sendEvent(startEv.with());
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(1);
      run.sendEvent(replyEv.with("hi"));
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
      const events = await run.stream.until(doneEv).toArray();
      expect(events[events.length - 1]?.data).toBe("hi");
    } finally {
      vi.useRealTimers();
    }
  });

  it("after a caught wait_timeout the wait is gone: a late event is not delivered to it and the run goes on", async () => {
    vi.useFakeTimers();
    try {
      const { workflowEvent, createEventWorkflow } = await load();
      const startEv = workflowEvent({ name: "start" });
      const replyEv = workflowEvent<string>({ name: "reply" });
      const doneEv = workflowEvent<string>({ name: "done" });
      const workflow = createEventWorkflow();
      workflow.handle([startEv], async (ctx) => {
        await caught(ctx.waitForEvent(replyEv, { timeoutMs: 10 }));
        await ctx.waitForEvent(workflowEvent({ name: "never-sent" }));
      });
      workflow.handle([replyEv], (_ctx, event) => doneEv.with(`routed:${event.data}`));
      const run = workflow.createRun();
      run.sendEvent(startEv.with());
      await vi.advanceTimersByTimeAsync(11);
      expect(run.pendingWaiters()).toHaveLength(1);
      run.sendEvent(replyEv.with("late"));
      const events = await run.stream.until(doneEv).toArray();
      expect(events[events.length - 1]?.data).toBe("routed:late");
    } finally {
      vi.useRealTimers();
    }
  });

  it("requirements compare nested JSON deeply, in any key order, and need the field to be the event's own", async () => {
    const { workflowEvent, createEventWorkflow } = await load();
    const startEv = workflowEvent({ name: "start" });
    const replyEv = workflowEvent<{ who: { id: number; tags: string[] }; extra?: string }>({ name: "reply" });
    const doneEv = workflowEvent<string>({ name: "done" });
    const workflow = createEventWorkflow();
    workflow.handle([startEv], async (ctx) => {
      const reply = await ctx.waitForEvent(replyEv, { requirements: { who: { tags: ["a", "b"], id: 1 } } });
      return doneEv.with(reply.data.extra ?? "");
    });
    const run = workflow.createRun();
    run.sendEvent(startEv.with());
    await settleMicrotasks();
    run.sendEvent(replyEv.with({ who: { id: 1, tags: ["b", "a"] }, extra: "order" }));
    run.sendEvent(replyEv.with({ who: { id: 2, tags: ["a", "b"] }, extra: "id" }));
    run.sendEvent(replyEv.with({ who: { id: 1, tags: ["a"] }, extra: "short" }));
    await settleMicrotasks();
    expect(run.pendingWaiters()).toHaveLength(1);
    run.sendEvent(replyEv.with({ who: { id: 1, tags: ["a", "b"] }, extra: "match" }));
    const events = await run.stream.until(doneEv).toArray();
    expect(events[events.length - 1]?.data).toBe("match");
  });

  it("pendingWaiters hands out frozen copies: mutating a nested requirement does not change matching", async () => {
    const { workflowEvent, createEventWorkflow } = await load();
    const startEv = workflowEvent({ name: "start" });
    const replyEv = workflowEvent<{ a: { b: number } }>({ name: "reply" });
    const doneEv = workflowEvent({ name: "done" });
    const mine = { a: { b: 1 } };
    const workflow = createEventWorkflow();
    workflow.handle([startEv], async (ctx) => {
      await ctx.waitForEvent(replyEv, { requirements: mine });
      return doneEv.with();
    });
    const run = workflow.createRun();
    run.sendEvent(startEv.with());
    await settleMicrotasks();
    mine.a.b = 2;
    const [waiter] = run.pendingWaiters();
    expect(waiter?.requirements).toEqual({ a: { b: 1 } });
    expect(() => { (waiter!.requirements as { a: { b: number } }).a.b = 3; }).toThrow(TypeError);
    run.sendEvent(replyEv.with({ a: { b: 2 } }));
    await settleMicrotasks();
    expect(run.pendingWaiters()).toHaveLength(1);
    run.sendEvent(replyEv.with({ a: { b: 1 } }));
    await run.stream.until(doneEv).toArray();
  });

  it("each distinct waiterId writes its own request to the stream", async () => {
    const { workflowEvent, createEventWorkflow, inputRequiredEvent, humanResponseEvent } = await load();
    const startEv = workflowEvent<string>({ name: "start" });
    const workflow = createEventWorkflow();
    workflow.handle([startEv], async (ctx, event) => {
      await ctx.waitForEvent(humanResponseEvent!, { waiterEvent: inputRequiredEvent!.with({ prompt: event.data, waiterId: event.data }), waiterId: event.data });
    }, { concurrency: 2 });
    const run = workflow.createRun();
    const reader = tail(run);
    run.sendEvent(startEv.with("a"));
    run.sendEvent(startEv.with("b"));
    await settleMicrotasks();
    expect(reader.seen.filter((event) => inputRequiredEvent!.include(event)).map((event) => event.data.waiterId)).toEqual(["a", "b"]);
    run.abort();
    await reader.ended;
  });

  it("a wait still open when the run succeeds rejects with run_closed and leaves no timer", async () => {
    vi.useFakeTimers();
    try {
      const { workflowEvent, createEventWorkflow } = await load();
      const startEv = workflowEvent({ name: "start" });
      const replyEv = workflowEvent<string>({ name: "reply" });
      const stopEv = workflowEvent({ name: "stop" });
      let outcome: unknown;
      const workflow = createEventWorkflow();
      workflow.handle([startEv], async (ctx) => {
        outcome = await caught(ctx.waitForEvent(replyEv, { timeoutMs: 60000 }));
      });
      const run = workflow.createRun();
      run.sendEvent(startEv.with());
      await vi.advanceTimersByTimeAsync(0);
      run.sendEvent(stopEv.with());
      await run.stream.until(stopEv).toArray();
      await vi.advanceTimersByTimeAsync(0);
      expect(outcome).toMatchObject({ code: "run_closed" });
      expect(vi.getTimerCount()).toBe(0);
      expect(run.pendingWaiters()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("an unawaited wait that the run settles does not raise an unhandled rejection", async () => {
    const { workflowEvent, createEventWorkflow } = await load();
    const startEv = workflowEvent({ name: "start" });
    const replyEv = workflowEvent<string>({ name: "reply" });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      const workflow = createEventWorkflow();
      workflow.handle([startEv], (ctx) => {
        void ctx.waitForEvent(replyEv);
      });
      const run = workflow.createRun();
      run.done.catch(() => {});
      run.sendEvent(startEv.with());
      await settleMicrotasks();
      run.abort("stop");
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("event workflow waiter matching with several open waits", () => {
  type Reply = { response: string; waiterId?: string };
  // Starts one wait per start event; the start data is [label, waiterId?]. `got` records which waits resolved and with what.
  async function setup(limit = 3) {
    const { workflowEvent, createEventWorkflow, humanResponseEvent } = await load();
    const startEv = workflowEvent<[string, string?]>({ name: "start" });
    const got: Record<string, string> = {};
    const workflow = createEventWorkflow();
    workflow.handle([startEv], async (ctx, event) => {
      const [label, waiterId] = event.data;
      const answer = await ctx.waitForEvent(humanResponseEvent!, waiterId === undefined ? {} : { waiterId });
      got[label] = answer.data.response;
    }, { concurrency: limit });
    const run = workflow.createRun();
    const seen: any[] = [];
    void (async () => { try { for await (const event of run.stream) seen.push(event); } catch { /* read from run.done */ } })();
    const start = async (label: string, waiterId?: string) => {
      run.sendEvent(startEv.with(waiterId === undefined ? [label] : [label, waiterId]));
      await settleMicrotasks();
    };
    const reply = async (data: Reply) => {
      run.sendEvent(humanResponseEvent!.with(data));
      await settleMicrotasks();
    };
    const unmatched = async () => {
      const { waiterUnmatchedEvent } = await load() as unknown as { waiterUnmatchedEvent?: { include(event: unknown): boolean } };
      return waiterUnmatchedEvent === undefined ? [] : seen.filter((event) => waiterUnmatchedEvent.include(event)).map((event) => event.data);
    };
    return { run, got, seen, start, reply, unmatched, humanResponseEvent: humanResponseEvent! };
  }

  it("a response without a waiterId resolves neither of two named waits, reaches the stream and is reported", async () => {
    const t = await setup();
    await t.start("a", "wa");
    await t.start("b", "wb");
    await t.reply({ response: "anyone" });
    expect(t.got).toEqual({});
    expect(t.seen.some((event) => t.humanResponseEvent.include(event))).toBe(true);
    expect(await t.unmatched()).toEqual([{ eventName: "humanResponse", reason: "waiter_id_required", openWaiterIds: ["wa", "wb"] }]);
    expect(t.seen.map((event) => event.type.name).slice(-2)).toEqual(["humanResponse", "waiterUnmatched"]);
    t.run.abort();
  });

  it("a response without a waiterId resolves both of two waits that have none, as before", async () => {
    const t = await setup();
    await t.start("a");
    await t.start("b");
    await t.reply({ response: "anyone" });
    expect(t.got).toEqual({ a: "anyone", b: "anyone" });
    expect(await t.unmatched()).toEqual([]);
    t.run.abort();
  });

  it("the report goes to the stream only: a handler for it is not run", async () => {
    const { workflowEvent, createEventWorkflow, humanResponseEvent, waiterUnmatchedEvent } = await load();
    const startEv = workflowEvent({ name: "start" });
    let reports = 0;
    const workflow = createEventWorkflow();
    workflow.handle([startEv], async (ctx) => {
      void ctx.waitForEvent(humanResponseEvent!, { waiterId: "wa" }).catch(() => undefined);
      void ctx.waitForEvent(humanResponseEvent!, { waiterId: "wb" }).catch(() => undefined);
    });
    workflow.handle([waiterUnmatchedEvent!], () => { reports += 1; });
    const run = workflow.createRun();
    run.sendEvent(startEv.with());
    await settleMicrotasks();
    run.sendEvent(humanResponseEvent!.with({ response: "x" }));
    await settleMicrotasks();
    expect(reports).toBe(0);
    run.abort();
  });

  it("a response naming an unknown waiterId resolves neither of a named and an unnamed wait and is reported", async () => {
    const t = await setup();
    await t.start("a", "wa");
    await t.start("b");
    await t.reply({ response: "x", waiterId: "zzz" });
    expect(t.got).toEqual({});
    expect(await t.unmatched()).toEqual([{ eventName: "humanResponse", waiterId: "zzz", reason: "unknown_waiter_id", openWaiterIds: ["wa"] }]);
    t.run.abort();
  });

  it("with two named waits, an unknown or missing waiterId resolves neither and lists the open ids", async () => {
    const t = await setup();
    await t.start("a", "wa");
    await t.start("b", "wb");
    await t.reply({ response: "x", waiterId: "zzz" });
    await t.reply({ response: "y" });
    expect(t.got).toEqual({});
    expect(await t.unmatched()).toEqual([
      { eventName: "humanResponse", waiterId: "zzz", reason: "unknown_waiter_id", openWaiterIds: ["wa", "wb"] },
      { eventName: "humanResponse", reason: "waiter_id_required", openWaiterIds: ["wa", "wb"] }
    ]);
    t.run.abort();
  });

  it("a response naming one wait resolves only that wait, even beside a wait with no waiterId", async () => {
    const t = await setup();
    await t.start("plain");
    await t.start("named", "wa");
    await t.reply({ response: "for-a", waiterId: "wa" });
    expect(t.got).toEqual({ named: "for-a" });
    expect(await t.unmatched()).toEqual([]);
    t.run.abort();
  });

  it("a response without a waiterId resolves neither a named nor an unnamed wait and lists the open id", async () => {
    const t = await setup();
    await t.start("plain");
    await t.start("named", "wa");
    await t.reply({ response: "x" });
    expect(t.got).toEqual({});
    expect(await t.unmatched()).toEqual([{ eventName: "humanResponse", reason: "waiter_id_required", openWaiterIds: ["wa"] }]);
    t.run.abort();
  });

  it("two waits that share a waiterId both resolve from one response naming it", async () => {
    const t = await setup();
    await t.start("one", "same");
    await t.start("two", "same");
    await t.reply({ response: "both", waiterId: "same" });
    expect(t.got).toEqual({ one: "both", two: "both" });
    t.run.abort();
  });

  it("one open wait without a waiterId still resolves from a response without one", async () => {
    const t = await setup();
    await t.start("only");
    await t.reply({ response: "hi" });
    expect(t.got).toEqual({ only: "hi" });
    expect(await t.unmatched()).toEqual([]);
    t.run.abort();
  });

  it("once the other wait is answered, the last unnamed wait resolves from a response without a waiterId", async () => {
    const t = await setup();
    await t.start("plain");
    await t.start("named", "wa");
    await t.reply({ response: "for-a", waiterId: "wa" });
    await t.reply({ response: "for-plain" });
    expect(t.got).toEqual({ named: "for-a", plain: "for-plain" });
    t.run.abort();
  });

  it("an event of another type does not count as an open wait", async () => {
    const { workflowEvent, createEventWorkflow, humanResponseEvent } = await load();
    const startEv = workflowEvent({ name: "start" });
    const otherEv = workflowEvent<string>({ name: "other" });
    const got: string[] = [];
    const workflow = createEventWorkflow();
    workflow.handle([startEv], async (ctx) => {
      const answer = await Promise.race([ctx.waitForEvent(humanResponseEvent!), ctx.waitForEvent(otherEv, { waiterId: "o" }).then(() => ({ data: { response: "other" } }))]);
      got.push(answer.data.response);
    });
    const run = workflow.createRun();
    run.sendEvent(startEv.with());
    await settleMicrotasks();
    run.sendEvent(humanResponseEvent!.with({ response: "hi" }));
    await settleMicrotasks();
    expect(got).toEqual(["hi"]);
    run.abort();
  });

  it("waits told apart only by requirements still resolve from the event that meets one", async () => {
    const { workflowEvent, createEventWorkflow } = await load();
    const startEv = workflowEvent({ name: "start" });
    const replyEv = workflowEvent<{ userId: string }>({ name: "reply" });
    const out: string[] = [];
    const workflow = createEventWorkflow();
    workflow.handle([startEv], async (ctx) => {
      void ctx.waitForEvent(replyEv, { requirements: { userId: "u1" } }).then(() => out.push("u1"), () => undefined);
      void ctx.waitForEvent(replyEv, { requirements: { userId: "u2" } }).then(() => out.push("u2"), () => undefined);
    });
    const run = workflow.createRun();
    const seen: any[] = [];
    void (async () => { try { for await (const event of run.stream) seen.push(event); } catch { /* read from run.done */ } })();
    run.sendEvent(startEv.with());
    await settleMicrotasks();
    run.sendEvent(replyEv.with({ userId: "u2" }));
    await settleMicrotasks();
    expect(out).toEqual(["u2"]);
    expect(run.pendingWaiters()).toHaveLength(1);
    run.sendEvent(replyEv.with({ userId: "u3" }));
    await settleMicrotasks();
    expect(out).toEqual(["u2"]);
    expect(seen.some((event) => event.type.name === "waiterUnmatched")).toBe(false);
    run.abort();
  });

  it("a response that names an open wait whose requirements it does not meet is reported as requirements_unmet, not as unknown", async () => {
    const { workflowEvent, createEventWorkflow, waiterUnmatchedEvent } = await load();
    const startEv = workflowEvent({ name: "start" });
    const replyEv = workflowEvent<{ waiterId?: string; k: number }>({ name: "reply" });
    const out: string[] = [];
    const workflow = createEventWorkflow();
    workflow.handle([startEv], async (ctx) => {
      void ctx.waitForEvent(replyEv, { waiterId: "wa", requirements: { k: 1 } }).then(() => out.push("wa"), () => undefined);
      void ctx.waitForEvent(replyEv, { waiterId: "wb", requirements: { k: 2 } }).then(() => out.push("wb"), () => undefined);
      void ctx.waitForEvent(replyEv, { waiterId: "wc" }).then(() => out.push("wc"), () => undefined);
    });
    const run = workflow.createRun();
    const seen: any[] = [];
    void (async () => { try { for await (const event of run.stream) seen.push(event); } catch { /* read from run.done */ } })();
    run.sendEvent(startEv.with());
    await settleMicrotasks();
    run.sendEvent(replyEv.with({ waiterId: "wa", k: 2 }));
    await settleMicrotasks();
    expect(out).toEqual([]);
    expect(seen.filter((event) => waiterUnmatchedEvent!.include(event)).map((event) => event.data.reason)).toEqual(["requirements_unmet"]);
    expect(seen.find((event) => waiterUnmatchedEvent!.include(event))?.data).toEqual({ eventName: "reply", waiterId: "wa", reason: "requirements_unmet", openWaiterIds: ["wb", "wc"] });
    run.sendEvent(replyEv.with({ waiterId: "wb", k: 2 }));
    await settleMicrotasks();
    expect(out).toEqual(["wb"]);
    run.abort();
  });

  it("an id that only a wait of another event type has is reported as unknown_waiter_id", async () => {
    const { workflowEvent, createEventWorkflow, waiterUnmatchedEvent } = await load();
    const startEv = workflowEvent({ name: "start" });
    const replyEv = workflowEvent<{ waiterId?: string }>({ name: "reply" });
    const otherEv = workflowEvent<{ waiterId?: string }>({ name: "other" });
    const workflow = createEventWorkflow();
    workflow.handle([startEv], async (ctx) => {
      void ctx.waitForEvent(replyEv, { waiterId: "wa" }).then(() => undefined, () => undefined);
      void ctx.waitForEvent(replyEv, { waiterId: "wb" }).then(() => undefined, () => undefined);
      void ctx.waitForEvent(otherEv, { waiterId: "wo" }).then(() => undefined, () => undefined);
    });
    const run = workflow.createRun();
    const seen: any[] = [];
    void (async () => { try { for await (const event of run.stream) seen.push(event); } catch { /* read from run.done */ } })();
    run.sendEvent(startEv.with());
    await settleMicrotasks();
    run.sendEvent(replyEv.with({ waiterId: "wo" }));
    await settleMicrotasks();
    const reports = seen.filter((event) => waiterUnmatchedEvent!.include(event)).map((event) => event.data);
    expect(reports).toEqual([{ eventName: "reply", waiterId: "wo", reason: "unknown_waiter_id", openWaiterIds: ["wa", "wb"] }]);
    run.abort();
  });

  it("lists each open waiterId once and treats a non-string waiterId as none", async () => {
    const t = await setup(4);
    await t.start("a", "same");
    await t.start("b", "same");
    await t.start("c", "other");
    await t.reply({ response: "x", waiterId: 5 as unknown as string });
    await t.reply({ response: "y", waiterId: "zzz" });
    expect(await t.unmatched()).toEqual([
      { eventName: "humanResponse", reason: "waiter_id_required", openWaiterIds: ["same", "other"] },
      { eventName: "humanResponse", waiterId: "zzz", reason: "unknown_waiter_id", openWaiterIds: ["same", "other"] }
    ]);
    expect(t.got).toEqual({});
    t.run.abort();
  });
});

describe("event workflow waits with no waiterId beside a retried handler", () => {
  it("one response with no waiterId resolves every open wait when none of them has a waiterId", async () => {
    const { workflowEvent, createEventWorkflow, humanResponseEvent } = await load();
    const startEv = workflowEvent({ name: "start" });
    const got: string[] = [];
    const workflow = createEventWorkflow();
    workflow.handle([startEv], async (ctx) => {
      const answers = await Promise.all([ctx.waitForEvent(humanResponseEvent!), ctx.waitForEvent(humanResponseEvent!)]);
      got.push(...answers.map((answer) => answer.data.response));
    });
    const run = workflow.createRun();
    run.sendEvent(startEv.with());
    await settleMicrotasks();
    run.sendEvent(humanResponseEvent!.with({ response: "hi" }));
    await settleMicrotasks();
    expect(got).toEqual(["hi", "hi"]);
    expect(run.pendingWaiters()).toHaveLength(0);
    run.abort();
  });

  it("a retried handler whose first attempt threw while its wait was pending finishes from one unnamed response", async () => {
    const { workflowEvent, createEventWorkflow, humanResponseEvent, waiterUnmatchedEvent } = await load();
    const startEv = workflowEvent({ name: "start" });
    const got: string[] = [];
    let attempts = 0;
    const workflow = createEventWorkflow();
    workflow.handle([startEv], async (ctx) => {
      for (;;) {
        attempts += 1;
        try {
          const reply = ctx.waitForEvent(humanResponseEvent!);
          if (attempts === 1) throw new Error("transient");
          got.push((await reply).data.response);
          return;
        } catch (error) {
          if (attempts >= 2) throw error;
        }
      }
    });
    const run = workflow.createRun();
    const seen: any[] = [];
    void (async () => { try { for await (const event of run.stream) seen.push(event); } catch { /* read from run.done */ } })();
    run.sendEvent(startEv.with());
    await settleMicrotasks();
    expect(run.pendingWaiters()).toHaveLength(2);
    run.sendEvent(humanResponseEvent!.with({ response: "answer" }));
    await settleMicrotasks();
    expect(got).toEqual(["answer"]);
    expect(seen.some((event) => waiterUnmatchedEvent!.include(event))).toBe(false);
    run.abort();
  });
});
