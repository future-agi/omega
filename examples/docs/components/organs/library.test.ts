// The library organs: each example's printed effect, and the property that makes it safe to use —
// a held turn never runs, a one-sided lesson is never retrieved, and nothing is applied on its own.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main as bodyCycle } from "./body-cycle.ts";
import { main as discovery } from "./discovery.ts";
import { main as output } from "./library-output.ts";
import { BODY_CYCLE, GIFT_CARD_ANSWER, TEAM_LEARNING } from "./replies.ts";
import { main as teamLearning } from "./team-learning.ts";
import { admission, main as upkeep } from "./upkeep.ts";

delete process.env.OMEGA_LIVE_MODEL;

const printed = (log: { mock: { calls: { arguments: unknown[] }[] } }) =>
  log.mock.calls.map((call) => call.arguments[0]);

export const BODY_LINES = [
  "balanced: admitted, ran the agent: true",
  "  pressure 0.275, maintenance debt 0.398536",
  "  goal: index rebuild time, think: slow",
  "  persist: persist-cautiously, biases: none",
  "one-sided: held, ran the agent: false",
  "  pressure 0.275, maintenance debt 0.398536",
  "  goal: index rebuild time, think: slow",
  "  persist: persist-cautiously, biases: CONFIRMATION, SUNK_COST"
];

test("body cycle: the one-sided turn is held and never reaches the model", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await output("body");
  assert.deepEqual(printed(log), BODY_LINES);
  assert.equal(requests.length, 1);
  assert.match(String((result as { oneSided: { reason?: string } }).oneSided.reason), /HELD/);
});

test("body cycle: the same state gives the same record", async (t) => {
  t.mock.method(console, "log", () => {});
  const first = await withReplay({ exchanges: BODY_CYCLE }, () => bodyCycle());
  const second = await withReplay({ exchanges: BODY_CYCLE }, () => bodyCycle());
  assert.equal(first.result.oneSided.receipt!.fingerprint, second.result.oneSided.receipt!.fingerprint);
});

export const TEAM_LINES = [
  'ledger: endorsed mistake; "Every refund dispute is fraud." held as proposal (CONFIRMATION)',
  "billing read: - Gift cards bought abroad cannot be refunded to a card. issue store credit instead",
  `answer: ${GIFT_CARD_ANSWER}`,
  "insight: endorsed, citation depth 1",
  "skill proposal from billing-3: Action sequence on \"Refund a cross-border gift card\": " +
    "check_purchase_country → issue_store_credit",
  "curriculum by billing-3: 0.42, 0.63, 0.85",
  "week 2 starts with 1 skill and 1 memory; rising: true"
];

test("team learning: the mistake reaches the next agent, the one-sided lesson does not", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result } = await output("team");
  assert.deepEqual(printed(log), TEAM_LINES);
  const team = result as Awaited<ReturnType<typeof teamLearning>>;
  // Held lessons stay out of retrieval unless a reader opts in.
  const withProposals = team.ledger.learnFromShared("refund dispute fraud", { includeProposals: true });
  assert.ok(withProposals.some((hit) => hit.lesson.claim === "Every refund dispute is fraud."));
  const endorsedOnly = team.ledger.learnFromShared("refund dispute fraud");
  assert.ok(!endorsedOnly.some((hit) => hit.lesson.claim === "Every refund dispute is fraud."));
  assert.deepEqual(team.ledger.citationGraph().maxCitationDepth, 1);
});

test("team learning runs on its default model id", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: TEAM_LEARNING }, () => teamLearning());
  assert.equal(result.reply.content, GIFT_CARD_ANSWER);
});

test("discovery: ideas are ranked, tested and proposed, never applied", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { experiment, discovery: found } = await discovery();
  assert.deepEqual(printed(log).slice(-2), [
    "experiment: winner scores 0.82, retain proposal applied: false",
    "discovery: discovered, next action query, +0.42 over current"
  ]);
  assert.equal(printed(log).length, 5);
  assert.ok("retainProposal" in experiment && experiment.retainProposal !== undefined);
  assert.equal(found.proposal?.applied, false);
});

test("upkeep: budgets, selection and admission are proposals or ledger decisions", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { admitted, refused } = await upkeep();
  assert.deepEqual(printed(log), [
    "attention: incident, blog-post in 1000 tokens; left out runbook",
    "crew: keep researcher-a, researcher-c; cull researcher-b (applied: false)",
    "offspring: researcher-a2 (applied: false)",
    "organ admission: passing checks promote, registered true; failing checks reject, registered false"
  ]);
  assert.equal(admitted.result.checkResults?.every((c) => c.passed), true);
  assert.equal(refused.result.admitted, false);
  // A check that times out counts as a failure too.
  const timedOut = await admission(async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: true }));
  assert.equal(timedOut.registered, false);
});
