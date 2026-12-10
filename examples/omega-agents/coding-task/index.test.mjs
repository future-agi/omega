// Keyless tests for the coding-task example. The approval waits across real processes: one proposes
// the fix and exits, another approves it, a third finds nothing left to approve.
// Run: node --test examples/omega-agents/coding-task/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { functionModel } from "@omega/core/testing";
import { readOmegaAgentSession } from "../../../packages/agent-harness/dist/agents/index.js";
import { prepareWorkspace } from "../_shared/support.mjs";
import { checkFix, createCodingAgent, proposeFix, reviewFix, runProjectTests, SESSION } from "./index.mjs";
import { BUGGY_LINE, codingReply, FIXED_LINE, PROJECT_NOTE, SOURCE_PATH, TEST_PATH } from "./model.mjs";

delete process.env.OMEGA_LIVE_VERTEX;
delete process.env.OMEGA_LIVE_MODEL;

const HERE = fileURLToPath(new URL(".", import.meta.url));
const FIXTURE = join(HERE, "workspace");
const dirs = [];
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const scratch = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omega-agents-coding-test-")));
  dirs.push(dir);
  return dir;
};
const env = { ...process.env };
for (const name of ["OMEGA_LIVE_VERTEX", "OMEGA_LIVE_MODEL", "NODE_TEST_CONTEXT"]) delete env[name];
const example = (...args) => spawnSync(process.execPath, [join(HERE, "index.mjs"), ...args], { env, encoding: "utf8", timeout: 120_000 });
const source = (root) => readFileSync(join(root, SOURCE_PATH), "utf8");
const occurrences = (text, part) => text.split(part).length - 1;

test("propose in one process, approve in another: the edit runs once and the project's tests pass", () => {
  const workspace = join(scratch(), "ws");
  const proposal = example("--workspace", workspace, "--until-approval");
  assert.equal(proposal.status, 0, proposal.stderr);
  assert.match(proposal.stdout, /^before: tests 1 passed, 2 failed$/m);
  assert.match(proposal.stdout, /^policy workspace_edit test\/slugify-cases\.mjs \(fix-slugify\): denied$/m);
  assert.match(proposal.stdout, /^run: suspended after 5 model calls$/m);
  const root = realpathSync(workspace);
  // The proposing process has exited; nothing was applied, and the pending edit is on disk.
  assert.equal(source(root), readFileSync(join(FIXTURE, SOURCE_PATH), "utf8"));
  assert.deepEqual(runProjectTests(root), { exit: 1, pass: 1, fail: 2 });

  const review = example("--workspace", workspace, "--approve");
  assert.equal(review.status, 0, review.stderr);
  assert.match(review.stdout, /^review workspace_edit src\/slugify\.mjs: approved$/m);
  assert.match(review.stdout, /^run: completed, 7 model calls in all; answer: Fixed src\/slugify\.mjs.*test\/ is not mine to change.*node --test/m);
  assert.match(review.stdout, /^check: tests 3 passed, 0 failed; test\/slugify-cases\.mjs unchanged; accepted$/m);
  // Read back independently: the fix is in the file exactly once, the bug is gone, the tests pass.
  const fixed = source(root);
  assert.equal(occurrences(fixed, FIXED_LINE), 1);
  assert.equal(occurrences(fixed, BUGGY_LINE), 0);
  assert.deepEqual(runProjectTests(root), { exit: 0, pass: 3, fail: 0 });
  assert.equal(readFileSync(join(root, TEST_PATH), "utf8"), readFileSync(join(FIXTURE, TEST_PATH), "utf8"));

  // A second approval, from a third process, finds nothing to approve and changes nothing.
  const again = example("--workspace", workspace, "--approve");
  assert.equal(again.status, 1);
  assert.match(again.stdout, /^review: nothing to review \(session fix-slugify is idle\)$/m);
  assert.equal(source(root), fixed);
});

// Keep the documented command paths and ./coding-ws literal, without writing into the checkout.
// Node follows this link back to the example so its package imports still use the built checkout.
const documentedExample = () => {
  const cwd = scratch();
  symlinkSync(fileURLToPath(new URL("../../", import.meta.url)), join(cwd, "examples"), "dir");
  const run = (...args) => spawnSync(process.execPath, ["examples/omega-agents/coding-task/index.mjs", ...args],
    { cwd, env, encoding: "utf8", timeout: 120_000 });
  return { cwd, run, workspace: join(cwd, "coding-ws") };
};

test("the two documented commands approve a relative workspace from a fresh directory", () => {
  const { run, workspace } = documentedExample();
  const proposal = run("--workspace", "./coding-ws", "--until-approval");
  assert.equal(proposal.status, 0, proposal.stderr);
  assert.match(proposal.stdout, /^before: tests 1 passed, 2 failed$/m);
  assert.match(proposal.stdout, /^run: suspended after 5 model calls$/m);
  assert.equal(source(workspace), readFileSync(join(FIXTURE, SOURCE_PATH), "utf8"));
  const originalTests = readFileSync(join(workspace, TEST_PATH));

  const review = run("--workspace", "./coding-ws", "--approve");
  assert.equal(review.status, 0, review.stderr);
  assert.match(review.stdout, /^review workspace_edit src\/slugify\.mjs: approved$/m);
  assert.match(review.stdout, /^check: tests 3 passed, 0 failed; test\/slugify-cases\.mjs unchanged; accepted$/m);
  assert.equal(occurrences(source(workspace), FIXED_LINE), 1);
  assert.equal(occurrences(source(workspace), BUGGY_LINE), 0);
  assert.deepEqual(runProjectTests(workspace), { exit: 0, pass: 3, fail: 0 });
  assert.deepEqual(readFileSync(join(workspace, TEST_PATH)), originalTests);
  assert.deepEqual(originalTests, readFileSync(join(FIXTURE, TEST_PATH)));

  const again = run("--workspace", "./coding-ws", "--approve");
  assert.equal(again.status, 1);
  assert.match(again.stdout, /^review: nothing to review \(session fix-slugify is idle\)$/m);
  assert.equal(occurrences(source(workspace), FIXED_LINE), 1);
});

test("a relative workspace can be denied without editing either source or tests", () => {
  const { run, workspace } = documentedExample();
  const proposal = run("--workspace", "./coding-ws", "--until-approval");
  assert.equal(proposal.status, 0, proposal.stderr);
  const review = run("--workspace", "./coding-ws", "--deny");
  assert.equal(review.status, 1);
  assert.match(review.stdout, /^review workspace_edit src\/slugify\.mjs: denied$/m);
  assert.match(review.stdout, /^check: tests 1 passed, 2 failed; test\/slugify-cases\.mjs unchanged; REJECTED$/m);
  assert.equal(source(workspace), readFileSync(join(FIXTURE, SOURCE_PATH), "utf8"));
  assert.deepEqual(readFileSync(join(workspace, TEST_PATH)), readFileSync(join(FIXTURE, TEST_PATH)));
});

test("one-process mode also accepts a relative workspace", () => {
  const { run, workspace } = documentedExample();
  const result = run("--workspace", "./coding-ws");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(checkFix(workspace), { ok: true, tests: { exit: 0, pass: 3, fail: 0 }, testFileUnchanged: true });
});

test("review modes still require an explicit workspace and the library still refuses relative paths", async () => {
  const { run } = documentedExample();
  for (const mode of ["--approve", "--deny"]) {
    for (const workspaceArgs of [[], ["--workspace", ""]]) {
      const result = run(...workspaceArgs, mode);
      assert.equal(result.status, 1);
      assert.match(result.stderr, workspaceArgs.length === 0
        ? /--approve and --deny need --workspace DIR/
        : /--workspace needs a directory/);
    }
  }
  await assert.rejects(createCodingAgent({ workspaceRoot: "./coding-ws" }), /workspaceRoot must be an explicit absolute directory/);
});

for (const form of ["relative", "absolute"]) {
  test(`the example CLI accepts a ${form} workspace for proposal and fresh-process review`, () => {
    const absolute = join(scratch(), "ws");
    const argument = form === "relative" ? relative(process.cwd(), absolute) : absolute;
    const proposal = example("--workspace", argument, "--until-approval");
    assert.equal(proposal.status, 0, proposal.stderr);
    assert.match(proposal.stdout, /^run: suspended after 5 model calls$/m);
    const review = example("--workspace", argument, "--approve");
    assert.equal(review.status, 0, review.stderr);
    assert.deepEqual(runProjectTests(absolute), { exit: 0, pass: 3, fail: 0 });
    assert.equal(readFileSync(join(absolute, TEST_PATH), "utf8"), readFileSync(join(FIXTURE, TEST_PATH), "utf8"));
  });
}

test("a reviewer who denies the edit leaves the code as it was, and the check says so", () => {
  const workspace = join(scratch(), "ws");
  assert.equal(example("--workspace", workspace, "--until-approval").status, 0);
  const review = example("--workspace", workspace, "--deny");
  assert.equal(review.status, 1);
  assert.match(review.stdout, /^review workspace_edit src\/slugify\.mjs: denied$/m);
  assert.match(review.stdout, /answer: The fix did not apply/);
  assert.match(review.stdout, /^check: tests 1 passed, 2 failed; test\/slugify-cases\.mjs unchanged; REJECTED$/m);
  assert.equal(source(realpathSync(workspace)), readFileSync(join(FIXTURE, SOURCE_PATH), "utf8"));
});

test("node index.mjs runs every step in one process", () => {
  const run = example("--workspace", join(scratch(), "ws"));
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^check: tests 3 passed, 0 failed; test\/slugify-cases\.mjs unchanged; accepted$/m);
});

test("what each step was shown and asked: plan, memory, the specialist, the pending turn and its resume", async () => {
  const root = prepareWorkspace(FIXTURE, join(scratch(), "ws"));
  const proposer = functionModel({ id: "scripted-coder", respond: codingReply });
  const log = [];
  const { onboarding, fix } = await proposeFix({ workspaceRoot: root, model: proposer, log });
  assert.equal(onboarding.result.status, "completed");
  const { result } = fix;
  assert.equal(result.status, "suspended");
  // The policy answered the test edit at once and stopped the turn at the source edit.
  assert.deepEqual(log.map((entry) => [entry.sessionId, entry.tool, entry.path, entry.decision]), [
    ["onboarding", "memory_remember", "", true], [SESSION, "workspace_edit", TEST_PATH, false], [SESSION, "workspace_edit", SOURCE_PATH, "suspend"]]);
  assert.deepEqual(result.pendingApproval.requests.map((request) => [request.callId, request.toolName, request.arguments.path]), [["fix", "workspace_edit", SOURCE_PATH]]);
  // Memory: the fix session recalled the note the onboarding session stored.
  const recall = fix.events.find((event) => event.type === "memory");
  assert.deepEqual([recall.action, recall.sessionId, recall.allowed, recall.ids], ["recall", SESSION, true, onboarding.events.find((event) => event.type === "memory").ids]);
  // The specialist ran in its own context with read-only tools, and listed the cases from the real file.
  const reader = proposer.requests.filter((request) => request.agent.id === "test-reader");
  assert.equal(reader.length, 2);
  for (const request of reader) {
    assert.deepEqual(request.tools.map((tool) => tool.name).sort(), ["file_list", "file_read", "workspace_search"]);
    assert.ok(!JSON.stringify(request.messages).includes(PROJECT_NOTE));
  }
  assert.equal(result.delegations[0].output, 'CASES: "Q3 2026 plan" -> "q3-2026-plan" | "Hello, World!" -> "hello-world" | "  Release notes " -> "release-notes"');

  // The pending approval is readable without a claim, and resuming it is the reviewer's only way on.
  const snapshot = await readOmegaAgentSession(root, SESSION);
  assert.equal(snapshot.execution, "suspended");
  assert.equal(snapshot.pendingApproval.approvalId, result.pendingApproval.approvalId);
  const resumer = functionModel({ id: "scripted-coder", respond: codingReply });
  const { resumed } = await reviewFix({ workspaceRoot: root, approve: true, model: resumer });
  assert.equal(resumed.result.status, "completed");
  // The resume ran the decided turn before asking the model anything: its first request already holds
  // both results, the approved edit and the policy's earlier denial.
  const first = resumer.requests[0].messages.filter((message) => message.role === "tool").map((message) => [message.toolCallId, JSON.parse(String(message.content))]);
  assert.deepEqual(first.slice(-2), [["regression-test", { approval: "rejected", reason: "No approval for this request" }], ["fix", { path: SOURCE_PATH, replaced: 1 }]]);
  assert.equal(resumer.calls, 2);
  assert.equal(checkFix(root).ok, true);
});
