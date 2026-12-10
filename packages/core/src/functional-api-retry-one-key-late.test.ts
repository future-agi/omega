import { describe, expect, it } from "vitest";
import * as functional from "./functional-api.js";
import { InMemoryOmegaDurableTaskJournalStore } from "./durable-task-journal-store.js";
import { startOneKeyGatewayAttempt } from "./one-key-gateway-evidence.js";

// A functional task with `retry` whose failed attempt leaves a child running. A one-key request that child sends, and that
// fails after it may have been sent, settling inside the backoff ends the retrying: the task body runs once. Public
// synthetic fixtures only: in-process stubs, no endpoint is contacted.

type RetryPolicy = { maxAttempts: number; initialIntervalMs?: number; backoffFactor?: number; maxIntervalMs?: number; jitter?: boolean; retryOn?: (error: unknown) => boolean };
const task = functional.task as <Args extends unknown[], Result>(
  name: string, fn: (...args: Args) => Result | Promise<Result>, options?: { retry?: RetryPolicy }
) => (...args: Args) => Promise<Result>;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function run(send: boolean, retryOn?: (error: unknown) => boolean) {
  let calls = 0;
  const sends: number[] = [];
  const settled: Promise<void>[] = [];
  const work = task("work", async () => {
    const call = ++calls;
    if (call === 1) {
      // The child outlives the failed attempt and settles inside the backoff.
      settled.push((async () => {
        await sleep(30);
        if (!send) return;
        sends.push(call);
        startOneKeyGatewayAttempt((text) => text).response({ dispatched: true });
      })());
      throw new Error("attempt failed");
    }
    return { ok: call };
  }, { retry: { maxAttempts: 2, initialIntervalMs: 120, backoffFactor: 1, maxIntervalMs: 120, jitter: false, ...(retryOn === undefined ? {} : { retryOn }) } });
  const flow = functional.entrypoint({ name: "one-key-late-child", journal: new InMemoryOmegaDurableTaskJournalStore() }, () => work());
  const outcome = await flow.invoke(null, { threadId: "thread" }).then((value) => ({ value }), (error: unknown) => ({ error }));
  await Promise.all(settled);
  return { outcome, calls, sends };
}

describe("a functional task attempt whose child sends a one-key request inside the backoff", () => {
  for (const [name, retryOn] of [["the default retry", undefined], ["a retryOn that accepts every error", () => true]] as const) {
    it(`runs the task once, under ${name}`, async () => {
      const result = await run(true, retryOn);
      expect(result.sends).toEqual([1]);
      expect(result.calls).toBe(1);
      expect(result.outcome).toMatchObject({ error: expect.objectContaining({ message: "attempt failed" }) });
    });
  }

  it("still retries when the child sent nothing (control)", async () => {
    const result = await run(false);
    expect(result.calls).toBe(2);
    expect(result.outcome).toEqual({ value: { ok: 2 } });
  });
});
