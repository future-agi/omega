// "How it behaves under failure" on the background tasks page: each claim there, run keyless. Also
// `/agent`, which records a preference and hands no message to a sub-agent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ChatSession, at, makeWorkspace, omega, pipeChat } from "./chat-driver.ts";
import { startScriptedModel } from "./scripted-model.ts";
import { PROJECT_FILES, RULES } from "./team.ts";

test("an agent file is listed by /agents but does not join the roster", () => {
  const ws = makeWorkspace({
    files: { ".omega/agents/reviewer.md": "---\nname: reviewer\ndescription: Reviews diffs.\n---\nYou review diffs.\n" }
  });
  try {
    const run = pipeChat(ws, ["--backend", "echo"], "/agents\n/delegate reviewer check the diff\n");
    assert.equal(run.status, 0, run.stderr);
    const [agents, delegate] = run.records;
    const [row] = at(agents, "agents.fileInventory.rows") as { id: string; launchable: boolean }[];
    assert.deepEqual([row!.id, row!.launchable], ["reviewer", false]);
    assert.deepEqual((at(agents, "agents.roster") as { id: string }[]).map((agent) => agent.id), ["researcher", "coder", "tutor", "writer", "design-reviewer", "data-helper"]);
    assert.equal(at(delegate, "delegate.status"), "unknown-agent");
  } finally {
    ws.cleanup();
  }
});

test("a valid AgentSpec under .omega/agents joins the roster; a directory run reduced keeps it out", () => {
  const reviewer = JSON.stringify({ id: "reviewer", name: "Reviewer", instructions: "You review diffs.", model: "echo" });
  for (const [trust, roster, status] of [
    ["trusted", ["researcher", "coder", "tutor", "writer", "design-reviewer", "data-helper", "reviewer"], "success"],
    ["reduced", ["researcher", "coder", "tutor", "writer", "design-reviewer", "data-helper"], "unknown-agent"]
  ] as const) {
    const ws = makeWorkspace({ files: { ".omega/agents/reviewer.json": reviewer } });
    try {
      const run = pipeChat(ws, ["--backend", "echo", "--trust-directory", trust], "/agents\n/delegate reviewer check the diff\n");
      assert.equal(run.status, 0, run.stderr);
      const [agents, delegate] = run.records;
      assert.deepEqual((at(agents, "agents.roster") as { id: string }[]).map((agent) => agent.id), roster, trust);
      const [row] = at(agents, "agents.fileInventory.rows") as { id: string; launchable: boolean }[];
      assert.deepEqual([row!.id, row!.launchable], ["reviewer", trust === "trusted"]);
      assert.equal(at(delegate, "delegate.status"), status, trust);
    } finally {
      ws.cleanup();
    }
  }
});

test("a planner reply that is not a plan falls back to a minimal inspect-then-integrate tree", () => {
  const ws = makeWorkspace({ git: true, files: { "README.md": "# sum\n" } });
  try {
    // The echo backend repeats the planner's prompt back, which is not a JSON plan.
    const run = pipeChat(ws, ["--backend", "echo"], "/task-tree run add a CONTRIBUTING file --route elastic\n");
    assert.equal(run.status, 0, run.stderr);
    const dispatch = at(run.records[0], "taskTree.result.dispatch") as { waves: string[][]; rationale: string };
    assert.deepEqual(dispatch.waves, [["inspect"], ["integrate"]]);
    assert.match(dispatch.rationale, /no valid JSON object/);
    assert.equal(at(run.records[0], "taskTree.result.verified"), false);
  } finally {
    ws.cleanup();
  }
});

test("a piped session declines a task tree that a turn starts, because no one can approve it", async () => {
  const ws = makeWorkspace({ git: true, files: PROJECT_FILES });
  const model = await startScriptedModel(RULES);
  const chat = ChatSession.start(ws, ["--backend", "gateway"], model.env);
  try {
    const turn = await chat.turn("Use the task tree to add a CONTRIBUTING.md that tells contributors how to run the tests");
    const results = turn["toolResults"] as { name: string; ok: boolean; error?: string }[];
    const tree = results.find((result) => result.name === "run_task_tree");
    assert.equal(tree?.ok, false);
    assert.match(tree?.error ?? "", /no interactive channel was available to approve this task-tree step \(Plan and run this as a task tree:/);
    assert.ok(!model.exchanges.some((exchange) => exchange.rule === "planner"), "nothing was planned");
  } finally {
    await chat.close();
    await model.close();
    ws.cleanup();
  }
});

test("a fan-out concurrency outside 1 to 32 is not clamped: the chat refuses to start", () => {
  const ws = makeWorkspace();
  try {
    const run = omega(ws, ["chat", "--backend", "echo", "--json"], { OMEGA_SOCIETY_FAN_OUT_CONCURRENCY: "64" });
    assert.equal(run.status, 1);
    assert.match(`${run.stdout}${run.stderr}`, /OMEGA_SOCIETY_FAN_OUT_CONCURRENCY must be an integer between 1 and 32, got 64\./);
  } finally {
    ws.cleanup();
  }
});

test("/agent researcher only adds a line to each message: the main agent still answers", () => {
  const ws = makeWorkspace();
  try {
    const run = pipeChat(ws, ["--backend", "echo"], "/agent researcher\nlist the files\n/agent main\nlist the files\n");
    assert.equal(run.status, 0, run.stderr);
    const [agent, turn, main, plain] = run.records;
    assert.equal(at(agent, "agent.activeAgent"), "researcher");
    // The echo backend repeats the message the main agent's model received.
    assert.equal(at(turn, "input"), "list the files");
    assert.match(String(at(turn, "content")), /Preferred agent lane: researcher\. Stay within that lane's scope/);
    assert.ok(!run.records.some((record) => "delegate" in record), "no sub-agent ran");
    assert.equal(at(main, "agent.activeAgent"), "main");
    assert.equal(at(plain, "content"), "Echo: list the files");
  } finally {
    ws.cleanup();
  }
});
