// The worker claims the delegation, the model is shown the message, and the delivery is closed with
// the model's answer and the run's trace; a model error closes it as failed instead.
import assert from "node:assert/strict";
import { test } from "node:test";
import { vendorEndpoint, withReplay } from "@omega/core/testing";
import { main as noKey } from "./worker-no-key.ts";
import { main as worker } from "./worker.ts";

const MODEL = "openai:gpt-4o-mini";

test("a worker claims a delivery, runs an agent on it and acknowledges it with evidence", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await noKey();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["delivery: acknowledged, summary: Upload retries now back off exponentially."],
    ["next claim: nothing queued"]
  ]);
  assert.equal(requests.length, 1, "one model call, for the one delivery");
  assert.equal(requests[0]!.view.system, "Answer with one line of release notes.");
  assert.ok(requests[0]!.view.messages.some((message) =>
    message.role === "user" && message.text === "Upload retries now back off exponentially."));
  const done = result.done!;
  assert.equal(done.status, "acknowledged");
  assert.equal(done.acknowledgement?.status, "handled");
  assert.equal(done.acknowledgement?.by.id, "agent:worker");
  assert.equal(done.claimedBy?.id, "agent:worker");
  assert.equal(done.evidenceRefs.length, 1);
  assert.match(done.evidenceRefs[0]!, /^trace:\S+$/);
  assert.equal(result.idle, undefined);
  assert.equal(result.snapshot.summary.acknowledgedCount, 1);
});

test("a model error closes the delivery as failed, with the error as its summary", async (t) => {
  t.mock.method(console, "log", () => {});
  const refused = {
    request: { method: "POST", url: vendorEndpoint(MODEL).url },
    response: { status: 500, json: { error: { message: "The server had an error." } } }
  };
  const { result } = await withReplay({ exchanges: [refused] }, () => worker(MODEL));
  assert.equal(result.done?.status, "failed");
  assert.equal(result.done?.acknowledgement?.status, "failed");
  assert.match(result.done?.acknowledgement?.summary ?? "", /500|The server had an error/);
  assert.equal(result.snapshot.summary.acknowledgedCount, 0);
});
