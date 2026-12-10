// "Answer a hard question with a heavy swarm": the page's output, what each generated agent was
// offered and shown, that a failed review or revision returns the last good answer instead of
// throwing, the guardrail check, the error codes, the refused run options and the limits.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHeavySwarm, createOmega, createProviderFromModel, HeavySwarmError, type OmegaAppRunOptions } from "@omega/core";
import { withRoutedReplay } from "@omega/core/testing";
import { main as swarm } from "./run-a-heavy-swarm.ts";
import {
  FIRST_ANSWER,
  main as check,
  MODEL,
  OBJECTIONS,
  REVISED_ANSWER,
  ROLE_OUTPUTS,
  SUB_QUESTIONS,
  swarmData,
  swarmTurn
} from "./run-a-heavy-swarm-check.ts";

const QUESTION = "Should we move our nightly batch jobs to spot instances?";
const ROLES = ["research", "analysis", "alternatives", "verification"];
const app = () => createOmega({ providers: [createProviderFromModel(MODEL)] });
const guarded = {
  id: "reviewer",
  name: "Reviewer",
  instructions: "Write the final answer from the specialist outputs.",
  model: MODEL,
  tools: [],
  guardrails: [{ id: "no-secrets", description: "Never repeat credentials.", severity: "block" as const, builtin: "secrets" as const }]
};

test("check that it works: the page's output", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await check();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    ...ROLES.map((role) => `${role}: ${ROLE_OUTPUTS[role]}`),
    `round 1: ${FIRST_ANSWER}`,
    `round 2: ${REVISED_ANSWER}`,
    "stopReason: no_objections",
    "verified: true"
  ]);
});

test("steps 1-3: one plan, four roles, two syntheses and two reviews, none offered a tool", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withRoutedReplay(MODEL, swarmTurn, () => swarm());
  const stages = requests.map((request) => swarmData(request.view).stage);
  assert.equal(stages[0], "plan");
  assert.deepEqual(stages.slice(1, 5).sort(), ["role", "role", "role", "role"]);
  assert.deepEqual(stages.slice(5), ["synthesize", "verify", "synthesize", "verify"]);
  for (const { view } of requests) assert.deepEqual(view.tools, [], "a role with no tools listed is offered none");

  const plan = swarmData(requests[0]!.view);
  assert.equal(plan.question, QUESTION);
  assert.deepEqual((plan.roles as { name: string }[]).map((role) => role.name), ROLES, "the four default roles");
  for (const request of requests.slice(1, 5)) {
    const data = swarmData(request.view);
    assert.equal(data.task, SUB_QUESTIONS[data.role as string], "each role is given its own sub-question");
    assert.deepEqual(data.reference, { question: QUESTION });
  }
  const revision = swarmData(requests[7]!.view);
  assert.equal(revision.previousAnswer, FIRST_ANSWER);
  assert.equal(revision.objections, OBJECTIONS);

  const { result: swarmResult, verified } = result;
  assert.equal(verified, true);
  assert.deepEqual(swarmResult.roles.map((role) => [role.role, role.question]), ROLES.map((role) => [role, SUB_QUESTIONS[role]]));
  assert.deepEqual(swarmResult.rounds, [
    { round: 1, answer: FIRST_ANSWER },
    { round: 2, answer: REVISED_ANSWER, objections: OBJECTIONS }
  ]);
  assert.equal(swarmResult.answer, REVISED_ANSWER);
});

test("a verifier that fails returns the last good answer with verification_failed; it does not throw", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withRoutedReplay(
    MODEL,
    (view) => (swarmData(view).stage === "verify" ? { status: 400, message: "bad request" } : swarmTurn(view)),
    () => swarm()
  );
  assert.equal(result.result.stopReason, "verification_failed");
  assert.equal(result.result.answer, FIRST_ANSWER);
  assert.equal(result.verified, false);
});

test("a revision that fails returns the last good answer with synthesis_failed", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withRoutedReplay(
    MODEL,
    (view) => {
      const data = swarmData(view);
      return data.stage === "synthesize" && data.previousAnswer !== undefined ? { status: 400, message: "bad request" } : swarmTurn(view);
    },
    () => swarm()
  );
  assert.equal(result.result.stopReason, "synthesis_failed");
  assert.equal(result.result.answer, FIRST_ANSWER);
  assert.equal(result.result.rounds.length, 1);
});

test("with maxRounds 1 there is no review: stopReason is max_rounds", async () => {
  const { result, requests } = await withRoutedReplay(MODEL, swarmTurn, () =>
    createHeavySwarm({ app: app(), model: MODEL, maxRounds: 1 }).run(QUESTION)
  );
  assert.equal(result.stopReason, "max_rounds");
  assert.equal(result.answer, FIRST_ANSWER);
  assert.equal(requests.length, 6);
});

test("guardrails: an app whose agents declare guardrails fails closed unless a registered synthesizer or the opt-out is set", async () => {
  const guardedApp = () => createOmega({ providers: [createProviderFromModel(MODEL)], agents: [guarded] });
  assert.throws(() => createHeavySwarm({ app: guardedApp() }), (error: unknown) => error instanceof TypeError && /declare guardrails/.test(error.message));
  assert.doesNotThrow(() => createHeavySwarm({ app: guardedApp(), unguardedGeneratedAgents: true }));

  const { result, requests } = await withRoutedReplay(MODEL, swarmTurn, () =>
    createHeavySwarm({ app: guardedApp(), synthesizer: "reviewer" }).run(QUESTION)
  );
  assert.equal(result.answer, FIRST_ANSWER);
  assert.equal(requests.at(-1)!.view.system.startsWith(guarded.instructions), true, "the registered agent writes the answer");

  // Checked again at every run: an agent registered after construction counts too.
  const later = app();
  const unguarded = createHeavySwarm({ app: later, model: MODEL });
  later.registerAgent(guarded);
  await assert.rejects(unguarded.run(QUESTION), TypeError);
});

test("errors: a plan that is not JSON is INVALID_PLAN, and every role failing is ALL_ROLES_FAILED", async () => {
  await assert.rejects(
    withRoutedReplay(MODEL, (view) => (swarmData(view).stage === "plan" ? { text: "I would ask four things." } : swarmTurn(view)), () =>
      createHeavySwarm({ app: app(), model: MODEL }).run(QUESTION)
    ),
    (error: unknown) => error instanceof HeavySwarmError && error.code === "INVALID_PLAN" && error.roles.length === 0
  );
  await assert.rejects(
    withRoutedReplay(MODEL, (view) => (swarmData(view).stage === "role" ? { status: 400, message: "bad request" } : swarmTurn(view)), () =>
      createHeavySwarm({ app: app(), model: MODEL }).run(QUESTION)
    ),
    (error: unknown) => error instanceof HeavySwarmError && error.code === "ALL_ROLES_FAILED" && error.roles.length === 4 && error.roles.every((role) => "error" in role)
  );
  await assert.rejects(
    withRoutedReplay(MODEL, (view) => (swarmData(view).stage === "synthesize" ? { status: 400, message: "bad request" } : swarmTurn(view)), () =>
      createHeavySwarm({ app: app(), model: MODEL }).run(QUESTION)
    ),
    (error: unknown) => error instanceof HeavySwarmError && error.code === "SYNTHESIZER_FAILED" && error.roles.length === 4
  );
});

test("one failed role still lets the swarm answer; its entry carries the error", async () => {
  const { result } = await withRoutedReplay(
    MODEL,
    (view) => (swarmData(view).role === "alternatives" ? { status: 400, message: "bad request" } : swarmTurn(view)),
    () => createHeavySwarm({ app: app(), model: MODEL }).run(QUESTION)
  );
  assert.equal(result.answer, FIRST_ANSWER);
  assert.equal("error" in result.roles[2]!, true);
});

test("run options outside the forwarded set are refused before any model call", async () => {
  const { requests } = await withRoutedReplay(MODEL, swarmTurn, async () => {
    const heavy = createHeavySwarm({ app: app(), model: MODEL });
    await assert.rejects(heavy.run(QUESTION, { model: MODEL } as OmegaAppRunOptions), /do not support model/);
    await assert.rejects(heavy.run(QUESTION, { maxToolCalls: 3 } as OmegaAppRunOptions), /do not support maxToolCalls/);
  });
  assert.equal(requests.length, 0);
});

test("limits: rounds, roles, concurrency and the question length", () => {
  const options = { app: app(), model: MODEL };
  assert.throws(() => createHeavySwarm({ ...options, maxRounds: 4 }), RangeError);
  assert.throws(() => createHeavySwarm({ ...options, concurrency: 17 }), RangeError);
  assert.throws(() => createHeavySwarm({ ...options, roles: [] }), RangeError);
  assert.throws(() => createHeavySwarm({ ...options, roles: [{ name: "Research", instructions: "Find facts." }] }), TypeError);
  assert.throws(() => createHeavySwarm({ ...options, maxRounds: 2, roles: [{ name: "research", instructions: "Find facts." }] }), RangeError);
  assert.throws(() => createHeavySwarm({ ...options, roles: [{ name: "research", instructions: "Find facts.", tools: ["web_search"] }] }), TypeError);
  return assert.rejects(createHeavySwarm(options).run("x".repeat(32_769)), TypeError);
});
