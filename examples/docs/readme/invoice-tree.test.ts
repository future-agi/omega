// README example: one agent tries a batch of invoices; the check the developer wrote rejects it,
// because its line items do not add up to the printed totals; the retry carries the check's evidence
// and fails again, so the tree splits the batch into one extractor per invoice, run at once; the one
// invoice that is still short is rejected with evidence that names it, and its retry is accepted; the
// batch is accepted only when every invoice and their sum pass; one token budget covers every call.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../_shared/models.ts";
import { lastUserText, type ModelRequestView, type RecordedRequest, withRoutedReplay } from "@omega/core/testing";
import { idsIn, invoiceTotal, sumOfLines, usd } from "./invoice-tree-data.ts";
import { main as output, summary } from "./invoice-tree-output.ts";
import { EXTRACTOR_INSTRUCTIONS, carefulExtractor, carelessExtractor, stubbornExtractor } from "./invoice-tree-replies.ts";
import { GOAL, MAX_RUN_TOKENS, main } from "./invoice-tree.ts";

const EXPECTED_OUTPUT = [
  "one agent, whole batch   rejected: lines add up to $4,360.00, expected $4,410.00",
  "                         retried with that evidence: rejected again",
  "split into 3 invoices    one agent each, 3 running at once",
  "  INV-1                  accepted",
  "  INV-2                  rejected: lines add up to $1,180.00, expected $1,230.00",
  "                         retried with that evidence: accepted",
  "  INV-3                  accepted",
  "whole batch              accepted: lines add up to $4,410.00, expected $4,410.00",
  "one budget               12 model calls, 720 of 20,000 tokens, across every agent"
];

const ALL_ITEMS = [
  "- Server rental, March: $900.00",
  "- Backup storage: $280.00",
  "- Support plan: $90.00",
  "- Desk chairs x4: $1,000.00",
  "- Monitor arms x4: $180.00",
  "- Delivery: $50.00",
  "- Licenses x10: $1,500.00",
  "- Onboarding: $410.00"
].join("\n");

const run = (responder = carelessExtractor) => withRoutedReplay(MODELS.openai, responder, () => main());
const asks = (requests: readonly RecordedRequest[]) => requests.map((request) => lastUserText(request.view));

test("the check: line items must add up to the totals printed on the invoices the goal names", () => {
  assert.equal(usd(invoiceTotal("Line items of INV-2")), "$1,230.00");
  assert.equal(usd(invoiceTotal(GOAL)), "$4,410.00");
  assert.equal(sumOfLines(ALL_ITEMS), invoiceTotal(GOAL));
  // A list that stops at the subtotal is short by the delivery charge.
  assert.equal(usd(sumOfLines("- Desk chairs x4: $1,000.00\n- Monitor arms x4: $180.00")), "$1,180.00");
  // Listing the subtotal or the total as an item double-counts, so the check fails that too.
  assert.notEqual(sumOfLines(`${ALL_ITEMS}\n- Subtotal: $1,180.00`), invoiceTotal(GOAL));
  // Only `- item: $amount` lines count: a total mentioned in prose is not a line item.
  assert.equal(sumOfLines("The invoice total is $1,230.00."), 0);
});

test("the whole run: rejected twice as a batch, split into three at once, one retry from evidence", async () => {
  const { result, requests } = await run();
  const { tree, spent } = result;

  assert.equal(tree.verified, true);
  assert.equal(tree.root.goal, GOAL);
  assert.equal(tree.root.status, "verified");
  assert.equal(tree.root.evidence, "lines add up to $4,410.00, expected $4,410.00");
  assert.equal(tree.root.output, ALL_ITEMS);

  // One agent tried the batch twice; the second try carried the first rejection's evidence.
  assert.equal(tree.root.attempts, 2);
  const retry = `${GOAL}\nRejected: lines add up to $4,360.00, expected $4,410.00`;
  assert.deepEqual(asks(requests).slice(0, 4), [GOAL, GOAL, retry, retry]);

  // Then the batch was split into one node per invoice; no invoice was split further (maxDepth 1).
  assert.deepEqual(tree.nodes.map((node) => [node.goal, node.status, node.attempts]), [
    [GOAL, "verified", 2],
    ["Line items of INV-1", "verified", 1],
    ["Line items of INV-2", "verified", 2],
    ["Line items of INV-3", "verified", 1]
  ]);
  assert.ok(tree.nodes.slice(1).every((node) => node.parentId === tree.root.id && node.childIds.length === 0));

  // The three extractors ran at once: each asked for its invoice before any of them had an answer.
  const parts = ["Line items of INV-1", "Line items of INV-2", "Line items of INV-3"];
  assert.deepEqual([...asks(requests).slice(4, 7)].sort(), parts);
  assert.ok(requests.slice(4, 7).every((request) => request.view.toolResults.length === 0));

  // INV-2's retry was told which invoice was short and by how much, and then listed the delivery.
  const inv2Retry = "Line items of INV-2\nRejected: lines add up to $1,180.00, expected $1,230.00";
  assert.deepEqual(asks(requests).filter((ask) => ask.includes("Rejected") && !ask.startsWith(GOAL)), [inv2Retry, inv2Retry]);
  assert.equal(tree.nodes[2]!.output, "- Desk chairs x4: $1,000.00\n- Monitor arms x4: $180.00\n- Delivery: $50.00");

  // Every call was the extractor, offered the tool, and every answer came after it read the invoices.
  assert.equal(requests.length, 12);
  assert.ok(requests.every((request) => request.view.system === EXTRACTOR_INSTRUCTIONS));
  assert.ok(requests.every((request) => request.view.tools.join() === "read_invoice"));
  const answered = requests.filter((request) => request.view.toolResults.length > 0);
  assert.equal(answered.length, 6);
  for (const request of answered) {
    const read = request.view.toolResults.map((result) => idsIn(result.output)[0]);
    assert.deepEqual(read, idsIn(lastUserText(request.view).split("\n")[0]!));
  }

  // One ledger: the 12 calls' reported usage (50 in + 10 out each) is what it recorded.
  assert.equal(spent.inputTokens, 12 * 50);
  assert.equal(spent.outputTokens, 12 * 10);
  assert.ok(spent.totalTokens < MAX_RUN_TOKENS);
});

test("the README's output block is what the output script prints", async () => {
  assert.deepEqual(await output(), EXPECTED_OUTPUT);
  assert.ok(EXPECTED_OUTPUT.length <= 12);
});

test("simple stays simple: a batch the agent gets right is accepted at once, by one agent", async () => {
  const { result, requests } = await run(carefulExtractor);
  assert.equal(result.tree.verified, true);
  assert.equal(result.tree.nodes.length, 1);
  assert.equal(requests.length, 2);
  assert.deepEqual(summary(result, requests), [
    "one agent, whole batch   accepted: lines add up to $4,410.00, expected $4,410.00",
    "one budget               2 model calls, 120 of 20,000 tokens, across every agent"
  ]);
});

test("nothing is accepted on the agent's word: an invoice that never adds up fails the whole batch", async () => {
  const { result, requests } = await run(stubbornExtractor);
  assert.equal(result.tree.verified, false);
  assert.equal(result.tree.reason, "root unverified");
  assert.equal(result.tree.root.status, "abandoned");
  assert.deepEqual(result.tree.nodes.map((node) => node.status), ["abandoned", "verified", "abandoned", "verified"]);
  assert.deepEqual(summary(result, requests).slice(4, 8), [
    "  INV-2                  rejected: lines add up to $1,180.00, expected $1,230.00",
    "                         retried with that evidence: rejected again",
    "  INV-3                  accepted",
    "whole batch              not accepted: an invoice could not be verified"
  ]);
});

test("one budget covers every agent: the call that would pass 20,000 tokens is refused before it is sent", async () => {
  let sent = 0;
  const expensive = (view: ModelRequestView) => {
    sent += 1;
    return { ...carelessExtractor(view), usage: { input: 4_000, output: 1_000 } };
  };
  await assert.rejects(run(expensive), (error: Error) => {
    assert.equal(error.name, "OmegaSpendBudgetExceededError");
    assert.match(error.message, /^Token limit reached \([\d,]+ of 20,000 used.*\)\. The next call to openai:gpt-6-luna could use more than the [\d,]+ tokens that are left/);
    return true;
  });
  // Four calls of 5,000 tokens reach the cap; whichever agent asked next, nothing more was sent.
  assert.equal(sent, 4);
});
