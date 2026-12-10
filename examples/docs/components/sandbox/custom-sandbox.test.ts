// A sandbox you implement is used for every tool call of the run: reads reach the wrapped
// LocalSandbox, and its refusal comes back to the model as a failed tool result.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./custom-sandbox.ts";
import { RECORDED, main as noKey } from "./custom-sandbox-no-key.ts";

test("the run's tools go through the custom sandbox", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: RECORDED }, main);
  assert.deepEqual(
    result.toolResults.map((r) => [r.name, r.ok, r.error ?? null]),
    [
      ["read_note", true, null],
      ["save_note", false, "This workspace is read-only."]
    ]
  );
  assert.match(requests[2]!.view.toolResults.at(-1)!.output, /This workspace is read-only\./);
  assert.match(String(result.content), /read-only/);
});

test("the no-key runner prints each tool result", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await noKey();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    'read_note {"text":"buy milk\\n"}',
    "save_note failed: This workspace is read-only."
  ]);
});
