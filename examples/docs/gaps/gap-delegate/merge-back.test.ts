// Merge-back, keyless. The first test pins the options example. The others pin what the page states
// about the local environment: the check runs in a bash login shell, and a file path that could leave
// the tree (`..`, absolute) is refused before anything is written.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createLocalMergeBackEnvironment, mergeBackForgedCode } from "@omega/core";
import { main } from "./merge-back.ts";

export const EXPECTED = [
  "no verify command: merged false, verified false; no verify command — unverifiable code is never merged (fail-closed)",
  "check fails: merged false, verified false; verification failed — not merged (fail-closed)",
  "below the bar: merged false, verified false; claimed fitness 0.6 below merge bar 0.8",
  "gate off: merged true, verified false; merged without verification (gate disabled by caller)",
  "passes: merged true, verified true; verified + merged to canonical",
  "canonical src/price.js: v3"
];

test("merge-back refuses unless the check ran and passed", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});

function scratch() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omega-merge-back-")));
  const canonicalRoot = join(root, "canonical");
  mkdirSync(canonicalRoot);
  return { root, canonicalRoot, tmpRoot: join(root, "workspaces") };
}

test("limit: the local environment runs the check in a non-login bash shell with a minimal env", async () => {
  const { canonicalRoot, tmpRoot } = scratch();
  const result = await mergeBackForgedCode(
    { id: "shell", sourceTeamId: "t", goalId: "g", files: [{ path: "a.txt", content: "a" }],
      verifyCommand: "shopt -q login_shell && echo login-shell || echo non-login-shell" },
    createLocalMergeBackEnvironment({ canonicalRoot, tmpRoot })
  );
  assert.equal(result.merged, true);
  assert.match(result.verifyOutput ?? "", /non-login-shell/);
});

test("fixed: a file path with .. or an absolute path is refused before anything is written", async () => {
  const { root, canonicalRoot, tmpRoot } = scratch();
  for (const path of ["../outside.txt", join(root, "outside.txt")]) {
    const result = await mergeBackForgedCode(
      { id: "escape", sourceTeamId: "t", goalId: "g", verifyCommand: "true", files: [{ path, content: "escaped" }] },
      createLocalMergeBackEnvironment({ canonicalRoot, tmpRoot })
    );
    assert.equal(result.merged, false, path);
    assert.match(result.reason, /unsafe path/, path);
  }
  assert.equal(existsSync(join(root, "outside.txt")), false);
});
