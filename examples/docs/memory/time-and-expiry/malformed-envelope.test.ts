import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./malformed-envelope.ts";

test("applyTemporalEnvelope refuses what recall cannot read; a bad envelope put directly breaks search", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), {
    "apply an unreadable envelope": "threw MTEMP_INVALID_ENVELOPE",
    "apply to an unknown id": "returned undefined",
    "search before a bad put": "succeeded",
    after: "threw MTEMP_INVALID_ENVELOPE"
  });
});
