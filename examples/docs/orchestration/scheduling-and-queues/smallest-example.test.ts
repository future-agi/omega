// Before 02:00 the schedule is not due; at 02:00:07 its epoch is queued once; a later check the same
// night finds it already queued; the worker runs the one run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { DIGEST_REPLY, digestExchanges } from "./replies.ts";
import { main } from "./smallest-example.ts";

test("a daily schedule queues tonight's run once", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: digestExchanges }, main);
  assert.equal(requests.length, 1);
  assert.equal(result.dispatched, 1);
  assert.equal(result.runs[0]!.output!.content, DIGEST_REPLY);
  assert.equal(result.runs[0]!.metadata!.durableTaskScheduleRunKey, "nightly::digest::digest-20260925T020000Z");
});
