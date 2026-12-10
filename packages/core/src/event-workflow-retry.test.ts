import { describe, expect, it, vi } from "vitest";

// A lazy import keeps every test runnable, and failing by name, before the module exists.
const api = () => import(/* @vite-ignore */ "./event-workflow-retry.js").catch(() => ({})) as Promise<Partial<typeof import("./event-workflow-retry.js")>>;

async function load() {
  const retry = await api();
  expect(typeof retry.withStepRetry).toBe("function");
  const flow = await import("./event-workflow.js");
  return { ...(retry as typeof import("./event-workflow-retry.js")), ...flow };
}

async function caught(promise: Promise<unknown>): Promise<any> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}

class TransientError extends Error {}
class PermanentError extends Error {}

describe("withStepRetry", () => {
  it("runs a handler again after a throw and delivers the event the successful attempt returns", async () => {
    const { withStepRetry, workflowEvent, createEventWorkflow } = await load();
    const startEv = workflowEvent<string>({ name: "start" });
    const doneEv = workflowEvent<string>({ name: "done" });
    let calls = 0;
    const workflow = createEventWorkflow<{ seen: number[] }>();
    workflow.handle([startEv], withStepRetry((ctx, event) => {
      calls += 1;
      ctx.state.seen.push(calls);
      if (calls < 3) throw new TransientError("flaky");
      return doneEv.with(`ok:${event.data}`);
    }, { maxAttempts: 3 }));
    const result = await workflow.run(startEv.with("a"), { until: doneEv, state: { seen: [] } });
    expect(result.data).toBe("ok:a");
    expect(calls).toBe(3);
    expect(result.state.seen).toEqual([1, 2, 3]);
  });

  it("retries a handler whose promise rejects", async () => {
    const { withStepRetry, workflowEvent, createEventWorkflow } = await load();
    const startEv = workflowEvent({ name: "start" });
    const doneEv = workflowEvent<number>({ name: "done" });
    let calls = 0;
    const workflow = createEventWorkflow();
    workflow.handle([startEv], withStepRetry(async () => {
      calls += 1;
      await Promise.resolve();
      if (calls === 1) throw new TransientError("flaky");
      return doneEv.with(calls);
    }));
    expect((await workflow.run(startEv.with(), { until: doneEv })).data).toBe(2);
  });

  it("gives every attempt the same context and the same event", async () => {
    const { withStepRetry, workflowEvent, createEventWorkflow } = await load();
    const startEv = workflowEvent<string>({ name: "start" });
    const doneEv = workflowEvent({ name: "done" });
    const contexts = new Set<unknown>();
    const events = new Set<unknown>();
    const workflow = createEventWorkflow();
    workflow.handle([startEv], withStepRetry((ctx, event) => {
      contexts.add(ctx);
      events.add(event);
      if (contexts.size > 0 && ctx.state.tries === undefined) {
        ctx.state.tries = 1;
        throw new TransientError("flaky");
      }
      return doneEv.with();
    }));
    await workflow.run(startEv.with("a"), { until: doneEv });
    expect(contexts.size).toBe(1);
    expect(events.size).toBe(1);
  });

  it("stops at maxAttempts and fails the run with handler_failed whose cause is the last error", async () => {
    const { withStepRetry, workflowEvent, createEventWorkflow, EventWorkflowError } = await load();
    const startEv = workflowEvent({ name: "start" });
    const doneEv = workflowEvent({ name: "done" });
    let calls = 0;
    const workflow = createEventWorkflow();
    workflow.handle([startEv], withStepRetry(() => {
      calls += 1;
      throw new TransientError(`attempt-${calls}`);
    }, { maxAttempts: 2 }));
    const error = await caught(workflow.run(startEv.with(), { until: doneEv }));
    expect(error).toBeInstanceOf(EventWorkflowError);
    expect(error.code).toBe("handler_failed");
    expect(error.cause).toBeInstanceOf(TransientError);
    expect(error.cause.message).toBe("attempt-2");
    expect(calls).toBe(2);
  });

  it("makes 3 attempts when maxAttempts is not given", async () => {
    const { withStepRetry, workflowEvent, createEventWorkflow } = await load();
    const startEv = workflowEvent({ name: "start" });
    const doneEv = workflowEvent({ name: "done" });
    let calls = 0;
    const workflow = createEventWorkflow();
    workflow.handle([startEv], withStepRetry(() => {
      calls += 1;
      throw new TransientError("flaky");
    }));
    await caught(workflow.run(startEv.with(), { until: doneEv }));
    expect(calls).toBe(3);
  });

  it("does not run again when maxAttempts is 1", async () => {
    const { withStepRetry, workflowEvent, createEventWorkflow } = await load();
    const startEv = workflowEvent({ name: "start" });
    const doneEv = workflowEvent({ name: "done" });
    let calls = 0;
    const workflow = createEventWorkflow();
    workflow.handle([startEv], withStepRetry(() => {
      calls += 1;
      throw new TransientError("flaky");
    }, { maxAttempts: 1 }));
    await caught(workflow.run(startEv.with(), { until: doneEv }));
    expect(calls).toBe(1);
  });

  it("runs again only for an error retryIf accepts, and passes it the error and the attempt number", async () => {
    const { withStepRetry, workflowEvent, createEventWorkflow } = await load();
    const startEv = workflowEvent({ name: "start" });
    const doneEv = workflowEvent({ name: "done" });
    const seen: Array<[string, number]> = [];
    let calls = 0;
    const workflow = createEventWorkflow();
    workflow.handle([startEv], withStepRetry(() => {
      calls += 1;
      throw calls === 1 ? new TransientError("first") : new PermanentError("second");
    }, {
      maxAttempts: 5,
      retryIf: (error, attempt) => {
        seen.push([(error as Error).message, attempt]);
        return error instanceof TransientError;
      }
    }));
    const error = await caught(workflow.run(startEv.with(), { until: doneEv }));
    expect(error.cause).toBeInstanceOf(PermanentError);
    expect(calls).toBe(2);
    expect(seen).toEqual([["first", 1], ["second", 2]]);
  });

  it("retryIfErrorType accepts only the listed error classes", async () => {
    const { retryIfErrorType } = await load();
    const accepts = retryIfErrorType(TransientError, RangeError);
    expect(accepts(new TransientError("x"), 1)).toBe(true);
    expect(accepts(new RangeError("x"), 1)).toBe(true);
    expect(accepts(new PermanentError("x"), 1)).toBe(false);
    expect(accepts("text", 1)).toBe(false);
    expect(accepts(undefined, 1)).toBe(false);
  });

  it("does not run again for an EventWorkflowError by default", async () => {
    const { withStepRetry, workflowEvent, createEventWorkflow } = await load();
    const startEv = workflowEvent({ name: "start" });
    const replyEv = workflowEvent({ name: "reply" });
    const doneEv = workflowEvent({ name: "done" });
    let calls = 0;
    const workflow = createEventWorkflow();
    workflow.handle([startEv], withStepRetry(async (ctx) => {
      calls += 1;
      await ctx.waitForEvent(replyEv, { timeoutMs: 1 });
    }));
    const error = await caught(workflow.run(startEv.with(), { until: doneEv }));
    expect(error.code).toBe("wait_timeout");
    expect(calls).toBe(1);
  });

  it("waits the fixed number of milliseconds between attempts and reports each retry through onRetry", async () => {
    const { withStepRetry, workflowEvent, createEventWorkflow } = await load();
    const startEv = workflowEvent({ name: "start" });
    const doneEv = workflowEvent({ name: "done" });
    const retries: Array<{ attempt: number; delayMs: number; message: string }> = [];
    const stamps: number[] = [];
    let calls = 0;
    const workflow = createEventWorkflow();
    workflow.handle([startEv], withStepRetry(() => {
      stamps.push(performance.now());
      calls += 1;
      if (calls < 3) throw new TransientError(`attempt-${calls}`);
      return doneEv.with();
    }, {
      maxAttempts: 3,
      wait: 40,
      onRetry: ({ error, attempt, delayMs }) => retries.push({ attempt, delayMs, message: (error as Error).message })
    }));
    await workflow.run(startEv.with(), { until: doneEv });
    expect(retries).toEqual([
      { attempt: 1, delayMs: 40, message: "attempt-1" },
      { attempt: 2, delayMs: 40, message: "attempt-2" }
    ]);
    expect(stamps[1]! - stamps[0]!).toBeGreaterThanOrEqual(35);
    expect(stamps[2]! - stamps[1]!).toBeGreaterThanOrEqual(35);
  });

  it("takes the wait from a function of the attempt number", async () => {
    const { withStepRetry, workflowEvent, createEventWorkflow } = await load();
    const startEv = workflowEvent({ name: "start" });
    const doneEv = workflowEvent({ name: "done" });
    const delays: number[] = [];
    let calls = 0;
    const workflow = createEventWorkflow();
    workflow.handle([startEv], withStepRetry(() => {
      calls += 1;
      if (calls < 3) throw new TransientError("flaky");
      return doneEv.with();
    }, { wait: (attempt) => attempt * 2, onRetry: ({ delayMs }) => delays.push(delayMs) }));
    await workflow.run(startEv.with(), { until: doneEv });
    expect(delays).toEqual([2, 4]);
  });

  it("waitFixed and waitExponential compute the delay before the next attempt", async () => {
    const { waitFixed, waitExponential } = await load();
    const fixed = waitFixed(25);
    expect([fixed(1), fixed(2), fixed(9)]).toEqual([25, 25, 25]);
    const doubling = waitExponential({ initialMs: 100 });
    expect([1, 2, 3, 4].map((attempt) => doubling(attempt))).toEqual([100, 200, 400, 800]);
    const capped = waitExponential({ initialMs: 100, factor: 3, maxMs: 500 });
    expect([1, 2, 3, 4].map((attempt) => capped(attempt))).toEqual([100, 300, 500, 500]);
  });

  it("ends the wait between attempts when the run aborts, and does not run the handler again", async () => {
    const { withStepRetry, workflowEvent, createEventWorkflow } = await load();
    const startEv = workflowEvent({ name: "start" });
    const doneEv = workflowEvent({ name: "done" });
    let calls = 0;
    let retryAnnounced!: () => void;
    const announced = new Promise<void>((resolve) => { retryAnnounced = resolve; });
    const workflow = createEventWorkflow();
    workflow.handle([startEv], withStepRetry(() => {
      calls += 1;
      throw new TransientError("flaky");
    }, { maxAttempts: 5, wait: 60_000, onRetry: () => retryAnnounced() }));
    const run = workflow.createRun();
    const settled = caught(run.done);
    run.sendEvent(startEv.with());
    await announced;
    const started = performance.now();
    run.abort("stop");
    const error = await settled;
    expect(error.code).toBe("aborted");
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(calls).toBe(1);
  });

  it("retries each invocation of a concurrent handler on its own", async () => {
    const { withStepRetry, workflowEvent, createEventWorkflow } = await load();
    const startEv = workflowEvent<number>({ name: "start" });
    const doneEv = workflowEvent<number>({ name: "done" });
    const stopEv = workflowEvent<number[]>({ name: "stop" });
    const attempts = new Map<number, number>();
    const workflow = createEventWorkflow();
    workflow.handle([startEv], withStepRetry((_ctx, event) => {
      const count = (attempts.get(event.data) ?? 0) + 1;
      attempts.set(event.data, count);
      if (count <= event.data) throw new TransientError("flaky");
      return doneEv.with(event.data);
    }, { maxAttempts: 4 }), { concurrency: 3 });
    workflow.handle([doneEv], (ctx, event) => {
      const got = ctx.collectEvents(event, [doneEv, doneEv, doneEv]);
      if (got === undefined) return undefined;
      return stopEv.with(got.map((entry) => entry.data).sort());
    });
    const run = workflow.createRun();
    for (const n of [0, 1, 2]) run.sendEvent(startEv.with(n));
    const events = await run.stream.until(stopEv).toArray();
    expect(events.at(-1)!.data).toEqual([0, 1, 2]);
    expect([...attempts.entries()].sort()).toEqual([[0, 1], [1, 2], [2, 3]]);
  });

  it("attempts a handler once when it fails with a limit refusal", async () => {
    const { withStepRetry, workflowEvent, createEventWorkflow } = await load();
    const { WorkflowStepLimitError } = await import("./workflow-loop-runtime.js");
    const { OmegaRunLimitExceededError } = await import("./runtime-middleware.js");
    const { CallLimitExceededError } = await import("./call-limit-middleware.js");
    const refusals: Array<[string, () => unknown]> = [
      ["step limit", () => new WorkflowStepLimitError(5)],
      ["run limit", () => new OmegaRunLimitExceededError({ code: "OMEGA_MODEL_CALL_LIMIT", limit: 1, attempted: 2, turn: 1 })],
      ["call limit", () => new CallLimitExceededError()]
    ];
    for (const [label, make] of refusals) {
      const startEv = workflowEvent({ name: "start" });
      const doneEv = workflowEvent({ name: "done" });
      let calls = 0;
      const workflow = createEventWorkflow();
      workflow.handle([startEv], withStepRetry(() => {
        calls += 1;
        throw make();
      }, { maxAttempts: 3 }));
      const error = await caught(workflow.run(startEv.with(undefined), { until: doneEv }));
      expect(error.code, label).toBe("handler_failed");
      expect(calls, label).toBe(1);
    }
  });

  it("attempts a handler once for a limit refusal even when an explicit retryIf accepts it", async () => {
    const { withStepRetry, workflowEvent, createEventWorkflow } = await load();
    const { WorkflowStepLimitError } = await import("./workflow-loop-runtime.js");
    const { OmegaRunLimitExceededError } = await import("./runtime-middleware.js");
    const { CallLimitExceededError } = await import("./call-limit-middleware.js");
    const refusals: Array<[string, () => unknown]> = [
      ["step limit", () => new WorkflowStepLimitError(5)],
      ["run limit", () => new OmegaRunLimitExceededError({ code: "OMEGA_MODEL_CALL_LIMIT", limit: 1, attempted: 2, turn: 1 })],
      ["call limit", () => new CallLimitExceededError()]
    ];
    for (const [label, make] of refusals) {
      const startEv = workflowEvent({ name: "start" });
      const doneEv = workflowEvent({ name: "done" });
      let calls = 0;
      let asked = 0;
      const workflow = createEventWorkflow();
      workflow.handle([startEv], withStepRetry(() => {
        calls += 1;
        throw make();
      }, { maxAttempts: 3, retryIf: () => { asked += 1; return true; } }));
      const error = await caught(workflow.run(startEv.with(undefined), { until: doneEv }));
      expect(error.code, label).toBe("handler_failed");
      expect(calls, label).toBe(1);
      expect(asked, label).toBe(0);
    }
  });

  it("refuses a bad policy when the handler is wrapped, with an invalid_handler TypeError", async () => {
    const { withStepRetry } = await load();
    const handler = () => undefined;
    const bad: Array<Record<string, unknown>> = [
      { maxAttempts: 0 },
      { maxAttempts: 101 },
      { maxAttempts: 1.5 },
      { maxAttempts: "3" },
      { retryIf: "yes" },
      { wait: -1 },
      { wait: Number.NaN },
      { wait: "5" },
      { onRetry: 5 }
    ];
    for (const policy of bad) {
      let thrown: any;
      try {
        withStepRetry(handler, policy as never);
      } catch (error) {
        thrown = error;
      }
      expect(thrown, JSON.stringify(policy)).toBeInstanceOf(TypeError);
      expect(thrown.code).toBe("invalid_handler");
    }
    let notFunction: any;
    try {
      withStepRetry("handler" as never);
    } catch (error) {
      notFunction = error;
    }
    expect(notFunction).toBeInstanceOf(TypeError);
    expect(notFunction.code).toBe("invalid_handler");
  });

  it("refuses a wait function that returns a bad delay by failing the run with handler_failed", async () => {
    const { withStepRetry, workflowEvent, createEventWorkflow } = await load();
    const startEv = workflowEvent({ name: "start" });
    const doneEv = workflowEvent({ name: "done" });
    const workflow = createEventWorkflow();
    workflow.handle([startEv], withStepRetry(() => {
      throw new TransientError("flaky");
    }, { wait: () => -5 }));
    const error = await caught(workflow.run(startEv.with(), { until: doneEv }));
    expect(error.code).toBe("handler_failed");
    expect(error.cause).toBeInstanceOf(TypeError);
  });

  it("does not read a policy field from Object.prototype", async () => {
    const { withStepRetry, workflowEvent, createEventWorkflow } = await load();
    const startEv = workflowEvent({ name: "start" });
    const doneEv = workflowEvent({ name: "done" });
    let calls = 0;
    const workflow = createEventWorkflow();
    Object.defineProperty(Object.prototype, "maxAttempts", { value: 1, configurable: true });
    try {
      workflow.handle([startEv], withStepRetry(() => {
        calls += 1;
        throw new TransientError("flaky");
      }, {}));
      await caught(workflow.run(startEv.with(), { until: doneEv }));
    } finally {
      delete (Object.prototype as Record<string, unknown>).maxAttempts;
    }
    expect(calls).toBe(3);
  });

  it("gives a retried attempt the group collectEvents returned to the failed attempt", async () => {
    const { withStepRetry, workflowEvent, createEventWorkflow } = await load();
    const partEv = workflowEvent<string>({ name: "part" });
    const stopEv = workflowEvent<string[]>({ name: "stop" });
    let calls = 0;
    const workflow = createEventWorkflow();
    workflow.handle([partEv], withStepRetry((ctx, event) => {
      calls += 1;
      const parts = ctx.collectEvents(event, [partEv, partEv]);
      if (parts === undefined) return undefined;
      if (calls < 3) throw new TransientError("flaky");
      return stopEv.with(parts.map((part) => part.data));
    }));
    const run = workflow.createRun();
    run.sendEvent(partEv.with("a"));
    run.sendEvent(partEv.with("b"));
    const events = await run.stream.until(stopEv).toArray();
    expect(events.at(-1)!.data).toEqual(["a", "b"]);
    expect(calls).toBe(3);
  });

  it("keeps the events and the state an earlier attempt made", async () => {
    const { withStepRetry, workflowEvent, createEventWorkflow } = await load();
    const startEv = workflowEvent({ name: "start" });
    const noteEv = workflowEvent<number>({ name: "note" });
    const doneEv = workflowEvent<number>({ name: "done" });
    let calls = 0;
    const workflow = createEventWorkflow<{ count: number }>();
    workflow.handle([startEv], withStepRetry((ctx) => {
      calls += 1;
      ctx.state.count += 1;
      ctx.sendEvent(noteEv.with(calls));
      if (calls < 2) throw new TransientError("flaky");
      return doneEv.with(ctx.state.count);
    }));
    const run = workflow.createRun({ state: { count: 0 } });
    run.sendEvent(startEv.with());
    const events = await run.stream.until(doneEv).toArray();
    expect(events.filter((event) => noteEv.include(event)).map((event) => event.data)).toEqual([1, 2]);
    expect(events.at(-1)!.data).toBe(2);
  });

  it("clears the wait timer when the run aborts during a wait", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { withStepRetry, workflowEvent, createEventWorkflow } = await load();
      const startEv = workflowEvent({ name: "start" });
      let announced = false;
      const workflow = createEventWorkflow();
      workflow.handle([startEv], withStepRetry(() => {
        throw new TransientError("flaky");
      }, { wait: 60_000, onRetry: () => { announced = true; } }));
      const run = workflow.createRun();
      const settled = caught(run.done);
      run.sendEvent(startEv.with());
      await vi.advanceTimersByTimeAsync(0);
      expect(announced).toBe(true);
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      run.abort("stop");
      await settled;
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries a flaky lookup under a policy with an exponential wait", async () => {
    const { withStepRetry, retryIfErrorType, waitExponential, workflowEvent, createEventWorkflow } = await load();
    const startEv = workflowEvent<{ city: string }>({ name: "start" });
    const doneEv = workflowEvent<{ city: string; reading: string }>({ name: "done" });
    const retried: string[] = [];
    let lookups = 0;
    async function lookup(city: string): Promise<string> {
      lookups += 1;
      if (lookups < 3) throw new TransientError("busy");
      return `${city}: 21C`;
    }

    const workflow = createEventWorkflow();
    workflow.handle([startEv], withStepRetry(async (_ctx, event) => {
      const reading = await lookup(event.data.city);
      return doneEv.with({ city: event.data.city, reading });
    }, {
      maxAttempts: 4, // (1)
      retryIf: retryIfErrorType(TransientError), // (2)
      wait: waitExponential({ initialMs: 5, factor: 2, maxMs: 50 }), // (3)
      onRetry: ({ attempt, delayMs }) => retried.push(`attempt ${attempt} failed, next in ${delayMs}ms`) // (4)
    }));
    const { data } = await workflow.run(startEv.with({ city: "Oslo" }), { until: doneEv });

    expect(data).toEqual({ city: "Oslo", reading: "Oslo: 21C" });
    expect(retried).toEqual(["attempt 1 failed, next in 5ms", "attempt 2 failed, next in 10ms"]);
  });
});

describe("withStepRetry and a model request that may have been sent", () => {
  type Kind = "dispatched" | "unknown" | "final" | "coded" | "outcome unknown";
  const KINDS: readonly Kind[] = ["dispatched", "unknown", "final", "coded", "outcome unknown"];

  /** A failed model request carrying the evidence the one-key transport records, built the way the transport builds it. */
  async function sentFailure(kind: Kind): Promise<Error> {
    const { OneKeyGatewayOutcomeUnknownError } = await import("./one-key-gateway-outcome.js");
    if (kind === "outcome unknown") return new OneKeyGatewayOutcomeUnknownError();
    const { captureOneKeyGatewayEvidence, withOneKeyGatewayEvidence } = await import("./one-key-gateway-evidence.js");
    const { modelProviderHttpError } = await import("./model-provider-http-error.js");
    const header: Record<string, string> = kind === "dispatched" ? { "x-agentcc-dispatched": "true" }
      : kind === "unknown" ? {} : { "x-agentcc-dispatched": "false" };
    const response = new Response("{}", { status: 503, headers: { "content-type": "application/json", ...header } });
    if (kind === "coded") {
      withOneKeyGatewayEvidence(response, Object.freeze(Object.defineProperty({ dispatched: false as const }, "replayForbidden", { value: true })));
    } else {
      captureOneKeyGatewayEvidence(response, kind === "final");
    }
    return modelProviderHttpError("one-key", response);
  }

  /** A pre-dispatch one-key failure: the gateway said the request was not sent and the answer is not final. */
  async function unsentFailure(): Promise<Error> {
    const { captureOneKeyGatewayEvidence } = await import("./one-key-gateway-evidence.js");
    const { modelProviderHttpError } = await import("./model-provider-http-error.js");
    const response = new Response("{}", { status: 503, headers: { "x-agentcc-dispatched": "false" } });
    captureOneKeyGatewayEvidence(response);
    return modelProviderHttpError("one-key", response);
  }

  async function attempts(thrown: () => unknown, policy: Record<string, unknown>): Promise<{ calls: number; error: any }> {
    const { withStepRetry, workflowEvent, createEventWorkflow } = await load();
    const startEv = workflowEvent({ name: "start" });
    const doneEv = workflowEvent({ name: "done" });
    let calls = 0;
    const workflow = createEventWorkflow();
    workflow.handle([startEv], withStepRetry(() => {
      calls += 1;
      throw thrown();
    }, { maxAttempts: 3, ...policy }));
    const error = await caught(workflow.run(startEv.with(undefined), { until: doneEv }));
    return { calls, error };
  }

  const policies: Array<[string, Record<string, unknown>]> = [
    ["the default retryIf", {}],
    ["a retryIf that accepts every error", { retryIf: () => true }]
  ];

  for (const kind of KINDS) {
    for (const [name, policy] of policies) {
      it(`${kind}: runs the handler once under ${name} and fails with that error`, async () => {
        const failure = await sentFailure(kind);
        const { calls, error } = await attempts(() => failure, policy);
        expect(calls).toBe(1);
        expect(error.code).toBe("handler_failed");
        expect(error.cause).toBe(failure);
      });

      it(`${kind}: runs the handler once under ${name} when the failure is the cause of the thrown error`, async () => {
        const failure = await sentFailure(kind);
        const thrown = new Error("lookup failed", { cause: failure });
        const { calls, error } = await attempts(() => thrown, policy);
        expect(calls).toBe(1);
        expect(error.cause).toBe(thrown);
      });

      it(`${kind}: runs the handler once under ${name} when the failure is one of an AggregateError's errors`, async () => {
        const failure = await sentFailure(kind);
        const thrown = new AggregateError([new Error("other"), failure], "both failed");
        const { calls } = await attempts(() => thrown, policy);
        expect(calls).toBe(1);
      });
    }
  }

  it("does not ask a caller's retryIf about a request that may have been sent", async () => {
    const failure = await sentFailure("dispatched");
    let asked = 0;
    const { calls } = await attempts(() => failure, { retryIf: () => { asked += 1; return true; } });
    expect(calls).toBe(1);
    expect(asked).toBe(0);
  });

  for (const [name, policy] of policies) {
    it(`stops when a later attempt fails with a request that may have been sent, under ${name}`, async () => {
      const unsent = await unsentFailure();
      const sent = await sentFailure("dispatched");
      let asked = 0;
      const retryIf = "retryIf" in policy ? { retryIf: () => { asked += 1; return true; } } : {};
      let call = 0;
      const { calls, error } = await attempts(() => (++call === 1 ? unsent : sent), retryIf);
      expect(calls).toBe(2);
      expect(error.code).toBe("handler_failed");
      expect(error.cause).toBe(sent);
      if ("retryIf" in policy) expect(asked).toBe(1);
    });

    it(`still retries a not-sent one-key failure carried as a cause or in an AggregateError under ${name}`, async () => {
      const wrapped = new Error("lookup failed", { cause: await unsentFailure() });
      expect((await attempts(() => wrapped, policy)).calls).toBe(3);
      const aggregate = new AggregateError([new Error("other"), await unsentFailure()], "both failed");
      expect((await attempts(() => aggregate, policy)).calls).toBe(3);
    });

    it(`runs the handler once for an error whose errors cannot be checked in full, under ${name}`, async () => {
      const thrown = new AggregateError(Array.from({ length: 33 }, (_, n) => new Error(`part ${n}`)), "too many to check");
      expect((await attempts(() => thrown, policy)).calls).toBe(1);
    });

    it(`still retries a plain error under ${name}`, async () => {
      const { calls } = await attempts(() => new TransientError("flaky"), policy);
      expect(calls).toBe(3);
    });

    it(`still retries a one-key failure the gateway reports as not sent under ${name}`, async () => {
      const failure = await unsentFailure();
      const { calls } = await attempts(() => failure, policy);
      expect(calls).toBe(3);
    });
  }
});

describe("withStepRetry and a wrapped limit refusal", () => {
  async function attempts(thrown: () => unknown, policy: Record<string, unknown>): Promise<{ calls: number; asked: number; error: any }> {
    const { withStepRetry, workflowEvent, createEventWorkflow } = await load();
    const startEv = workflowEvent({ name: "start" });
    const doneEv = workflowEvent({ name: "done" });
    let calls = 0;
    let asked = 0;
    const given = policy.retryIf as ((error: unknown, attempt: number) => boolean) | undefined;
    const retryIf = given === undefined ? {} : { retryIf: (error: unknown, attempt: number) => { asked += 1; return given(error, attempt); } };
    const workflow = createEventWorkflow();
    workflow.handle([startEv], withStepRetry(() => {
      calls += 1;
      throw thrown();
    }, { maxAttempts: 3, ...policy, ...retryIf }));
    const error = await caught(workflow.run(startEv.with(undefined), { until: doneEv }));
    return { calls, asked, error };
  }

  async function refusals(): Promise<Array<[string, () => unknown]>> {
    const { WorkflowStepLimitError } = await import("./workflow-loop-runtime.js");
    const { OmegaRunLimitExceededError } = await import("./runtime-middleware.js");
    const { CallLimitExceededError } = await import("./call-limit-middleware.js");
    return [
      ["step limit", () => new WorkflowStepLimitError(5)],
      ["run limit", () => new OmegaRunLimitExceededError({ code: "OMEGA_MODEL_CALL_LIMIT", limit: 1, attempted: 2, turn: 1 })],
      ["call limit", () => new CallLimitExceededError()]
    ];
  }

  const policies: Array<[string, Record<string, unknown>]> = [
    ["the default retryIf", {}],
    ["a retryIf that accepts every error", { retryIf: () => true }]
  ];

  for (const [name, policy] of policies) {
    it(`runs the handler once when a limit refusal is the cause of the thrown error, under ${name}`, async () => {
      for (const [label, make] of await refusals()) {
        const thrown = new Error("step failed", { cause: make() });
        const { calls, asked, error } = await attempts(() => thrown, policy);
        expect(calls, label).toBe(1);
        expect(asked, label).toBe(0);
        expect(error.code, label).toBe("handler_failed");
        expect(error.cause, label).toBe(thrown);
      }
    });

    it(`runs the handler once when a limit refusal is deeper in the cause chain, under ${name}`, async () => {
      for (const [label, make] of await refusals()) {
        const thrown = new Error("outer", { cause: new Error("middle", { cause: make() }) });
        expect((await attempts(() => thrown, policy)).calls, label).toBe(1);
      }
    });

    it(`runs the handler once when a limit refusal is one of an AggregateError's errors, under ${name}`, async () => {
      for (const [label, make] of await refusals()) {
        const thrown = new AggregateError([new TransientError("other"), make()], "both failed");
        const { calls, asked } = await attempts(() => thrown, policy);
        expect(calls, label).toBe(1);
        expect(asked, label).toBe(0);
      }
    });

    it(`runs the handler once when a limit refusal is inside an AggregateError that is a cause, under ${name}`, async () => {
      for (const [label, make] of await refusals()) {
        const thrown = new Error("outer", { cause: new AggregateError([new TransientError("other"), make()], "both failed") });
        expect((await attempts(() => thrown, policy)).calls, label).toBe(1);
      }
    });

    it(`runs the handler once for a limit refusal in a cyclic cause chain, and still retries a cycle without one, under ${name}`, async () => {
      const { CallLimitExceededError } = await import("./call-limit-middleware.js");
      const outer = new Error("outer");
      const inner = new AggregateError([outer, new CallLimitExceededError()], "both failed");
      Object.defineProperty(outer, "cause", { value: inner, configurable: true });
      expect((await attempts(() => outer, policy)).calls).toBe(1);
      const loop = new Error("loop");
      Object.defineProperty(loop, "cause", { value: new Error("back", { cause: loop }), configurable: true });
      expect((await attempts(() => loop, policy)).calls).toBe(3);
    });

    it(`runs the handler once for a limit refusal in the errors of an error that is not an AggregateError, under ${name}`, async () => {
      const { WorkflowStepLimitError } = await import("./workflow-loop-runtime.js");
      const thrown = Object.assign(new Error("batch failed"), { errors: [new TransientError("a"), new WorkflowStepLimitError(5)] });
      expect((await attempts(() => thrown, policy)).calls).toBe(1);
    });

    it(`still retries a wrapped error that only looks like a run limit, under ${name}`, async () => {
      const { OmegaRunLimitExceededError } = await import("./runtime-middleware.js");
      const lookalike = Object.create(OmegaRunLimitExceededError.prototype) as Error;
      expect((await attempts(() => new Error("outer", { cause: lookalike }), policy)).calls).toBe(3);
    });

    it(`fails with the thrown error when its cause chain holds a value that cannot be inspected, under ${name}`, async () => {
      const { proxy, revoke } = Proxy.revocable({}, {});
      revoke();
      const thrown = new Error("step failed", { cause: proxy });
      const { calls, error } = await attempts(() => thrown, policy);
      expect(calls).toBe(1);
      expect(error.code).toBe("handler_failed");
      expect(error.cause).toBe(thrown);
      const aggregate = new AggregateError([proxy], "both failed");
      expect((await attempts(() => aggregate, policy)).error.cause).toBe(aggregate);
    });

    it(`still retries an error whose cause chain holds no limit refusal, under ${name}`, async () => {
      const thrown = new Error("outer", { cause: new AggregateError([new TransientError("a"), new TransientError("b")], "both failed") });
      expect((await attempts(() => thrown, policy)).calls).toBe(3);
    });
  }
});

describe("withStepRetry and the one-key replay scope", () => {
  async function attempts(handler: (attempt: number) => unknown, policy: Record<string, unknown> = {}): Promise<{ calls: number; error: any }> {
    const { withStepRetry, workflowEvent, createEventWorkflow } = await load();
    const startEv = workflowEvent({ name: "start" });
    const doneEv = workflowEvent({ name: "done" });
    let calls = 0;
    const workflow = createEventWorkflow();
    workflow.handle([startEv], withStepRetry(async () => {
      calls += 1;
      await handler(calls);
      return doneEv.with(undefined);
    }, { maxAttempts: 3, ...policy }));
    const error = await workflow.run(startEv.with(undefined), { until: doneEv }).then(() => undefined, (e) => e);
    return { calls, error };
  }

  const policies: Array<[string, Record<string, unknown>]> = [
    ["the default retryIf", {}],
    ["a retryIf that accepts every error", { retryIf: () => true }]
  ];

  for (const [name, policy] of policies) {
    it(`runs the handler once when an attempt sent a one-key request and threw an error that carries no evidence, under ${name}`, async () => {
      const { startOneKeyGatewayAttempt } = await import("./one-key-gateway-evidence.js");
      const { calls, error } = await attempts(() => {
        startOneKeyGatewayAttempt((text) => text).response({ dispatched: true });
        throw new TransientError("lookup failed");
      }, policy);
      expect(calls).toBe(1);
      expect(error.code).toBe("handler_failed");
    });

    it(`runs the handler once when an attempt's one-key request has no answer yet, under ${name}`, async () => {
      const { startOneKeyGatewayAttempt } = await import("./one-key-gateway-evidence.js");
      const { calls } = await attempts(() => {
        startOneKeyGatewayAttempt((text) => text);
        throw new TransientError("lookup failed");
      }, policy);
      expect(calls).toBe(1);
    });

    it(`still retries when an attempt's one-key request was reported as not sent, under ${name}`, async () => {
      const { startOneKeyGatewayAttempt } = await import("./one-key-gateway-evidence.js");
      const { calls } = await attempts(() => {
        startOneKeyGatewayAttempt((text) => text).response({ dispatched: false });
        throw new TransientError("lookup failed");
      }, policy);
      expect(calls).toBe(3);
    });
  }

  it("keeps one scope across attempts: a later attempt sees a request an earlier attempt sent", async () => {
    const { startOneKeyGatewayAttempt, isOneKeyReplayForbidden } = await import("./one-key-gateway-evidence.js");
    const seen: boolean[] = [];
    let first: ReturnType<typeof startOneKeyGatewayAttempt> | undefined;
    const { calls } = await attempts((attempt) => {
      seen.push(isOneKeyReplayForbidden(undefined));
      if (attempt === 1) {
        // The gateway reports the request as not sent, so the attempt may run again.
        first = startOneKeyGatewayAttempt((text) => text);
        first.response({ dispatched: false });
        throw new TransientError("lookup failed");
      }
      // The first attempt's request is reported again, now as sent, while the second attempt runs.
      if (attempt === 2) first!.response({ dispatched: true });
      seen.push(isOneKeyReplayForbidden(undefined));
    });
    expect(calls).toBe(2);
    expect(seen).toEqual([false, false, true]);
  });

  it("refuses a third attempt after a request the first attempt started is answered as not to be sent again", async () => {
    const { startOneKeyGatewayAttempt } = await import("./one-key-gateway-evidence.js");
    let first: ReturnType<typeof startOneKeyGatewayAttempt> | undefined;
    const { calls, error } = await attempts((attempt) => {
      if (attempt === 1) {
        first = startOneKeyGatewayAttempt((text) => text);
        first.response({ dispatched: false });
      }
      // The first attempt's request settles as a refusal that may not be sent again while the second attempt runs.
      if (attempt === 2) first!.settled(false);
      throw new TransientError("lookup failed");
    });
    expect(calls).toBe(2);
    expect(error.code).toBe("handler_failed");
  });

  it("opens a new scope for each call of the wrapped handler", async () => {
    const { withStepRetry, workflowEvent, createEventWorkflow } = await load();
    const { startOneKeyGatewayAttempt, isOneKeyReplayForbidden } = await import("./one-key-gateway-evidence.js");
    const startEv = workflowEvent<{ send: boolean }>({ name: "start" });
    const doneEv = workflowEvent({ name: "done" });
    const seen: boolean[] = [];
    let calls = 0;
    const handler = withStepRetry(async (_ctx, event) => {
      calls += 1;
      seen.push(isOneKeyReplayForbidden(undefined));
      if (event.data.send) {
        startOneKeyGatewayAttempt((text) => text).response({ dispatched: true });
        return doneEv.with(undefined);
      }
      throw new TransientError("lookup failed");
    }, { maxAttempts: 3 });
    const workflow = createEventWorkflow();
    workflow.handle([startEv], handler);
    await workflow.run(startEv.with({ send: true }), { until: doneEv });
    const error = await caught(workflow.run(startEv.with({ send: false }), { until: doneEv }));
    expect(error.code).toBe("handler_failed");
    expect(calls).toBe(4);
    expect(seen).toEqual([false, false, false, false]);
  });

  it("runs a handler that sendEvent starts outside the sending step's scope", async () => {
    const { withStepRetry, workflowEvent, createEventWorkflow } = await load();
    const { startOneKeyGatewayAttempt } = await import("./one-key-gateway-evidence.js");
    const startEv = workflowEvent({ name: "start" });
    const nextEv = workflowEvent({ name: "next" });
    const doneEv = workflowEvent({ name: "done" });
    let downstream = 0;
    const workflow = createEventWorkflow();
    workflow.handle([startEv], withStepRetry(async (ctx) => {
      startOneKeyGatewayAttempt((text) => text).response({ dispatched: true });
      ctx.sendEvent(nextEv.with(undefined));
      await new Promise((resolve) => setTimeout(resolve, 20));
    }, { maxAttempts: 3 }));
    workflow.handle([nextEv], withStepRetry(async () => {
      downstream += 1;
      throw new TransientError("lookup failed");
    }, { maxAttempts: 3 }));
    const error = await caught(workflow.run(startEv.with(undefined), { until: doneEv }));
    expect(error.code).toBe("handler_failed");
    expect(downstream).toBe(3);
  });

  it("does not let one request of an attempt count against another request of the same attempt", async () => {
    const { startOneKeyGatewayAttempt, isOneKeyReplayForbidden } = await import("./one-key-gateway-evidence.js");
    const seen: boolean[] = [];
    const { calls, error } = await attempts(() => {
      const first = startOneKeyGatewayAttempt((text) => text);
      first.response({ dispatched: true });
      first.settled(true);
      // A model retry path inside the attempt asks the gateway check before it sends a second request again.
      seen.push(isOneKeyReplayForbidden(new TransientError("second request failed")));
    });
    expect(error).toBeUndefined();
    expect(calls).toBe(1);
    expect(seen).toEqual([false]);
  });

  it("keeps the caller's async context for a handler that sendEvent starts", async () => {
    const { AsyncLocalStorage } = await import("node:async_hooks");
    const { withStepRetry, workflowEvent, createEventWorkflow } = await load();
    const store = new AsyncLocalStorage<string>();
    const startEv = workflowEvent({ name: "start" });
    const nextEv = workflowEvent({ name: "next" });
    const doneEv = workflowEvent<string>({ name: "done" });
    const workflow = createEventWorkflow();
    workflow.handle([startEv], withStepRetry((ctx) => { store.run("caller", () => ctx.sendEvent(nextEv.with(undefined))); }));
    workflow.handle([nextEv], () => doneEv.with(String(store.getStore())));
    const done = await workflow.run(startEv.with(undefined), { until: doneEv });
    expect(JSON.stringify(done)).toContain("caller");
  });

  it("leaves no scope behind once the handler settles", async () => {
    const { startOneKeyGatewayAttempt, isOneKeyReplayForbidden } = await import("./one-key-gateway-evidence.js");
    await attempts(() => { startOneKeyGatewayAttempt((text) => text).response({ dispatched: true }); });
    expect(isOneKeyReplayForbidden(undefined)).toBe(false);
  });
});
