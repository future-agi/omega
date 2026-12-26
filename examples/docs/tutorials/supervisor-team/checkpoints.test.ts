// "Build a supervisor with specialist agents": one test per step. Each checks the step's Checkpoint
// lines and the effect the step adds, on what the model was shown as well as on what the team did.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createOmega,
  createProviderFromModel,
  createSpendBudgetLedger,
  createSpendBudgetedModelProvider,
  type RunOutput
} from "@omega/core";
import { MODELS } from "../../_shared/models.ts";
import { type RecordedRequest, withReplay, withRoutedReplay } from "@omega/core/testing";
import { leadAgent as routingLead, pricingAgent, QUOTES, shippingAgent } from "./01-route-to-a-specialist.ts";
import { approveDelegation, delegateTool, GOAL, leadAgent, main as delegate } from "./02-delegate-to-a-society.ts";
import { admittedTool } from "./03-admit-the-lanes.ts";
import { main as budget } from "./04-one-budget.ts";
import { DEADLINE_DAYS, ROOT_GOAL, verifyNode } from "./05-teams-of-teams.ts";
import { main as roundTrip, QUESTION, supervisorTeam } from "./06-supervisor-round-trip.ts";
import { main as checkpoint, STEPS } from "./checkpoint.ts";
import { providerFromCommandLine } from "./model.ts";
import {
  ACME_PRICE,
  ADMITTED_ANSWERS,
  BOLT_DAYS,
  delegationResponder,
  goalOf,
  roleGoalOf,
  TEAM_ROLES,
  LANE_ANSWERS,
  LEAD_ANSWER,
  LEAD_UNFINISHED,
  laneOf,
  MODEL,
  PLAN,
  PROPOSALS,
  STEP6,
  SUPERVISED_ANSWER
} from "./replies.ts";

const lines = (log: { mock: { calls: { arguments: unknown[] }[] } }) => log.mock.calls.map((c) => String(c.arguments[0]));
type Offered = { name: string; parameters: { required?: string[]; properties: { agent?: { enum: string[] } } } }[];
const offered = (request: RecordedRequest) => request.body.tools as Offered;
const members = (requests: readonly RecordedRequest[]) => requests.filter((request) => laneOf(request.view) !== undefined);
const userText = (request: RecordedRequest) => request.view.messages.filter((m) => m.role === "user").map((m) => m.text).join("\n");

test("checkpoint 1: the lead routes each question to one specialist, which answers from its tool", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await checkpoint("1");
  assert.deepEqual(lines(log), [`lead -> pricing: ${ACME_PRICE}`, `lead -> shipping: ${BOLT_DAYS}`]);
  assert.equal(requests.length, 6);

  const lead = offered(requests[0]!);
  assert.deepEqual(lead.map((tool) => tool.name), ["ask_agent", "ask_agent_result", "omega_handoff"], "the lead has no tools of its own, besides asking the other agents");
  assert.deepEqual(lead.find((tool) => tool.name === "omega_handoff")!.parameters.properties.agent!.enum, ["pricing", "shipping"]);
  assert.equal(requests[1]!.view.system, pricingAgent(MODEL).spec.instructions, "pricing runs with its own prompt");
  assert.deepEqual(requests[1]!.view.tools, ["unit_price", "ask_agent", "ask_agent_result"]);
  assert.equal(requests[4]!.view.system, shippingAgent(MODEL).spec.instructions);
  const [price, days] = result as RunOutput[];
  assert.deepEqual(price!.metadata?.handoffChain, ["lead", "pricing"]);
  assert.deepEqual(days!.metadata?.handoffChain, ["lead", "shipping"]);
  assert.deepEqual(routingLead(MODEL).spec.tools, []);
});

test("checkpoint 2: one tool call; the model's plan runs as two parallel lanes, then the lane that needs both", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await checkpoint("2");
  assert.deepEqual(lines(log), [
    "lane cost starts (1 running)",
    "lane schedule starts (2 running)",
    "lane pick starts (1 running)",
    "lead tool calls: 1",
    "lanes: cost succeeded, schedule succeeded, pick succeeded",
    "executionSucceeded: true",
    `lead: ${LEAD_ANSWER}`
  ]);
  assert.equal(requests.length, 7, "lead, role proposal, planner, three members, lead");

  // Before it forms, the society asks the model for the goal's roles, and its members hold them.
  const proposal = requests.filter((request) => roleGoalOf(request.view) !== undefined);
  assert.equal(proposal.length, 1);
  assert.equal(roleGoalOf(proposal[0]!.view), GOAL);
  const held = members(requests).map((request) => /Your role in this society: ([^(]+) \(/.exec(request.view.system)?.[1]);
  assert.deepEqual(new Set(held), new Set(TEAM_ROLES.roles.map((role) => role.name)));

  // The lead is offered one tool, and only `task` is required.
  const tool = offered(requests[0]!);
  assert.deepEqual(tool.map((each) => each.name), ["delegate_to_society"]);
  assert.deepEqual(tool[0]!.parameters.required, ["task"]);

  // The planner is the model: it is sent the goal and the specialist roles, and offered no tools.
  const planner = requests.filter((request) => goalOf(request.view) !== undefined);
  assert.equal(planner.length, 1);
  assert.equal(goalOf(planner[0]!.view), GOAL);
  assert.match(userText(planner[0]!), /explore, implement, test, fix, package, review/);
  assert.deepEqual(planner[0]!.view.tools, []);

  // One member per lane, no tools, and each is sent its objective, not the whole goal.
  const lanes = members(requests);
  assert.deepEqual(lanes.map((request) => laneOf(request.view)), ["cost", "schedule", "pick"]);
  for (const request of lanes) {
    assert.deepEqual(request.view.tools, [], "members have no tools");
    assert.equal(userText(request).includes("Quotes:"), false, "a member is not sent the goal");
  }
  assert.ok(userText(lanes[0]!).startsWith(PLAN.subtasks[0]!.objective));
  // The lane that depends on the other two is sent both of their artifacts.
  assert.ok(userText(lanes[2]!).includes(LANE_ANSWERS.cost!));
  assert.ok(userText(lanes[2]!).includes(LANE_ANSWERS.schedule!));

  // The lead's second call is shown the merged artifact, and its answer is the last line printed.
  const shown = JSON.parse(requests.at(-1)!.view.toolResults[0]!.output) as { mergedArtifact: string; totalNodes: number };
  assert.equal(shown.mergedArtifact, [LANE_ANSWERS.cost, LANE_ANSWERS.schedule, LANE_ANSWERS.pick].join("\n---\n"));
  assert.equal(shown.totalNodes, 1, "defaultDepth 0 grows no sub-societies");
  assert.equal((result as { result: RunOutput }).result.content, LEAD_ANSWER);
});

test("step 2: a failed lane fails the delegation, and the runtime flags the lead's answer", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withRoutedReplay(MODEL, delegationResponder("schedule"), () => delegate());
  const [call] = result.result.toolResults;
  assert.equal(call!.ok, true, "the tool call itself counts as ok");
  assert.equal(result.delegation?.executionSucceeded, false);
  assert.match((call!.content as { answerConstraint: string }).answerConstraint, /1 member lane failed: schedule/);
  const content = String(result.result.content);
  assert.match(content, /^_Note: these parts were not finished: ".+" \(Schedule checker\) and "Recommend the cheapest supplier.+", so they may be missing from this answer\._\n\n/i);
  assert.ok(content.endsWith(LEAD_UNFINISHED));
});

test("checkpoint 3: only a well-formed proposal runs, the same one once, and each lane is told its scope", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await checkpoint("3");
  assert.deepEqual(lines(log), [
    "proposal 1: single (insufficient-children); ran: nothing",
    'proposal 2: refused by the input schema: input.children.0.role must be one of "explore", "implement", "test", "fix", "package", "review"',
    "proposal 3: rejected (uncheckable-criterion); ran: nothing",
    "proposal 4: fan_out (accepted); ran: acme, bolt",
    "proposal 5: rejected (delegation-limit); ran: nothing"
  ]);
  const lanes = members(requests);
  assert.deepEqual(lanes.map((request) => laneOf(request.view)).sort(), ["acme", "bolt"], "only the admitted lanes ran");
  for (const request of lanes) {
    const id = laneOf(request.view)!;
    assert.match(request.view.system, new RegExp(`Authorized scope: quotes/${id}\\.json\\.`));
    assert.match(request.view.system, /Read-only lane: this member holds no mutating tool/);
  }
  const run = result as RunOutput;
  assert.equal(run.toolResults.length, PROPOSALS.length);
  const admitted = run.toolResults[3]!.content as { admission: { parallel: boolean; concurrency: number }; mergedArtifact: string };
  assert.deepEqual([admitted.admission.parallel, admitted.admission.concurrency], [true, 2]);
  assert.equal(admitted.mergedArtifact, `${ADMITTED_ANSWERS.acme}\n---\n${ADMITTED_ANSWERS.bolt}`);
  // A proposal admission rejects (3 and 5) returns ok: false, which counts as a delegation that did
  // not succeed, so the lead's answer is flagged, and the sentence counts the one with a wrong input (2) too. Admission's `single` answer (1) returns ok: true.
  const inner = run.toolResults.map((each) => (each.content as { ok?: boolean } | undefined)?.ok);
  assert.deepEqual(inner, [true, undefined, false, true, false]);
  assert.ok(String(run.content).startsWith("_Note: 3 hand-offs to a team were refused and did no work"));
  // No verifier is configured, so no criterion verification receipt is issued: a quoted exact criterion is
  // only checked, literally, against the member's own artifact (checkQuotedCriteria).
  assert.equal("criterionVerificationReceipts" in (run.toolResults[3]!.content as object), false);
  assert.equal(admittedTool(createProviderFromModel(MODEL)).annotations?.risk, "high", "gated at the default threshold");
});

test("the default threshold refuses a delegation without a handler before any member runs", async () => {
  const { result, requests } = await withRoutedReplay(MODEL, delegationResponder(), () => {
    const provider = createProviderFromModel(MODEL);
    const app = createOmega({ providers: [provider], agents: [leadAgent(MODEL, delegateTool(provider))] });
    return app.run("lead", GOAL);
  });
  assert.equal(requests.length, 2, "only the lead's call and its answer; no planner or member");
  assert.deepEqual(members(requests), []);
  assert.equal(result.toolResults[0]!.ok, false);
  assert.deepEqual(result.toolResults[0]!.content, {
    approval: "rejected", reason: "Tool approval is required, but no approval handler is configured."
  });
});

test("checkpoint 4: the lead, the planner and every member pay one ledger; off-ledger members are refused unsent", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await checkpoint("4");
  assert.deepEqual(lines(log), [
    "one ledger: 7 model calls, $0.00315 of $0.25",
    "members off the ledger: Tool delegate_to_society owns a nested model provider that is not bound to this task's hard-budget ledger.",
    "model calls after the refusal: 7"
  ]);
  assert.equal(requests.length, 7, "the refused run sent nothing");
  const { spent } = result as { spent: { usd: number; totalTokens: number } };
  assert.equal(spent.totalTokens, 420, "seven calls of 50 input and 10 output tokens");
  assert.equal(requests.filter((request) => request.body.max_output_tokens === undefined).length, 0, "every call was capped by the ledger");
});

test("step 4: a cap below one call's worst case refuses the lead's first call before it is sent", async (t) => {
  t.mock.method(console, "log", () => {});
  const responder = delegationResponder();
  let answered = 0;
  const counting = (view: Parameters<typeof responder>[0]) => {
    answered += 1;
    return responder(view);
  };
  await assert.rejects(withRoutedReplay(MODEL, counting, () => budget(createProviderFromModel(MODEL), 0.01)), {
    name: "OmegaSpendBudgetExceededError",
    message: /No output token fits the remaining USD budget \$0\.010000/
  });
  assert.equal(answered, 0, "no request reached the model");
});

test("step 4: without a hard spendBudget on the app, nothing checks the tool, and members' calls bypass the ledger", async () => {
  const price = { inputPerMillionUsd: 5, outputPerMillionUsd: 20 };
  const ledger = createSpendBudgetLedger({ policy: { maxRunUsd: 0.25, priceTable: { [MODEL]: price } } });
  let calls = 0;
  ledger.subscribe((event) => {
    if (event.kind === "settled") calls += 1;
  });
  const { requests } = await withRoutedReplay(MODEL, delegationResponder(), async () => {
    const paid = createSpendBudgetedModelProvider(createProviderFromModel(MODEL), ledger);
    const unbound = createProviderFromModel(MODEL);
    const app = createOmega({
      providers: [paid], agents: [leadAgent(paid.id, delegateTool(unbound))], approveTool: approveDelegation
    });
    return app.run("lead", GOAL);
  });
  assert.equal(requests.length, 7, "the whole team ran");
  assert.equal(calls, 2, "only the lead's two calls reached the ledger");
});

test("checkpoint 5: seeded teams report to the root; the check rejects the late pick and a helper team fixes it", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await checkpoint("5");
  assert.deepEqual(lines(log), [
    "seeded team: Quote supplier Acme",
    "seeded team: Quote supplier Bolt",
    "check Quote supplier Acme: ok",
    "check Quote supplier Bolt: ok",
    `check root: rejected (Bolt delivers in 21 days; the deadline is ${DEADLINE_DAYS})`,
    `grown team: helper told "Bolt delivers in 21 days; the deadline is ${DEADLINE_DAYS}"`,
    "check helper: ok",
    "check root after the merge: ok",
    "4 nodes; answer: PICK Acme unit=$12.50 lead=9d"
  ]);
  assert.equal(requests.length, 16, "one role proposal and one planner call per node, one member call per subtask");
  const tree = result as { rootResult: { succeeded: boolean; mergedArtifact: string } };
  assert.equal(tree.rootResult.succeeded, true);
  const picks = [...tree.rootResult.mergedArtifact.matchAll(/^PICK (\w+)/gm)].map((m) => m[1]);
  assert.deepEqual(picks, ["Bolt", "Acme"], "the rejected draft stays in the merged artifact, before the fix");

  // The root's tabulating member is sent both teams' quotes.
  const tabulate = requests.find((request) => userText(request).startsWith("Tabulate every supplier quote"))!;
  assert.match(userText(tabulate), /PRIOR CHILD EXECUTION OBSERVATIONS/);
  for (const name of Object.keys(QUOTES)) assert.match(userText(tabulate), new RegExp(`QUOTE ${name} `));
  // The helper's planner is sent the reason the root was rejected.
  const goals = requests.map((request) => goalOf(request.view)).filter((goal) => goal !== undefined);
  assert.ok(goals.some((goal) => /verification failed: Bolt delivers in 21 days/.test(goal!)));
});

test("step 5: the check re-derives the answer from the artifact and never asks a model", async () => {
  assert.deepEqual(await verifyNode({ goal: ROOT_GOAL, artifact: "PICK Acme unit=$12.50 lead=9d" }), { ok: true });
  assert.deepEqual(await verifyNode({ goal: ROOT_GOAL, artifact: "PICK Bolt unit=$11.00 lead=21d" }), {
    ok: false,
    reason: "Bolt delivers in 21 days; the deadline is 14"
  });
  assert.deepEqual(await verifyNode({ goal: ROOT_GOAL, artifact: "Acme looks best." }), { ok: false, reason: "no PICK line" });
  assert.deepEqual(await verifyNode({ goal: "Quote supplier Acme", artifact: "no quote" }), { ok: false, reason: "no QUOTE for Acme" });
});

test("checkpoint 6: the lead visits each specialist, each route brings the answer back, and the lead answers", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await checkpoint("6");
  assert.deepEqual(lines(log), ["lead -> pricing -> lead -> shipping -> lead", `lead: ${SUPERVISED_ANSWER}`]);
  assert.equal(requests.length, STEP6.length);
  assert.deepEqual((result as RunOutput).metadata?.handoffChain, ["lead", "pricing", "lead", "shipping", "lead"]);
  const pricing = offered(requests[1]!);
  assert.deepEqual(pricing.map((tool) => tool.name), ["unit_price", "ask_agent", "ask_agent_result"], "the specialist names no way back; the lead's route returns");
  assert.equal(supervisorTeam(MODEL)[0]!.spec.instructions, requests[3]!.view.system, "the lead runs again with its own prompt");
});

test("step 6: with maxHandoffs 2 the second visit is reported, not run", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: STEP6.slice(0, 4) }, () => roundTrip(createProviderFromModel(MODEL), 2));
  assert.deepEqual(result.metadata?.handoffChain, ["lead", "pricing", "lead"]);
  assert.equal(result.handoff?.toAgentId, "shipping");
  assert.equal(requests.length, 4, "shipping's model is never called");
  assert.equal(QUESTION.includes("14 days"), true);
});

test("model.ts: a vendor:model argument, else OMEGA_LIVE_MODEL or OMEGA_LIVE_VERTEX, picks the provider; a missing key or key file is named", () => {
  const keys = { OPENAI_API_KEY: "sk-test", ANTHROPIC_API_KEY: "sk-test" };
  assert.equal(providerFromCommandLine(["node", "step.ts"], keys).id, MODELS.openai);
  assert.equal(providerFromCommandLine(["node", "step.ts", MODELS.anthropic], keys).id, MODELS.anthropic);
  assert.throws(() => providerFromCommandLine(["node", "step.ts"], {}), /needs OPENAI_API_KEY\. Set it, or pass another vendor:model id/);
  assert.throws(() => providerFromCommandLine(["node", "step.ts"], { OMEGA_LIVE_VERTEX: "1" }), /OMEGA_LIVE_VERTEX=1 needs OMEGA_VERTEX_CREDS .* Set it, or pass another vendor:model id/);
  // OMEGA_LIVE_MODEL names the model when the command line does not; an argument wins over it and over OMEGA_LIVE_VERTEX.
  assert.equal(providerFromCommandLine(["node", "step.ts"], { ...keys, OMEGA_LIVE_MODEL: MODELS.anthropic }).id, MODELS.anthropic);
  assert.equal(providerFromCommandLine(["node", "step.ts", MODELS.anthropic], { ...keys, OMEGA_LIVE_VERTEX: "1" }).id, MODELS.anthropic);
  assert.deepEqual(Object.keys(STEPS), ["1", "2", "3", "4", "5", "6"]);
});
