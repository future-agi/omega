// RunInput `signal`: an abort rejects the run with an AbortError; an aborted signal stops it before any call.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { callTools } from "../../replies.ts";
import { main } from "./signal.ts";

test("aborting mid-run rejects it, and an already aborted signal makes no model call", async () => {
  const exchanges = [callTools([{ id: "call_01", name: "lookup_order", arguments: { orderId: "A-1042" } }])];
  const { result, requests } = await withReplay({ exchanges }, main);

  assert.ok(result.cancelled instanceof Error);
  assert.equal(result.cancelled.name, "AbortError");
  assert.ok(result.neverStarted instanceof Error);
  assert.equal(result.neverStarted.name, "AbortError");
  assert.equal(requests.length, 1, "the first run made one call before the abort; the second made none");
});
