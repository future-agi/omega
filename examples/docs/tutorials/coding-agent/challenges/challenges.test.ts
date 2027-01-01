// The coding-agent tutorial's challenge solutions, run with the model's recorded replies and a real
// sandbox, shell and harness.
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { withReplay } from "@future-agi/omega-core/testing";
import type { Decision } from "../02-approval.ts";
import { BUGGY, FIXED, TEST, tempDir } from "../project.ts";
import { MODEL, fixingRun, retryingRun } from "../recorded.ts";
import { ALLOWED_COMMANDS, commandListPolicy, judge, main as allowCommands } from "./01-allow-commands.ts";
import { main as guardTheTest } from "./02-guard-the-test.ts";
import { main as retryWithTheFailure } from "./03-retry-with-the-failure.ts";

test("challenge 1: listed commands run, anything else is denied, whole line or nothing", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await allowCommands();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "approved: node --check src/math.mjs",
    "approved: git diff",
    "denied: git push",
    "denied: node test.mjs; rm -rf src"
  ]);
  assert.equal(judge("shell", { command: "  node test.mjs " }).approved, true, "surrounding spaces are ignored");
  assert.ok(ALLOWED_COMMANDS.includes("node test.mjs"));

  const decisions: Decision[] = [];
  const policy = commandListPolicy((decision) => decisions.push(decision));
  policy({ id: "a", toolName: "edit_file", callId: "c", arguments: { path: "test.mjs" }, reason: "test" }, {} as Parameters<typeof policy>[1]);
  assert.deepEqual(decisions, [{ tool: "edit_file", target: "test.mjs", approved: false, reason: "only files under src/ may change" }]);
});

test("challenge 2: a loose policy lets the agent weaken the test, and the second check keeps the fix out", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const home = tempDir("omega-coding-agent-test-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { result } = await withReplay({ exchanges: fixingRun() }, () => guardTheTest(MODEL, home));

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "test passes: passed; test unchanged: failed",
    "fix applied: false"
  ]);
  assert.deepEqual(result.run.receipts.map((r) => r.status), ["passed", "failed"]);
  assert.deepEqual(result.run.promotions.map((d) => d.decision), ["promote", "reject"]);
  assert.equal(readFileSync(join(result.project, "src", "math.mjs"), "utf8"), BUGGY, "the project keeps its code");
  assert.equal(readFileSync(join(result.project, "test.mjs"), "utf8"), TEST);
});

test("challenge 3: a failed check sends its output into the next attempt, which fixes the code", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const home = tempDir("omega-coding-agent-test-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { result, requests } = await withReplay({ exchanges: retryingRun() }, () => retryWithTheFailure(MODEL, home));

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "process: stopped",
    "checks: failed, passed",
    "fixed after 2 attempt(s)"
  ]);
  assert.deepEqual(result.run.promotions.map((d) => d.decision), ["reject", "promote"]);
  // The second attempt is a new conversation whose task carries the failed check's output.
  const second = requests[3]!.view.messages;
  assert.equal(second.length, 1);
  assert.ok(second[0]!.text.endsWith("The check said:\nnonzero_exit: exit 1 (exited): FAIL add(2, 3) = 1"));
  assert.equal(requests[5]!.view.messages.length, 1);
  assert.equal(result.run.record.spend.tokens, 360, "both attempts are charged to one budget");
  assert.equal(readFileSync(join(result.project, "src", "math.mjs"), "utf8"), FIXED);
  assert.deepEqual(result.run.value, { attempts: 2, fixed: true });
});

test("challenge 3: the budget bounds the retries: the attempt that crosses it kills the process", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const home = tempDir("omega-coding-agent-test-");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { result } = await withReplay({ exchanges: retryingRun() }, () => retryWithTheFailure(MODEL, home, 300));

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "process: killed",
    "checks: failed",
    "stopped: budget_exceeded"
  ]);
  assert.equal(result.run.record.spend.tokens, 360, "attempt 1 spent 180 of 300; attempt 2 took it to 360");
  assert.equal(result.run.receipts.length, 1, "the second attempt was never checked");
  assert.equal(readFileSync(join(result.project, "src", "math.mjs"), "utf8"), BUGGY, "the project keeps its code");
});
