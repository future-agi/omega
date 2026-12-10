// The block guardrail has no check, so it is kept on the spec and the refund runs anyway; the
// pre-action authorizer refuses the same call before it runs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main, refunds } from "./guardrails.ts";
import { main as noKey, recorded } from "./guardrails-no-key.ts";

test("guardrail only: the refund is issued; with the authorizer: refused", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  refunds.length = 0;
  const { guardrailOnly, enforced } = await noKey();
  assert.equal(guardrailOnly.toolResults[0]!.ok, true);
  assert.equal(enforced.toolResults[0]!.ok, false);
  assert.deepEqual(refunds, ["A-1042"], "only the unenforced run refunded");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "guardrail only: refund issued",
    "with the authorizer: refunds need a person"
  ]);
});

test("the guardrail is carried on the run's agent spec", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: recorded() }, () => main(false));
  assert.equal(result.toolResults[0]!.ok, true);
});
