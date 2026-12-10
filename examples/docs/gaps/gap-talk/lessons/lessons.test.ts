// Lessons travel mid-run, keyless: a scripted model plays every member through routed wire replay;
// the society tree, the learning board, the ledger, the communication eval and its receipt are real.
import assert from "node:assert/strict";
import { test } from "node:test";
import { lastUserText, withRoutedReplay } from "@omega/core/testing";
import { main as output } from "./lessons-output.ts";
import { LESSON, MODEL, responder } from "./lessons-replies.ts";
import { main } from "./lessons.ts";

export const EXPECTED = [
  "payments subtask-1: posted lp1 at 1",
  "search   subtask-1: read 0 lesson(s)",
  "payments subtask-2: read 0 lesson(s)",
  "search   subtask-2: read 1 lesson(s): lp1 from payments",
  "lead     subtask-1: read 1 lesson(s): lp1 from payments",
  "lead     subtask-2: read 1 lesson(s): lp1 from payments",
  "tree: 3 nodes, succeeded=true",
  `ledger: payments/analyst: ${LESSON}`,
  "who knows about the tax API: payments",
  "communication eval: failed, score 0.67",
  "  failed workflow.agent.communication_topology: Agent communication topology scored 0.00 across " +
    "6 peer(s), 4 route(s), 18/0 duplicate edge(s), and 1/0 disconnected component(s).",
  "  failed workflow.agent.society_resolution: Agent society resolution ready for 3/3 receipt(s).",
  "proof receipt: omega-evidence-proof/v0, failed, 6 checks"
];

test("a lesson posted by one team reaches the other team's next step in the same run", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withRoutedReplay(MODEL, responder(), () => main(MODEL));
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.equal(requests.length, 6, "two subtasks for each of the two teams and the lead");

  const shown = (system: string) => requests.map((r) => r.view).filter((v) => v.system.startsWith(system));
  const [searchGather, searchBuild] = shown("You are the analyst on the search team")
    .concat(shown("You are the builder on the search team"));
  assert.doesNotMatch(lastUserText(searchGather!), /rejects lowercase/, "posted after search's first step began");
  assert.match(lastUserText(searchBuild!), /Learnings shared by the society so far:\n- the tax API rejects/);
  const [leadGather] = shown("You are the analyst on the lead team");
  assert.match(lastUserText(leadGather!), /SOCIETY LEDGER .*\n.*\[failure\] payments\/analyst: the tax API/);

  const posted = result.board.all()[0]!;
  const readBy = result.timeline.findIndex((line) => line.startsWith("search   subtask-2"));
  assert.ok(posted.clock === 1 && readBy > 0, "the read came after the post on the board's clock");
  assert.equal(result.receipt.status, "failed", "the receipt records the failed communication eval");
  assert.equal(result.scored.workflowEvalResult.caseResults.length, 1);
  // Each lane's member contributes and each completed node records its acceptance. Every team's reviewer
  // ran no subtask and abstains, so each node's session receipt is ready; it only warns that the run
  // recorded no consolidation plan, and the default check fails on any warning.
  const kinds = new Set(result.traceEvents.map((event) => event.kind));
  assert.equal(kinds.has("agent.society.deliberation"), true, "runSociety records each lane's contribution");
  assert.equal(result.traceEvents.filter((e) => e.kind === "agent.society.decision" && "decision" in e.data).length, 3,
    "and one acceptance decision per node");
  for (const node of [result.tree.rootResult, ...result.tree.rootResult.subResults.values()]) {
    const receipt = node.runResult.societyReceiptBundle.receipts[0];
    assert.equal(receipt?.status, "ready", "the reviewer ran no lane and abstained");
    assert.deepEqual(receipt?.issues.map((issue) => [issue.code, issue.severity]), [["missing_consolidation_plan", "warning"]]);
  }
});

test("the output script prints the same lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});
