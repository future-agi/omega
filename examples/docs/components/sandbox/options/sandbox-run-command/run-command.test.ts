// Each SandboxRunCommand field, asserted on a real LocalSandbox: stdin reaches the program, a
// command's env wins over the policy's, output callbacks run while the command is still running,
// and aborting the signal stops it with `cancelled: true`.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LocalSandbox } from "@omega/core";
import { main } from "./run-command.ts";

test("stdin, env, live output and cancellation", async (t) => {
  t.mock.method(console, "log", () => {});
  const { piped, tier, streamed, events, stopped } = await main();
  assert.equal(piped.stdout, "order A-1042");
  assert.equal(tier.stdout, "command\n");
  assert.deepEqual(events, ["stdout: step 1", "stderr: step 2", "result: exit 0"]);
  assert.equal(streamed.stdout, "step 1\n");
  assert.equal(streamed.stderr, "step 2\n");
  assert.equal(stopped.cancelled, true);
  assert.equal(stopped.timedOut, false);
  assert.equal(stopped.exitCode, 130);
});

test("the first chunk arrives while the command is still running", async () => {
  const root = await mkdtemp(join(tmpdir(), "omega-run-live-"));
  try {
    const sandbox = new LocalSandbox({ mode: "local", root });
    let firstChunkAt = 0;
    const result = await sandbox.run({
      command: "node",
      args: ["-e", "console.log('now'); setTimeout(() => console.log('later'), 500)"],
      onStdoutChunk: () => { firstChunkAt ||= Date.now(); }
    });
    const resolvedAt = Date.now();
    assert.equal(result.stdout, "now\nlater\n");
    assert.ok(resolvedAt - firstChunkAt >= 300, `first chunk only ${resolvedAt - firstChunkAt} ms before the result`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an already-aborted signal never starts the command", async () => {
  const root = await mkdtemp(join(tmpdir(), "omega-run-aborted-"));
  try {
    const result = await new LocalSandbox({ mode: "local", root }).run({
      command: "node",
      args: ["-e", "require('fs').writeFileSync('ran', '')"],
      signal: AbortSignal.abort()
    });
    assert.deepEqual(
      [result.exitCode, result.cancelled, result.stderr],
      [130, true, "Command cancelled before start."]
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a throwing output callback does not fail the command", async () => {
  const root = await mkdtemp(join(tmpdir(), "omega-run-throw-"));
  try {
    const result = await new LocalSandbox({ mode: "local", root }).run({
      command: "node",
      args: ["-e", "console.log('ok')"],
      onStdoutChunk: () => { throw new Error("display closed"); }
    });
    assert.deepEqual([result.exitCode, result.stdout], [0, "ok\n"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a program that cannot start is a result with exit code 1, not a throw", async () => {
  const root = await mkdtemp(join(tmpdir(), "omega-run-missing-"));
  try {
    const result = await new LocalSandbox({ mode: "local", root }).run({ command: "omega-no-such-program" });
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /ENOENT/);
    assert.equal(result.timedOut, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
