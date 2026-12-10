// A secret-named field is redacted with or without the list; forbiddenSubstrings catches the same value
// elsewhere in the output, fails no_secret_values, and replaces it in the report.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./forbidden-substrings.ts";

test("the token field is always redacted; only the list catches the token in free text", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "forbidden []: no_secret_values passed",
    '  report stores {"connected":true,"sessionToken":"[redacted]","greeting":"session tok-7f3a91 open"}',
    'forbidden ["tok-7f3a91"]: no_secret_values failed',
    '  report stores {"connected":true,"sessionToken":"[redacted]","greeting":"session [redacted] open"}'
  ]);
});
