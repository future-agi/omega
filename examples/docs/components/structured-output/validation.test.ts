// What runJson checks: every violation in one error, `pattern` included.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { reply } from "./replies.ts";
import { main } from "./validation.ts";

test("all violations are listed in one error, and a pattern mismatch fails", async () => {
  // Each call's reply is refused, and so is its repair turn's, which repeats it.
  const broken = '{"sku":"banana","quantity":0,"tags":["a","b","c"],"status":"pending","extra":true}';
  const patternOnly = '{"sku":"banana","quantity":3,"tags":[],"status":"open"}';
  const exchanges = [reply(broken, "01"), reply(broken, "02"), reply(patternOnly, "03"), reply(patternOnly, "04")];
  const { result, requests } = await withReplay({ exchanges }, main);

  assert.equal(
    result.broken,
    "Structured output failed validation: $.quantity must be >= 1; $.sku must match the pattern ^SKU-[0-9]+$; " +
      "$.status must be one of [\"open\",\"closed\"]; $.tags must have at most 2 item(s); $.extra is not allowed"
  );
  assert.equal(result.patternOnly, "Structured output failed validation: $.sku must match the pattern ^SKU-[0-9]+$");
  assert.match(requests[2]!.view.system, /"pattern":"\^SKU-\[0-9\]\+\$"/, "the pattern is shown to the model");
  assert.match(requests[1]!.view.messages.at(-1)!.text, /^Your last reply was rejected: Structured output failed validation: \$\.quantity must be >= 1/);
});
