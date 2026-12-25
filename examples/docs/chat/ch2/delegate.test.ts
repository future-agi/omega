// The background tasks page's smallest example: the two sub-agents, a foreground delegation, and a
// background lane, on the offline echo backend. Piped as the page shows it, then one line at a time.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { at, makeWorkspace, pipeChat } from "./chat-driver.ts";
import { SESSION, describe, main } from "./delegate.ts";

test("piped: one receipt per command; the researcher is read-only and its lane is artifact-only", () => {
  const ws = makeWorkspace({ files: { "README.md": "# sum\n" } });
  try {
    const run = pipeChat(ws, ["--backend", "echo"], readFileSync(SESSION, "utf8"));
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(run.records.map((record) => Object.keys(record)[0]), ["agents", "delegate", "background", "tasks"]);
    const [agents, delegate, background, tasks] = run.records;
    assert.deepEqual((at(agents, "agents.roster") as { id: string }[]).map((agent) => agent.id), ["researcher", "coder", "tutor", "writer", "design-reviewer", "data-helper"]);
    assert.equal(at(delegate, "delegate.ok"), true);
    assert.equal(at(delegate, "delegate.target.scope"), "read-only");
    assert.equal(at(delegate, "delegate.result"), "Echo: list the files in this project");
    assert.equal(at(delegate, "delegate.mainModelTurn"), false, "the main agent's turn is not used");
    assert.equal(at(background, "background.id"), "bg-1");
    assert.equal(at(background, "background.artifactOnly"), true);
    const lane = (at(tasks, "tasks") as { id: string; agent: string; status: string }[])[0]!;
    assert.deepEqual([lane.id, lane.agent], ["bg-1", "researcher"]);
    assert.ok(["running", "done"].includes(lane.status), lane.status);
  } finally {
    ws.cleanup();
  }
});

test("failures: an unknown sub-agent is refused, and a coder lane outside git runs read-only", () => {
  const ws = makeWorkspace({ files: { "README.md": "# sum\n" } });
  try {
    const run = pipeChat(ws, ["--backend", "echo"], "/delegate reviewer check the README\n/background coder add a file\n");
    assert.equal(run.status, 0, run.stderr);
    const [refused, notice, lane] = run.records;
    assert.equal(at(refused, "delegate.ok"), false);
    assert.equal(at(refused, "delegate.status"), "unknown-agent");
    assert.deepEqual(at(refused, "delegate.available"), ["researcher", "coder", "tutor", "writer", "design-reviewer", "data-helper"]);
    assert.equal(at(notice, "notice.worktreeUnavailableReason"), "not_git_workspace");
    assert.equal(at(notice, "notice.enableWrites"), "git init");
    assert.equal(at(lane, "background.agent"), "coder");
    assert.equal(at(lane, "background.scope"), "read-only", "no worktree, so the coder lane cannot write");
  } finally {
    ws.cleanup();
  }
});

test("the summary the page shows, after the lane settles", async () => {
  const receipts = await main();
  assert.deepEqual(receipts.map(({ line, record }) => describe(line, record)), [
    "/agents: researcher (read-only), coder (all), tutor (read-only), writer (all), design-reviewer (read-only), data-helper (read-only)",
    '/delegate researcher: success, scope read-only, result "Echo: list the files in this project"',
    "/background researcher: started bg-1, scope read-only, artifact only true",
    "/tasks: bg-1 researcher done"
  ]);
});

test("/background with no agent named starts a researcher; /society form plans and launches nothing", () => {
  const ws = makeWorkspace({ files: { "README.md": "# sum\n" } });
  try {
    const run = pipeChat(ws, ["--backend", "echo"], "/background summarize the readme\n/society form --goal ship the release notes\n");
    assert.equal(run.status, 0, run.stderr);
    const [lane, form] = run.records;
    assert.equal(at(lane, "background.agent"), "researcher");
    assert.equal(at(form, "societyForm.executed"), false);
    assert.equal(at(form, "societyForm.readOnly"), true);
  } finally {
    ws.cleanup();
  }
});
