// The lifecycle you record, skipped calls, expected statuses, the registry the records go to, the
// headers every call carries, and the request-boundary gates.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./conformance-options.ts";

test("each option moves the report as documented", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const runs = await main();
  assert.equal(runs["promoted"].lifecycle.lifecycle.reviewerId, "release-bot");
  assert.equal(runs["promoted"].lifecycle.lifecycle.reason, "Nightly smoke passed");
  assert.equal(runs["no calls"].invocation, undefined);
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "promoted         passed: every gate passed",
    "accepted only    warning: lifecycle_promoted=warning",
    "no calls         warning: invocation_succeeded=skipped",
    "expects waiting  failed: invocation_succeeded=failed, status_poll_succeeded=skipped",
    "boundary checked passed: every gate passed",
    "request boundary: 7/7 gates passed",
    "registry: 7 call records, source ci"
  ]);
  assert.equal(runs["promoted"].gates.some((gate) => gate.id.startsWith("request_boundary_")), false, "only when asked");
});
