// chat/index "How agents work together inside it": the scripted session delegates to the read-only
// researcher, plans and dispatches a task tree, lists the lane it started, and shows that a
// model-initiated task tree needs an approval nobody can give in a piped session.
import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanEnv, sandbox } from "./chat-cli.ts";
import { backendArgs, chat } from "./drive-chat.ts";
import { digest } from "./team-session.ts";
import { main as output } from "./team-session-output.ts";

test("the digest lists lanes without promising a merge before they finish", () => {
  const tasks = [undefined, "/merge-task bg-2"].map((merge, index) => ({
    id: `bg-${index + 1}`,
    origin: { source: "dispatch_task_tree", node: { id: "inspect" } },
    commands: merge === undefined ? {} : { merge }
  }));
  assert.deepEqual(digest([{ tasks: true, team: { tasks } }]), [
    "tasks     bg-1  from=dispatch_task_tree  node=inspect",
    "tasks     bg-2  from=dispatch_task_tree  node=inspect"
  ]);
});

test("the page's output, and the plan, lanes and receipts behind it", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const records = await output();
  assert.deepEqual(
    log.mock.calls.map((call) => call.arguments[0]),
    [
      "delegate  researcher (read-only)  mainModelTurn=false  result: Echo: list the files here",
      "taskTree  phase=dispatch  verified=false  waves=[inspect] -> [integrate]",
      "  inspect  role=researcher  lane=researcher  started as bg-1 (read-only)",
      "  integrate  role=integrator  lane=society  waiting on dependencies",
      "tasks     bg-1  from=dispatch_task_tree  node=inspect",
      "turn 1    route=organism (explicit full-organism workflow request)",
      "  run_task_tree  no_interactive_channel: no interactive channel was available to approve this task-tree step"
    ]
  );
  assert.deepEqual(digest(records), log.mock.calls.map((call) => call.arguments[0]));
  const tree = records.find((r) => r.taskTree)!.taskTree;
  assert.equal(tree.protocol, "omega-chat-task-tree-operator-run/v0");
  assert.equal(tree.result.protocol, "omega-chat-task-tree-run/v0");
  const nodes = tree.result.dispatch.nodes;
  assert.deepEqual(nodes.map((n: { id: string }) => n.id), ["inspect", "integrate"]);
  assert.deepEqual(nodes[1].dependsOn, ["inspect"]);
  for (const node of nodes) {
    assert.ok(node.successCriteria.length > 0 && node.expectedEvidence.length > 0, node.id);
  }
  assert.equal(tree.result.dispatch.deferred[0].reason, "waiting_on_dependencies");
  assert.equal(tree.result.continuationHint.scheduleTask.approvalRequired, true);
  const tasks = records.find((r) => r.tasks)!;
  for (const task of tasks.team.tasks) {
    assert.equal(Boolean(task.commands.merge), task.status === "done" && task.artifactId !== undefined);
  }
  assert.equal(tasks.team.mergePolicy.autoMerge, false);
  assert.ok(tasks.team.mergePolicy.safetyChecklist.some((item: string) => item.includes("prompt-injection")));
  const turn = records.find((r) => r.turn === 1)!;
  assert.equal(turn.workflow.execution.taskTree.declined, true);
  assert.equal(turn.workflow.classifier.suggestedTool, "run_task_tree");
});

test("chat() returns one record per line, and a plain question stays with one agent", async () => {
  const box = sandbox();
  try {
    const records = await chat(box.project, ["what is a task tree?"], { env: cleanEnv(box.home) });
    const turn = records.find((r) => r.turn === 1)!;
    assert.equal(turn.content, "Echo: what is a task tree?");
    assert.equal(turn.workflow.classifier.route, "direct");
    assert.deepEqual(turn.toolCalls, []);
  } finally {
    box.dispose();
  }
});

test("backendArgs reads OMEGA_LIVE_MODEL as <vendor>:<model>", () => {
  assert.deepEqual(backendArgs(undefined), ["--backend", "echo"]);
  assert.deepEqual(backendArgs("anthropic:claude-sonnet-4-6"), ["--backend", "anthropic", "--model", "claude-sonnet-4-6"]);
  assert.deepEqual(backendArgs("openrouter:qwen/qwen3-coder"), ["--backend", "openrouter", "--model", "qwen/qwen3-coder"]);
  assert.deepEqual(backendArgs("ollama"), ["--backend", "ollama"]);
});
