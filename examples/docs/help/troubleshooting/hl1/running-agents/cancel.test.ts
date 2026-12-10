// The run's signal: an abort rejects with AbortError, a timeout signal with TimeoutError, and the
// snippet tells both apart from a provider failure.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./cancel.ts";

import { markTestFetch } from "@omega/core/testing";
test("an aborted signal rejects the run with AbortError before any request", async (t) => {
  const said = t.mock.method(console, "error", () => {});
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(main(controller.signal), { name: "AbortError", message: "This operation was aborted" });
  assert.deepEqual(said.mock.calls.map((call) => call.arguments), [["stopped by the run's signal: AbortError"]]);
});

test("AbortSignal.timeout ends a slow run with TimeoutError", async (t) => {
  t.mock.method(console, "error", () => {});
  const original = globalThis.fetch;
  // A vendor that never answers: the request waits until its signal aborts it.
  globalThis.fetch = markTestFetch(((_input: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      // A real request's socket keeps the process alive; AbortSignal.timeout's timer does not.
      const open = setTimeout(() => {}, 60_000);
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(open);
        reject(init.signal!.reason);
      }, { once: true });
    })) as typeof fetch);
  try {
    await assert.rejects(main(AbortSignal.timeout(100)), { name: "TimeoutError", message: "The operation was aborted due to timeout" });
  } finally {
    globalThis.fetch = original;
  }
});
