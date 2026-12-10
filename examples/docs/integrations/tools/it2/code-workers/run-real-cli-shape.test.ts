// The real-CLI manifest run end to end against a stand-in executable (fake-bin/claude). The command is
// an absolute path to the stand-in, so the real `claude` on a developer's PATH is never started. Every
// argument after the command is the one the page shows.
import assert from "node:assert/strict";
import { access, constants } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { test } from "node:test";
import { main as shown } from "./real-cli.ts";
import { main, STAND_IN } from "./run-real-cli-shape.ts";

test("the stand-in runs exactly the command line the page shows, with only the command swapped", async (t) => {
  t.mock.method(console, "log", () => {});
  const page = await shown({ ANTHROPIC_API_KEY: "placeholder" });
  const { profile, result } = await main();
  assert.deepEqual(profile.args, page.profile.args);
  assert.deepEqual([result.command, ...(profile.args ?? [])], [STAND_IN, ...(page.profile.args ?? [])]);
  assert.equal(page.lines[0], `runs: claude ${(profile.args ?? []).map((arg) => (arg.includes(" ") ? JSON.stringify(arg) : arg)).join(" ")}`);
  assert.equal(result.status, "succeeded", result.stderr);
});

test("in default mode the worker gets the task as its last argument, edits nothing, and sees only the named variable", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { profile, result } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "status: succeeded, exit code 0",
    'stand-in claude: task "Make the failing test in test/dates.test.ts pass."\n' +
      "stand-in claude: permission mode default, so no file was edited without approval\n" +
      "stand-in claude: ANTHROPIC_API_KEY is set",
    "files now: dates.test.ts"
  ]);
  assert.deepEqual(profile.args, ["-p", "--permission-mode", "default", "Make the failing test in test/dates.test.ts pass."]);
  assert.deepEqual(Object.keys(profile.env ?? {}), ["ANTHROPIC_API_KEY"], "UPSTREAM_TOKEN is not passed");
  assert.equal(result.command, STAND_IN, "the run records the stand-in it started");
});

test("the command is the stand-in by absolute path, never a bare name resolved on PATH", async () => {
  assert.ok(isAbsolute(STAND_IN));
  assert.match(STAND_IN, /examples\/docs\/integrations\/tools\/it2\/code-workers\/fake-bin\/claude$/);
  await access(STAND_IN, constants.X_OK);
});

test("a CLI that rejects its flags fails the run with its exit code", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await main("/bin/false");
  assert.equal(result.status, "failed");
  assert.equal(result.exitCode, 1);
});
