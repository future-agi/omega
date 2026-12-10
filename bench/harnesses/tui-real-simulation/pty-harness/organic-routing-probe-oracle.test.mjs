import assert from "node:assert/strict";
import test from "node:test";
import { evaluateLiveOrganicRouting } from "./organic-routing-probe-oracle.mjs";

const expectedTools = ["file_read", "inspect_background_tasks", "run_task_tree"];

function passingInput() {
  return {
    turn: {
      finalAnswer: [
        "Provider switching: packages/cli/src/chat/provider-ref.ts:10.",
        "Session restoration: packages/cli/src/chat/session-runtime.ts:64.",
        "Queue recovery: packages/cli/src/chat/tui/live-controller.ts:3060.",
        "Ranked remedies:",
        "1. Reconcile the receipt boundary first.",
        "2. Add boundary regression coverage second.",
        "ORGANIC_ROUTING_COMPLETE",
      ].join("\n"),
      tools: { completedCards: [{ headline: "✓ Inspect Background Tasks · 1 task", ok: true }] },
    },
    workflowReceipt: {
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        signals: [
          "multiple independently verifiable focal areas",
          "evidence-backed investigation and synthesis",
        ],
      },
      routeControl: true,
      execution: { taskTree: { expected: true, toolCalled: true, toolName: "run_task_tree" } },
    },
    taskTreeReceipts: [{
      tool: "dispatch_task_tree",
      receipt: { nodes: [
        { id: "a", lane: "researcher" },
        { id: "b", lane: "researcher" },
        { id: "c", lane: "direct" },
      ] },
    }],
    provider: {
      scripted: false,
      backend: "codex",
      model: "gpt-5.5",
      auth: { verified: true, vendor: "openai", mode: "oauth", valuesPrinted: false },
    },
    lifecycle: {
      promptNotRoutePrescriptive: true,
      noRouteOverride: true,
      promptSubmitted: true,
      settled: true,
      workspaceStatusUnchanged: true,
      runTaskTreeVisible: true,
      runTaskTreeVisibleEvidence: "✓ Plan tasks · 3 nodes · done",
      launchArgs: [],
    },
    isolation: { kind: "omega-tui-sim-hard-isolation/v1", network: "none", solo: true, toolNames: expectedTools },
    expectedTools,
  };
}

test("accepts classifier-origin task-tree routing with durable and visible evidence", () => {
  assert.equal(evaluateLiveOrganicRouting(passingInput()).pass, true);
});

test("rejects an operator-forced route", () => {
  const input = passingInput();
  input.workflowReceipt.source = "operator";
  assert.equal(evaluateLiveOrganicRouting(input).pass, false);
});

test("rejects prose that claims routing without a task-tree receipt", () => {
  const input = passingInput();
  input.taskTreeReceipts = [];
  input.workflowReceipt.execution.taskTree.toolCalled = false;
  const result = evaluateLiveOrganicRouting(input);
  assert.equal(result.pass, false);
  assert.equal(result.checks.find((entry) => entry.id === "durable_task_tree_receipt")?.pass, false);
});

test("rejects a coder lane for a read-only request", () => {
  const input = passingInput();
  input.taskTreeReceipts[0].receipt.nodes[1].lane = "coder";
  const result = evaluateLiveOrganicRouting(input);
  assert.equal(result.pass, false);
  assert.equal(result.checks.find((entry) => entry.id === "read_only_plan_respected")?.pass, false);
});

test("rejects a durable task tree that never appeared in the TUI", () => {
  const input = passingInput();
  input.lifecycle.runTaskTreeVisible = false;
  input.lifecycle.runTaskTreeVisibleEvidence = null;
  const result = evaluateLiveOrganicRouting(input);
  assert.equal(result.pass, false);
  assert.equal(result.checks.find((entry) => entry.id === "run_task_tree_visible_in_tui")?.pass, false);
});

test("accepts two remedies flattened onto one rendered line", () => {
  const input = passingInput();
  input.turn.finalAnswer = input.turn.finalAnswer.replace(
    "Ranked remedies:\n1. Reconcile the receipt boundary first.\n2. Add boundary regression coverage second.",
    "Ranked remedies: 1. Reconcile the receipt boundary first. 2. Add boundary regression coverage second.",
  );
  assert.equal(evaluateLiveOrganicRouting(input).pass, true);
});

test("rejects a claimed ranking with only one remedy", () => {
  const input = passingInput();
  input.turn.finalAnswer = input.turn.finalAnswer.replace("2. Add boundary regression coverage second.\n", "");
  const result = evaluateLiveOrganicRouting(input);
  assert.equal(result.pass, false);
  assert.equal(result.checks.find((entry) => entry.id === "answer_ranks_remedies")?.pass, false);
});
