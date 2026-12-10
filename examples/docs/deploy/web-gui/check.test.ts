// Pins what the "Check that it works" command prints, so the page's output block and this test fail
// together when `omega web` answers differently.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./check.ts";

test("two turns share a history, another website is refused, and SIGTERM exits 0", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const lines = await main();
  const expected = [
    "GET / -> 200 text/html; charset=utf-8",
    'POST /api/chat -> 200 Noted: "Can I return a gift?".',
    'POST /api/chat -> 200 You have asked 2 questions. The first was "Can I return a gift?".',
    'POST /api/chat from https://other.example -> 403 {"error":"forbidden","reason":"cross-origin request from \\"https://other.example\\" refused (only this server\'s own page may call it)"}',
    "model calls: 2, model name sent: my-model",
    "SIGTERM -> exit code 0"
  ];
  assert.deepEqual(lines, expected);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), expected.map((line) => [line]));
});
