// The agent's `sandbox` policy: absent means mode "none", so the write throws inside the tool; a
// local policy lets the same tool write inside its root.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./spec-sandbox.ts";
import { RECORDED, main as noKey } from "./spec-sandbox-no-key.ts";

test("no sandbox policy disables file writes; a local policy allows them inside the root", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: RECORDED }, main);
  assert.deepEqual(
    [result.withoutSandbox.toolResults[0]!.error, result.withSandbox.toolResults[0]!.ok],
    ["Sandbox file writes are disabled for this agent.", true]
  );
});

test("the no-key runner prints both outcomes and the saved file", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await noKey();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "no sandbox: failed: Sandbox file writes are disabled for this agent.",
    "local: saved",
    "file: buy milk"
  ]);
});
