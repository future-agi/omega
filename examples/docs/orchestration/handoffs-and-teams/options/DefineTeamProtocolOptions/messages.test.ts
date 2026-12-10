// Pins what each variant of messages.ts does to its judge on a plain two-agent team run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./messages.ts";

test("messages: each variant's verdict", async () => {
  assert.deepEqual(await main(), {
    "within": [
      "changelog.messages: pass (1.00)",
      "changelog.message.delegation: pass (1.00)",
      "changelog.message.handoff: pass (1.00)",
      "changelog.message.response: pass (1.00)"
    ],
    "tooFew": [
      "changelog.messages: FAIL (0.67)"
    ],
    "missingIntent": [
      "changelog.message.request: FAIL (0.00)"
    ]
  });
});
