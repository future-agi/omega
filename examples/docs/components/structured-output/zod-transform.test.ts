// A Zod transform: the model is shown the input JSON Schema, sent without strict mode, and the value is
// what the transform returns.
import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod/v4";
import { withReplay } from "@omega/core/testing";
import { reply } from "./replies.ts";
import { main } from "./zod-transform.ts";

test("the model writes the input shape, and result.value is the transform's output", async () => {
  const { result, requests } = await withReplay({ exchanges: [reply('{"cents":4250}')] }, main);

  assert.deepEqual(result, { amount: { usd: 42.5 }, json: { cents: 4250 } });
  assert.match(requests[0]!.view.system, /"properties":\{"cents":\{"type":"integer"/);
  const format = (requests[0]!.body.text as { format: { strict: boolean; schema: Record<string, unknown> } }).format;
  assert.equal(format.strict, false, "the input side has no additionalProperties: false, so strict mode is off");
  assert.equal(format.schema.additionalProperties, undefined);
});

test("z.toJSONSchema without io: \"input\" refuses the transform", () => {
  const Amount = z.object({ cents: z.number().int() }).transform((amount) => ({ usd: amount.cents / 100 }));
  assert.throws(() => z.toJSONSchema(Amount), /Transforms cannot be represented in JSON Schema/);
});
