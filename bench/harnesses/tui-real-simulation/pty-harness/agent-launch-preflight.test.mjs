// Unit regression for the agent-launch preflight and the child-exit classification.
//
// The defect: `packages/core/dist` was rebuilt without an export `packages/cli/dist` still imported,
// so the CLI died in the ESM loader on every spawn. Measured on the live corpus-10k campaign
// (`goal10k`, 2026-07-28): 23 consecutive attempts, exit 1, ~1.0 s each, every one recorded
// `child-exited` — the same string a mid-turn crash gets — while nothing was ever asked of a model.
// Two facts had to become visible: that a shard's binary does not load, and that a child which dies
// before the prompt is an ABSENT attempt rather than a failed one.

import { strict as assert } from "node:assert";
import test from "node:test";
import {
  AGENT_EXITED_BEFORE_PROMPT,
  AGENT_LAUNCH_PROBE_ARGS,
  CHILD_EXITED,
  DEFAULT_LAUNCH_BACKOFF_MS,
  LAUNCH_BACKOFF_ENV,
  LAUNCH_PREFLIGHT_ENV,
  classifyChildExit,
  evaluateAgentLaunch,
  isRuntimeLoadFailure,
  launchDiagnostic,
  launchPreflightBackoffMs,
  launchPreflightEnabled,
  preflightAgentLaunch,
} from "./agent-launch-preflight.mjs";

// The exact bytes the live campaign captured, 23 times.
const LIVE_LOAD_FAILURE = [
  "file:///repo/packages/cli/dist/memory-command.js:3",
  "import { planOperationalLessonSweep } from \"@omega/core\";",
  "",
  "SyntaxError: The requested module '@omega/core' does not provide an export named 'planOperationalLessonSweep'",
  "    at #asyncInstantiate (node:internal/modules/esm/module_job:335:21)",
  "    at async ModuleJob.run (node:internal/modules/esm/module_job:439:5)",
  "",
  "Node.js v26.4.0",
].join("\n");

test("the live load failure is recognised as the runtime refusing the program", () => {
  assert.equal(isRuntimeLoadFailure(LIVE_LOAD_FAILURE), true);
});

test("every loader failure shape is recognised", () => {
  for (const text of [
    "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'x' imported from y",
    "Error: Cannot find module './missing.js'",
    "Error [ERR_REQUIRE_ESM]: require() of ES Module",
    "Error [ERR_PACKAGE_PATH_NOT_EXPORTED]: No \"exports\" main defined",
    "Error [ERR_UNKNOWN_FILE_EXTENSION]: Unknown file extension \".ts\"",
    "    at ModuleLoader.import (node:internal/modules/esm/loader:646:26)",
  ]) {
    assert.equal(isRuntimeLoadFailure(text), true, text);
  }
});

test("ordinary agent and CLI output is NOT a load failure", () => {
  // This gate can stop a live campaign. Anything it matches by accident costs the whole run.
  for (const text of [
    "",
    "0.0.1",
    "omega chat — type a task",
    "unknown option '--version'",
    "SyntaxError: unexpected token in the user's python file at line 3",
    "the tool reported: Cannot find the file you asked me to open",
    "error: request failed with status 429",
  ]) {
    assert.equal(isRuntimeLoadFailure(text), false, JSON.stringify(text));
  }
});

test("a non-zero exit alone never fails the preflight", () => {
  // A CLI that does not recognise the probe flag is still able to run a task; aborting the campaign
  // over that would be a worse defect than the one this file fixes.
  const verdict = evaluateAgentLaunch({ status: 1, signal: null, stdout: "", stderr: "unknown option '--version'\n" });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.runtimeLoadFailure, false);
  assert.equal(verdict.status, 1);
});

test("a proven load failure fails the preflight and keeps the diagnostic", () => {
  const verdict = evaluateAgentLaunch({ status: 1, signal: null, stdout: "", stderr: LIVE_LOAD_FAILURE });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, "runtime-refused-to-load");
  assert.equal(verdict.runtimeLoadFailure, true);
  assert.match(verdict.diagnostic, /does not provide an export named 'planOperationalLessonSweep'/u);
});

test("a launcher that cannot be spawned fails the preflight", () => {
  const verdict = evaluateAgentLaunch({ error: new Error("spawn ENOENT") });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, "launcher-not-spawnable");
  assert.match(verdict.diagnostic, /ENOENT/u);
});

test("an unspawnable launcher is named, but is NOT the runtime refusing the program", () => {
  // The shard abort keys on `runtimeLoadFailure`, not on `!ok`, so this distinction decides whether
  // a tree with no build behaves as it always did. "There is no binary here" already has a precise
  // and immediate owner in the per-task `runner-setup-failed` path; only "the runtime refused the
  // program that IS here" is the defect this gate was measured against.
  const verdict = evaluateAgentLaunch({ error: new Error("spawn omega ENOENT") });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.runtimeLoadFailure, false);
});

test("a healthy launcher passes", () => {
  const verdict = evaluateAgentLaunch({ status: 0, signal: null, stdout: "0.0.1\n", stderr: "" });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.reason, "launcher-loads");
});

test("the probe goes through the launcher a task would actually use", () => {
  const seen = [];
  const verdict = preflightAgentLaunch(
    { executable: "/usr/bin/node", argsPrefix: ["/repo/packages/cli/dist/index.js"] },
    {
      spawn: (executable, args) => {
        seen.push({ executable, args });
        return { status: 0, stdout: "0.0.1", stderr: "" };
      },
    },
  );
  assert.equal(verdict.ok, true);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].executable, "/usr/bin/node");
  assert.deepEqual(seen[0].args, ["/repo/packages/cli/dist/index.js", ...AGENT_LAUNCH_PROBE_ARGS]);
});

test("a throwing spawn is a failure, not a crash", () => {
  const verdict = preflightAgentLaunch({ executable: "/nope" }, {
    spawn: () => {
      throw new Error("spawn ENOENT /nope");
    },
  });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, "launcher-not-spawnable");
});

test("the diagnostic keeps the tail, drops blank lines, and strips terminal control bytes", () => {
  const esc = String.fromCharCode(27);
  const noisy = `${esc}[2J${esc}[Hfirst\n\n\n${esc}[31mSyntaxError: boom${esc}[0m\nNode.js v26.4.0\n`;
  const diagnostic = launchDiagnostic(noisy);
  assert.equal(diagnostic.includes(esc), false);
  assert.match(diagnostic, /SyntaxError: boom/u);
  assert.match(diagnostic, /Node\.js v26\.4\.0/u);
  assert.equal(diagnostic.includes("\n\n"), false);
});

test("the diagnostic keeps only the last lines asked for", () => {
  const diagnostic = launchDiagnostic("a\nb\nc\nd\ne", 2);
  assert.equal(diagnostic, "d\ne");
});

test("a child that dies before the prompt is an ABSENT attempt, not a failed turn", () => {
  const classified = classifyChildExit({ promptTyped: false, screenText: LIVE_LOAD_FAILURE });
  assert.equal(classified.why, AGENT_EXITED_BEFORE_PROMPT);
  assert.equal(classified.runtimeLoadFailure, true);
  assert.match(classified.startupDiagnostic, /does not provide an export named/u);
});

test("a child that dies after the prompt keeps the historical reason", () => {
  const classified = classifyChildExit({ promptTyped: true, screenText: "agent working…\nboom" });
  assert.equal(classified.why, CHILD_EXITED);
  assert.equal(classified.runtimeLoadFailure, undefined);
});

test("the reason stays structural even when the diagnostic is unrecognised", () => {
  // A startup failure nobody has seen before must still be named a startup failure.
  const classified = classifyChildExit({ promptTyped: false, screenText: "segmentation fault" });
  assert.equal(classified.why, AGENT_EXITED_BEFORE_PROMPT);
  assert.equal(classified.runtimeLoadFailure, undefined);
  assert.equal(classified.startupDiagnostic, "segmentation fault");
});

test("the preflight is on by default and only an explicit off turns it off", () => {
  assert.equal(launchPreflightEnabled({}), true);
  assert.equal(launchPreflightEnabled({ [LAUNCH_PREFLIGHT_ENV]: "1" }), true);
  assert.equal(launchPreflightEnabled({ [LAUNCH_PREFLIGHT_ENV]: "" }), true);
  for (const off of ["0", "false", "off", "OFF"]) {
    assert.equal(launchPreflightEnabled({ [LAUNCH_PREFLIGHT_ENV]: off }), false, off);
  }
});

test("the abort backoff is configurable and defaults to a minute", () => {
  assert.equal(launchPreflightBackoffMs({}), DEFAULT_LAUNCH_BACKOFF_MS);
  assert.equal(launchPreflightBackoffMs({ [LAUNCH_BACKOFF_ENV]: "0" }), 0);
  assert.equal(launchPreflightBackoffMs({ [LAUNCH_BACKOFF_ENV]: "2500" }), 2500);
  assert.equal(launchPreflightBackoffMs({ [LAUNCH_BACKOFF_ENV]: "nonsense" }), DEFAULT_LAUNCH_BACKOFF_MS);
});
