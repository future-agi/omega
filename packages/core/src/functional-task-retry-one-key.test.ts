import { describe, expect, it } from "vitest";
import * as functional from "./functional-api.js";
import { InMemoryOmegaDurableTaskJournalStore } from "./durable-task-journal-store.js";
import { captureOneKeyGatewayEvidence, startOneKeyGatewayAttempt } from "./one-key-gateway-evidence.js";
import { modelProviderHttpError } from "./model-provider-http-error.js";
import type { TraceSink } from "./types.js";

type RetryPolicy = {
  maxAttempts: number;
  initialIntervalMs?: number;
  backoffFactor?: number;
  maxIntervalMs?: number;
  jitter?: boolean;
  retryOn?: (error: unknown) => boolean;
};
const task = functional.task as <Args extends unknown[], Result>(
  name: string, fn: (...args: Args) => Result | Promise<Result>, options?: { retry?: RetryPolicy; trace?: TraceSink }
) => (...args: Args) => Promise<Result>;
const { entrypoint } = functional;

/** Three attempts with zero backoff, so a retried task runs again on the next timer turn. */
const policy = (extra: Partial<RetryPolicy> = {}): RetryPolicy => ({
  maxAttempts: 3, initialIntervalMs: 0, backoffFactor: 1, maxIntervalMs: 0, jitter: false, ...extra
});

class TransientError extends Error {}

/** A one-key model failure carrying the gateway evidence the transport records, built the way the transport builds it. */
async function gatewayFailure(dispatched: boolean | "unknown", final = false): Promise<Error> {
  const header: Record<string, string> = dispatched === "unknown" ? {} : { "x-agentcc-dispatched": String(dispatched) };
  const response = new Response("{}", { status: 503, headers: { "content-type": "application/json", ...header } });
  captureOneKeyGatewayEvidence(response, final);
  return modelProviderHttpError("one-key", response);
}

/** Runs a retried task once inside an entrypoint and counts how many times its function ran. */
async function attempts(
  body: (call: number) => unknown | Promise<unknown>,
  extra: Partial<RetryPolicy> = {}
): Promise<{ calls: number; error: unknown }> {
  let calls = 0;
  const trace: TraceSink = { record: () => {} };
  const work = task("model-call", async () => {
    calls += 1;
    await body(calls);
    return { ok: true };
  }, { retry: policy(extra), trace });
  const run = entrypoint({ name: "one-key-retry", journal: new InMemoryOmegaDurableTaskJournalStore() }, () => work());
  const error = await run.invoke(null, { threadId: "thread" }).then(() => undefined, (caught: unknown) => caught);
  return { calls, error };
}

const callerPolicies: Array<[string, Partial<RetryPolicy>]> = [
  ["the default retryOn", {}],
  ["a retryOn that accepts every error", { retryOn: () => true }]
];

for (const [label, extra] of callerPolicies) {
  describe(`functional task retry and a one-key request that was sent, under ${label}`, () => {
    it("runs the task once when it throws a gateway error reported as dispatched", async () => {
      const failure = await gatewayFailure(true);
      const { calls, error } = await attempts(() => { throw failure; }, extra);
      expect(calls).toBe(1);
      expect(error).toBe(failure);
    });

    it("runs the task once when it throws a gateway error with unknown dispatch", async () => {
      const failure = await gatewayFailure("unknown");
      const { calls, error } = await attempts(() => { throw failure; }, extra);
      expect(calls).toBe(1);
      expect(error).toBe(failure);
    });

    it("runs the task once when it throws a final gateway error reported as not dispatched", async () => {
      const failure = await gatewayFailure(false, true);
      const { calls, error } = await attempts(() => { throw failure; }, extra);
      expect(calls).toBe(1);
      expect(error).toBe(failure);
    });

    it("runs the task once when a one-key request was dispatched and the task then throws an error with no evidence", async () => {
      const { calls, error } = await attempts(() => {
        startOneKeyGatewayAttempt((text) => text).response({ dispatched: true });
        throw new TransientError("model call failed");
      }, extra);
      expect(calls).toBe(1);
      expect(error).toBeInstanceOf(TransientError);
    });

    it("runs the task once when a one-key request has no answer yet and the task throws", async () => {
      const { calls, error } = await attempts(() => {
        startOneKeyGatewayAttempt((text) => text);
        throw new TransientError("model call failed");
      }, extra);
      expect(calls).toBe(1);
      expect(error).toBeInstanceOf(TransientError);
    });

    it("runs the task once when a one-key call succeeds and the task then throws a plain Error", async () => {
      const { calls, error } = await attempts(() => {
        const request = startOneKeyGatewayAttempt((text) => text);
        request.response({ dispatched: true });
        request.settled(true);
        throw new Error("post-processing failed");
      }, extra);
      expect(calls).toBe(1);
      expect((error as Error).message).toBe("post-processing failed");
    });

    it("runs the task once when a dispatched gateway error is inside an AggregateError", async () => {
      const failure = await gatewayFailure(true);
      const wrapped = new AggregateError([new Error("other branch"), failure], "parallel calls failed");
      const { calls, error } = await attempts(() => { throw wrapped; }, extra);
      expect(calls).toBe(1);
      expect(error).toBe(wrapped);
    });

    it("runs the task once when a dispatched gateway error is the cause of the thrown error", async () => {
      const failure = await gatewayFailure(true);
      const wrapped = new Error("tool step failed", { cause: failure });
      const { calls, error } = await attempts(() => { throw wrapped; }, extra);
      expect(calls).toBe(1);
      expect(error).toBe(wrapped);
    });

    it("runs the task once when a gateway error with unknown dispatch is nested two causes deep", async () => {
      const failure = await gatewayFailure("unknown");
      const wrapped = new Error("outer", { cause: new Error("inner", { cause: failure }) });
      const { calls, error } = await attempts(() => { throw wrapped; }, extra);
      expect(calls).toBe(1);
      expect(error).toBe(wrapped);
    });
  });

  describe(`functional task retry controls, under ${label}`, () => {
    it("retries a plain Error up to maxAttempts", async () => {
      const { calls, error } = await attempts(() => { throw new TransientError("busy"); }, extra);
      expect(calls).toBe(3);
      expect(error).toBeInstanceOf(TransientError);
    });

    it("retries a one-key failure the gateway reported as not sent and not final", async () => {
      const { calls } = await attempts(async () => { throw await gatewayFailure(false); }, extra);
      expect(calls).toBe(3);
    });

    it("retries when a one-key request was answered as not sent and the task then throws", async () => {
      const { calls } = await attempts(() => {
        startOneKeyGatewayAttempt((text) => text).response({ dispatched: false });
        throw new TransientError("model call failed");
      }, extra);
      expect(calls).toBe(3);
    });

    it("succeeds on a later attempt after a not-sent one-key failure", async () => {
      const { calls, error } = await attempts(async (call) => {
        if (call < 3) throw await gatewayFailure(false);
      }, extra);
      expect(calls).toBe(3);
      expect(error).toBeUndefined();
    });
  });
}

describe("functional task retry and a caller retryOn that narrows", () => {
  it("keeps a retryOn that refuses a plain Error in force", async () => {
    const { calls } = await attempts(() => { throw new TransientError("busy"); }, { retryOn: () => false });
    expect(calls).toBe(1);
  });

  it("keeps a retryOn that refuses a not-sent one-key failure in force", async () => {
    const { calls } = await attempts(async () => { throw await gatewayFailure(false); }, { retryOn: () => false });
    expect(calls).toBe(1);
  });
});
