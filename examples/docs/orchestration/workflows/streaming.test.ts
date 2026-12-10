// onEvent receives the events in order: each superstep's steps, the agent step's model stream in
// between, a checkpoint after every superstep, and one terminal event.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { STREAM_LOG, streamingExchanges } from "./replies.ts";
import { main } from "./streaming.ts";

test("onEvent sees every workflow event, model stream events included", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: streamingExchanges }, main);
  assert.equal(result.run.status, "succeeded");
  assert.equal(requests[0]!.view.stream, true, "the agent step asked for a stream");
  assert.deepEqual(result.log, STREAM_LOG);
});
