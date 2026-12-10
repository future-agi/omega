// EvolveSocietyOptions: the gate decides the returned lessons' status (the society's own knowledge
// ledger keeps them as proposals), a "gap:" capability becomes a proposed tool, the threshold flags
// the weakest member, and societyFitness weighs outcomes by sample size and flags a regression.
import assert from "node:assert/strict";
import { test } from "node:test";
import { evolveSociety, seedSociety } from "@omega/core";
import { main } from "./evolve-options.ts";

test("gate, gap, threshold and fitness", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { proposal, report } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "lessons: tag chargebacks before routing [endorsed]; refunds need the original currency [proposal]",
    "tool need: currency_convert for currency_convert, proposed",
    "flagged: bo; proposal applied: false",
    "fitness 0.6 (weighted by samples), regressing: true"
  ]);
  assert.equal(proposal.roleOptimization.applied, false);
  assert.deepEqual(report.memberFitness, [{ memberId: "ana", fitness: 1 }, { memberId: "bo", fitness: 0 }]);
});

test("without a gate lessons stay proposals, and an empty roster or workflow throws", () => {
  const society = seedSociety("g", [{ id: "a", name: "A", role: "r", capabilities: "c", taskTypes: ["t"] }],
    [{ step: 1, memberId: "a", task: "t" }]);
  const proposal = evolveSociety(society, [{
    memberId: "a", taskType: "t", succeeded: true, lessonLearned: { claim: "x", sourceExperience: "e" }
  }]);
  assert.equal(proposal.sharedLessons[0]?.status, "proposal");
  assert.equal(society.ledger.list().length, 1, "the society's own ledger keeps the lesson");
  assert.throws(() => seedSociety("g", [], [{ step: 1, memberId: "a", task: "t" }]), /empty roster/);
  assert.throws(() => seedSociety("g", society.members, [{ step: 1, memberId: "zz", task: "t" }]), /unknown memberId/);
});
