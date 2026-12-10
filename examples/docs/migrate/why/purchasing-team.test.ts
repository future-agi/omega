// The migration guides' "After the port" example: the check rejects the buyer's wrong totals with
// evidence, a model splits the order, three buyers price the lines in parallel, finance approves
// only the verified total, memory brings the order back in a later session, and one ledger is
// charged for every model call, on each wire format a vendor:model id can pick.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { OmegaSpendBudgetExceededError } from "@omega/core";
import { MODELS } from "../../_shared/models.ts";
import { lastUserText, type RecordedRequest, withRoutedReplay } from "@omega/core/testing";
import { main as output } from "./purchasing-team-output.ts";
import {
  LATER_ANSWER,
  LINES,
  NO_RECORD,
  PLACED_ANSWER,
  REFUSED_ANSWER,
  purchasingTeam,
  type TeamScript
} from "./purchasing-team-replies.ts";
import { BUYER, ORDER, PURCHASER, SPLIT, certify, main } from "./purchasing-team.ts";

// A live model id in the environment must never reach a keyless test.
delete process.env.OMEGA_LIVE_MODEL;

export const EXPECTED_OUTPUT = [
  "Kit K-9: 3 x widget, 4 x gadget, 1 x gizmo: verified $106.50 (2 answers rejected, then split)",
  "  3 x widget: verified $37.50",
  "  4 x gadget: verified $29.00",
  "  1 x gizmo: verified $40.00",
  "place_order: approved by finance",
  `later: ${LATER_ANSWER}`,
  "one ledger: 13 model calls, $0.00585 of $0.25"
];

async function run(t: TestContext, model: string, script?: TeamScript) {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withRoutedReplay(model, purchasingTeam(script), () => main(model));
  return { result, requests, lines: log.mock.calls.map((call) => String(call.arguments[0])) };
}

const lineOf = (request: RecordedRequest) => LINES.find((line) => lastUserText(request.view) === line);

test("the check rejects wrong totals with evidence, a model splits the order, and buyers price lines in parallel", async (t) => {
  const { result, requests, lines } = await run(t, MODELS.openai);
  assert.deepEqual(lines, EXPECTED_OUTPUT);

  const { tree } = result;
  assert.equal(tree.verified, true);
  assert.equal(tree.root.output, 106.5);
  assert.equal(tree.root.attempts, 2);
  assert.deepEqual(tree.nodes.slice(1).map((node) => [node.goal, node.status, node.output]), [
    ["3 x widget", "verified", 37.5],
    ["4 x gadget", "verified", 29],
    ["1 x gizmo", "verified", 40]
  ]);

  // The retry carried the executed check's evidence, not a vague "try again".
  const retry = requests.find((r) => lastUserText(r.view).includes("PREVIOUS ATTEMPT WAS REJECTED"));
  assert.ok(lastUserText(retry!.view).endsWith("recomputed 106.50; got 96.5"));
  // A model planned the split, from the goal and your instruction.
  const plan = requests.filter((r) => lastUserText(r.view).startsWith(SPLIT));
  assert.equal(plan.length, 1);
  assert.ok(lastUserText(plan[0]!.view).includes(`GOAL:\n${ORDER}`));
  // Each line's buyer was offered only the price lookup, and the three ran at once: every line's
  // first request reached the vendor before any line's second.
  const lineRequests = requests.filter((r) => lineOf(r) !== undefined);
  assert.equal(lineRequests.length, 6);
  for (const r of lineRequests) {
    assert.ok(r.view.system.startsWith(BUYER));
    assert.deepEqual(r.view.tools, ["quote"]);
  }
  assert.deepEqual(lineRequests.slice(0, 3).map((r) => r.view.toolResults.length), [0, 0, 0]);
});

test("finance approves the verified total, the order is remembered, and a later session recalls it", async (t) => {
  const { result, requests } = await run(t, MODELS.openai);
  const order = result.placed.toolResults.find((r) => r.name === "place_order");
  assert.equal(order?.ok, true);
  assert.deepEqual(order?.content, { orderId: "PO-1", kit: "Kit K-9", totalUsd: 106.5 });
  assert.equal(result.placed.content, PLACED_ANSWER);
  assert.deepEqual(result.memory.map((record) => [record.scope, record.ownerId, record.content]), [
    ["user", "ops-team", "Kit K-9 was ordered as PO-1 for $106.50."]
  ]);
  // The later run is a new session: the order reached the model through recalled memory.
  const later = requests.at(-1)!;
  assert.ok(later.view.system.startsWith(PURCHASER));
  assert.match(later.view.system, /Kit K-9 was ordered as PO-1 for \$106\.50\./);
  assert.equal(result.later.content, LATER_ANSWER);
});

test("finance refuses a total the tree did not verify: the order never runs and nothing is remembered", async (t) => {
  const { result, lines } = await run(t, MODELS.openai, { orderTotal: 96.5 });
  const order = result.placed.toolResults.find((r) => r.name === "place_order");
  assert.equal(order?.ok, false);
  assert.match(JSON.stringify(order?.content), /Only a verified total can be ordered/);
  assert.equal(result.placed.content, REFUSED_ANSWER);
  assert.deepEqual(result.memory, []);
  assert.equal(result.later.content, NO_RECORD);
  assert.ok(lines.includes("place_order: refused by finance"));
});

test("one ledger covers the whole team: every model call is charged to it", async (t) => {
  const { result, requests } = await run(t, MODELS.openai);
  assert.equal(result.calls, requests.length, "the buyers, the planner and the purchaser");
  assert.equal(result.spend.totalTokens, requests.length * 60);
  assert.ok(result.spend.usd > 0);
});

test("the budget covers the whole team: when it runs out mid-tree, the run stops and no order is placed", async (t) => {
  t.mock.method(console, "log", () => {});
  const asked: string[] = [];
  const error = await withRoutedReplay(MODELS.openai, (view) => {
    asked.push(view.system.startsWith(PURCHASER) ? "purchaser" : "buyer or planner");
    return purchasingTeam()(view);
  }, () => main(MODELS.openai, 0.01)).catch((caught: unknown) => caught);
  assert.ok(error instanceof OmegaSpendBudgetExceededError, String(error));
  assert.ok(asked.length > 0 && asked.length < 13, `${asked.length} requests`);
  assert.ok(!asked.includes("purchaser"), "the purchaser never ran");
});

test("a line total written without a dollar sign still counts, as a live model may answer", async (t) => {
  const { result, requests } = await run(t, MODELS.openai, { bareLineTotals: true });
  const answers = requests.filter((r) => lineOf(r) !== undefined && r.view.toolResults.length > 0);
  assert.equal(answers.length, 3);
  assert.equal(result.tree.verified, true);
  assert.deepEqual(result.tree.nodes.slice(1).map((node) => node.output), [37.5, 29, 40]);
  assert.equal(result.tree.root.output, 106.5);
});

test("the check recomputes from the price list and never passes a goal it cannot price", async () => {
  const node = { id: "n1", goal: "4 x gadget", depth: 1, status: "solving" as const, attempts: 1, childIds: [] };
  assert.deepEqual(await certify({ ...node, output: 29 }), {
    verdict: "pass", evidence: "recomputed 29.00; got 29", certificateKind: "execute"
  });
  assert.equal((await certify({ ...node, output: 28 })).verdict, "fail");
  assert.equal((await certify({ ...node, goal: "some gadgets", output: 29 })).verdict, "insufficient");
});

for (const model of [MODELS.anthropic, MODELS.groq]) {
  test(`the same team runs unchanged on ${model}`, async (t) => {
    const { requests, lines } = await run(t, model);
    assert.deepEqual(lines, EXPECTED_OUTPUT);
    assert.ok(requests.every((r) => r.view.model === model.slice(model.indexOf(":") + 1)));
  });
}

test("the output script prints what the page shows", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), EXPECTED_OUTPUT);
});
