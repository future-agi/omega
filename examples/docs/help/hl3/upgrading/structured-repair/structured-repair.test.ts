// The upgrade pair for runJson's repair turn: a bad reply now gets one more model call, and the error
// that ends the call is an OmegaStructuredOutputError, so String(error) no longer starts with "Error:".
// before.ts matches that text and lets the error escape; after.ts checks the class.
import assert from "node:assert/strict";
import { test } from "node:test";
import { OmegaStructuredOutputError } from "@omega/core";
import { main as after } from "./after.ts";
import { main as before } from "./before.ts";
import { triageModel } from "../structured-bounds/triage-model.ts";

const REFUSED = "Structured output failed validation: $.priority must be <= 3";

test("before.ts: the failure is no longer caught, since String(error) starts with OmegaStructuredOutputError:", async () => {
  const model = triageModel(['{"priority":5}', '{"priority":5}']);
  await assert.rejects(before(model), (error: unknown) => {
    assert.ok(error instanceof OmegaStructuredOutputError);
    assert.equal(String(error), `OmegaStructuredOutputError: ${REFUSED}`);
    return true;
  });
  assert.equal(model.inputs.length, 2, "the repair turn is one more model call");
});

test("after.ts: the failure is caught by its class, with the same message", async () => {
  const model = triageModel(['{"priority":5}', '{"priority":5}']);
  assert.deepEqual(await after(model), { failed: REFUSED });
  assert.match(model.inputs[1]!, /^Your last reply was rejected: Structured output failed validation: \$\.priority must be <= 3/);
});

test("after.ts: a reply the repair turn fixes is returned", async () => {
  const model = triageModel(['{"priority":5}', '{"priority":2}']);
  assert.deepEqual(await after(model), { value: { priority: 2 } });
  assert.equal(model.inputs.length, 2);
});
