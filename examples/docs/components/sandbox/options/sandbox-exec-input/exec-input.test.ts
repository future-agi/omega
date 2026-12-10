// SandboxExecInput: env is set, envPassthrough forwards only the named host variable, stdin is
// piped in, cwd picks a directory in the workspace, and the output cap, timeout and signal stop a
// command in their own ways.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./exec-input.ts";

test("each exec input field has its effect", async (t) => {
  t.mock.method(console, "log", () => {});
  const r = await main();
  assert.equal(r.env.stdout, "hi demo-token -\n");
  assert.equal(r.stdin.stdout, "piped in");
  assert.equal(r.cwd.stdout, "input.txt\n");
  assert.deepEqual([r.capped.stdout, r.capped.truncated], ["xxxxxxxxxx", true]);
  assert.deepEqual([r.timeout.timedOut, r.timeout.cancelled ?? false], [true, false]);
  assert.deepEqual([r.cancelled.timedOut, r.cancelled.cancelled], [false, true]);
});
