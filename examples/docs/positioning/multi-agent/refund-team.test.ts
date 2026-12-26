// The refund-team example: one investigator agent works the ticket alone, then as every node of a
// verified task tree; a check that reads the ledger decides each node; the rejected node is retried
// with the check's evidence; a refunds agent reads the finding from memory and pays it through an
// approval-gated tool; every model call spends from one ledger. Keyless: routed wire replay.
import assert from "node:assert/strict";
import { test } from "node:test";
import { OmegaSpendBudgetExceededError } from "@omega/core";
import { MODELS } from "../../_shared/models.ts";
import { lastUserText, type RecordedRequest, withRoutedReplay } from "@omega/core/testing";
import { main as output } from "./refund-team-output.ts";
import { ANSWER, HELD, MODEL, REJECTED, responder } from "./refund-team-replies.ts";
import { CHARGES_GOAL, ORDER_GOAL, TICKET, main } from "./refund-team.ts";

export const EXPECTED = [
  "ticket alone:  insufficient: the answer names no charges, so the ledger cannot check it",
  "split:         2 parts, run 2 at a time by the same investigator",
  "part charges:  fail: the ledger has 2 captured charges for A-1001; the answer lists 1",
  "part charges:  verified on attempt 2",
  "part order:    verified on attempt 1",
  "ticket:        verified by composition: refund 42 USD on ch_2",
  "memory:        the refunds agent recalled 1 verified finding",
  'approval:      issue_refund paid {"refunded":true,"charge":"ch_2","usd":42}',
  `answer:        ${ANSWER}`,
  "budget:        11 model calls on one ledger, 660 tokens, $0.004950 of $0.5"
];

const task = (request: RecordedRequest) => lastUserText(request.view);
const isInvestigator = (request: RecordedRequest) =>
  request.view.system.startsWith("Answer from the billing tools only");

test("the team verifies the ticket, pays the verified refund, and prints what it did", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withRoutedReplay(MODEL, responder(), () => main());

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.equal(result.tree.verified, true);
  assert.deepEqual(result.finding, { charges: ["ch_1", "ch_2"], refund_usd: 42, refund_charge: "ch_2" });
  assert.deepEqual(result.refunds, [{ charge: "ch_2", usd: 42 }]);
  assert.equal(requests.length, 11);
  assert.equal(result.calls, 11, "every model call of the team settled on the one ledger");
  assert.equal(result.spent.totalTokens, 660);
});

test("alone, the investigator's answer cannot be checked, so the tree splits the ticket", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withRoutedReplay(MODEL, responder(), () => main());

  const [ticket, charges, order] = result.tree.nodes;
  assert.equal(task(requests[0]!), TICKET, "the same agent first works the whole ticket");
  assert.deepEqual(result.rejected[0], {
    node: ticket!.id,
    why: "insufficient: the answer names no charges, so the ledger cannot check it"
  });
  assert.deepEqual([charges!.goal, order!.goal], [CHARGES_GOAL, ORDER_GOAL]);
  assert.deepEqual([charges!.parentId, order!.parentId], [ticket!.id, ticket!.id]);
  assert.equal(ticket!.status, "verified");
  assert.equal(ticket!.attempts, 1, "an unverifiable answer is split at once, not retried");
  assert.ok(requests.filter(isInvestigator).length === 9, "every node ran on the one investigator");
});

test("the rejected part is retried with the check's evidence, which names no answer", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withRoutedReplay(MODEL, responder(), () => main());

  const retry = requests.find((request) => task(request).includes(REJECTED));
  assert.ok(retry, "a retry request exists");
  assert.ok(task(retry).startsWith(CHARGES_GOAL));
  assert.ok(task(retry).includes("the ledger has 2 captured charges for A-1001; the answer lists 1"));
  assert.ok(!task(retry).includes("ch_2"), "the evidence says what is wrong, not the answer");
  const pages = requests
    .filter((request) => task(request) === task(retry))
    .flatMap((request) => request.view.toolResults.map((result) => JSON.parse(result.output).next_page));
  assert.deepEqual(pages, [2, 2, null], "on the retry the agent read page 2 of the charges");
});

test("the two parts run at the same time", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withRoutedReplay(MODEL, responder(), () => main());

  const firstOrderCall = requests.findIndex((request) => task(request).startsWith(ORDER_GOAL));
  const chargesAnswer = requests.findIndex(
    (request) => task(request).startsWith(CHARGES_GOAL) && request.view.toolResults.length === 1
  );
  assert.ok(firstOrderCall < chargesAnswer, "the order part starts before the charges part ends");
});

test("the refunds agent is shown the verified finding from Ada's memory", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withRoutedReplay(MODEL, responder(), () => main());

  const refunds = requests.filter((request) => !isInvestigator(request));
  assert.equal(refunds.length, 2);
  assert.match(refunds[0]!.view.system, /Verified for ticket T-42: order A-1001 has charges ch_1, ch_2/);
  assert.equal(result.reply.memoriesRecalled?.length, 1);
  assert.deepEqual(refunds[0]!.view.tools, ["issue_refund"]);
  const stored = await result.memory.search({ text: "refund", scopes: ["user"], ownerId: "bo" });
  assert.equal(stored.length, 0, "another user's query does not see Ada's finding");
});

test("the approval policy refuses a refund that differs from the verified finding", async (t) => {
  t.mock.method(console, "log", () => {});
  const wrong = responder({ charge: "ch_1", usd: 84 });
  const { result } = await withRoutedReplay(MODEL, wrong, () => main());

  assert.deepEqual(result.refunds, [], "the refused call never ran");
  const [call] = result.reply.toolResults;
  assert.equal(call!.ok, false);
  assert.equal(call!.error, "Only the verified refund may be paid.");
  assert.equal(result.reply.content, HELD, "the model read why and did not claim a refund");
});

test("one budget: a ledger too small for the team refuses the call that would overrun it", async (t) => {
  t.mock.method(console, "log", () => {});
  await assert.rejects(
    withRoutedReplay(MODEL, responder(), () => main(MODEL, 0.001)),
    (error: unknown) => error instanceof OmegaSpendBudgetExceededError && /^Cost limit/.test(error.message)
  );
});

test("the same team on other providers: only the model string changes", async (t) => {
  t.mock.method(console, "log", () => {});
  for (const model of [MODELS.anthropic, MODELS.google, MODELS.mistral]) {
    const { result, requests } = await withRoutedReplay(model, responder(), () => main(model));
    assert.equal(result.tree.verified, true, model);
    assert.deepEqual(result.refunds, [{ charge: "ch_2", usd: 42 }], model);
    assert.equal(requests.length, 11, model);
  }
});

test("the output script prints the same lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});

// Gemini's native request estimate includes its serialized tools and provider framing.
test("the illustrative default budget admits the complete Gemini replay", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withRoutedReplay(MODELS.google, responder(), () => main(MODELS.google));
  assert.equal(result.tree.verified, true);
  assert.deepEqual(result.refunds, [{ charge: "ch_2", usd: 42 }]);
  assert.equal(requests.length, 11);
  assert.equal(result.calls, 11);
  assert.equal(result.spent.totalTokens, 660);
  assert.ok(result.spent.usd > 0 && result.spent.usd < 0.05);
});
