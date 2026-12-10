// The three opt-outs, asserted on the trace of one shared runtime: the default call writes an
// embodiment episode, feeds curiosity and runs the verifier; the opted-out call does none of those.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./opt-outs.ts";
import { RECORDED, main as noKey } from "./opt-outs-no-key.ts";

test("main returns one line per call", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: RECORDED }, main);
  assert.equal(result.length, 2);
  assert.match(result[1]!, /verifier calls: 0/);
});

test("each flag turns its helper's effect off for one call", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { requests } = await noKey();
  assert.equal(requests.length, 4, "the skipped verifier made no extra model call");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "default   episode written: true, curiosity observed: true, verifier calls: 1, skip traced: false",
    "opted out episode written: false, curiosity observed: false, verifier calls: 0, skip traced: true"
  ]);
});
