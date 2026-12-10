// A manifest for a real coding CLI: the profile puts the task last on the command line, copies only
// the variable the manifest names, and keeps the manifest's timeout. Claude Code runs in its default
// permission mode. Nothing is started.
import assert from "node:assert/strict";
import { test } from "node:test";
import { HOST_ENV, main as noKey } from "./real-cli-no-key.ts";
import { main, TASK } from "./real-cli.ts";

test("the task is the last argument, and only the named variable reaches the profile", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { manifest, profile } = await noKey();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    `runs: claude -p --permission-mode default "${TASK}"`,
    "variables passed: ANTHROPIC_API_KEY",
    "timeout: 1200000 ms"
  ]);
  assert.equal(TASK, "Make the failing test in test/dates.test.ts pass.");
  assert.deepEqual(profile.args, ["-p", "--permission-mode", "default", TASK]);
  assert.deepEqual(profile.env, { ANTHROPIC_API_KEY: HOST_ENV.ANTHROPIC_API_KEY });
  assert.equal(manifest.adapterId, "claude-code");
  assert.equal(manifest.runtimeKind, "code_worker");
});

test("with the variable unset, the profile carries no environment of its own", async (t) => {
  t.mock.method(console, "log", () => {});
  const { profile, lines } = await main({ UPSTREAM_TOKEN: "placeholder-token" });
  assert.equal(profile.env, undefined);
  assert.equal(lines[1], "variables passed: none");
});
