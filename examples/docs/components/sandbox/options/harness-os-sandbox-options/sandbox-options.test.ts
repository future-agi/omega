// sandboxOptions: the workspace is created under baseDir, output past maxOutputBytes is dropped and
// flagged, and a command with no timeout of its own stops at defaultTimeoutMs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./sandbox-options.ts";

test("baseDir, maxOutputBytes and defaultTimeoutMs shape every exec", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), {
    workspaceParent: "workspaces",
    loud: { bytes: 64, truncated: true },
    slow: { timedOut: true }
  });
});
