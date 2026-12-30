// "Plan, execute and check": one test per step. Each checks the step's Checkpoint lines and what
// the step adds, on what the model was shown as well as on what the run returned.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AdversarialVerificationExhaustedError,
  adversarialVerificationAbstentionClaim,
  createModelAdversarialVerifier,
  createProviderFromModel,
  runAgent,
  runVerifiedTaskTree,
  type AdversarialVerifier,
  type AgentWorkflowRunOutput,
  type NodeSolver,
  type RunOutput,
  type TaskNode,
  type TreeResult
} from "@future-agi/omega-core";
import { MODELS } from "../../_shared/models.ts";
import { lastUserText, type RecordedRequest, withRoutedReplay } from "@future-agi/omega-core/testing";
import {
  CHANGES,
  checkNotes,
  GOAL,
  listChanges,
  problemsIn,
  WRITER,
  writerAgent
} from "./01-fixed-plan.ts";
import { certify, WRITER_ID } from "./02-check-each-answer.ts";
import { solveWithFeedback } from "./03-reflect.ts";
import { main as splitTheWork, PLAN } from "./04-split-the-work.ts";
import { FIXES, main as skeptic, solveWithSkeptic } from "./05-skeptic.ts";
import { main as checkpoint, STEPS } from "./checkpoint.ts";
import { providerFromCommandLine } from "./model.ts";
import {
  ALL_FIVE,
  FEATURES,
  FIXES_DRAFT,
  FIXES_REPAIRED,
  FLAW_418,
  MISSING_412,
  MISSING_420,
  replies,
  SECTIONS,
  TEAM_PLAN
} from "./replies.ts";

const lines = (log: { mock: { calls: { arguments: unknown[] }[] } }) =>
  log.mock.calls.map((call) => String(call.arguments[0]));
const indented = (text: string) => text.replaceAll("\n", "\n  ");
const writerCalls = (requests: readonly RecordedRequest[]) =>
  requests.filter((request) => request.view.system.startsWith(WRITER));
const node = (goal: string, output: string): TaskNode =>
  ({ id: "n1", goal, depth: 0, status: "solving", attempts: 1, childIds: [], output });

test("checkpoint 1: the checker rejects the notes, and the team still reports succeeded", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await checkpoint("1");
  assert.deepEqual(lines(log), [
    `planner: ${TEAM_PLAN}`,
    `writer: ${indented(MISSING_412)}`,
    "checker: REJECTED: #412 is missing",
    "status: succeeded"
  ]);
  const run = result as AgentWorkflowRunOutput;
  assert.equal(run.status, "succeeded", "a rejected check does not fail a team");
  assert.equal(run.output, "REJECTED: #412 is missing");
  assert.deepEqual(requests.map((request) => request.view.tools), [
    [], ["list_changes"], ["list_changes"], ["check_notes"], ["check_notes"]
  ], "one model call for the plan, two each for the writer and the checker: nothing is retried");
  assert.equal(lastUserText(requests[0]!.view), GOAL);
  assert.equal(lastUserText(requests[1]!.view), TEAM_PLAN, "the writer is shown the plan, not the goal");
  for (const request of writerCalls(requests)) {
    assert.ok(!request.view.messages.some((message) => message.text.includes(GOAL)), "never the goal");
  }
  assert.equal(lastUserText(requests[3]!.view), MISSING_412, "the checker is shown the notes");
  const checked = run.steps.find((step) => step.nodeId === "agent_3_checker")!;
  const toolResults = (checked.output as unknown as RunOutput).toolResults;
  assert.deepEqual(toolResults.map((call) => call.content), [{ ok: false, problems: ["#412 is missing"] }]);
});

test("step 1: the tools list the release and check notes against it", async () => {
  const context = {} as Parameters<typeof checkNotes.execute>[1];
  assert.deepEqual(await listChanges.execute({}, context), { changes: CHANGES });
  assert.deepEqual(await checkNotes.execute({ notes: ALL_FIVE }, context), { ok: true, problems: [] });
  assert.deepEqual(problemsIn(["#412"], "- #412 x\n- #999 y"), ["#999 was not asked for"]);
  assert.deepEqual([listChanges.annotations, checkNotes.annotations], [
    { readOnly: true, risk: "low" }, { readOnly: true, risk: "low" }
  ]);
});

test("checkpoint 2: one wrong draft, one attempt, no split: the tree does not accept it", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await checkpoint("2");
  assert.deepEqual(lines(log), [
    "certify: verdict=fail kind=execute",
    "abandon: depth policy: cannot decompose, unverified",
    "verified=false evidence: #412 is missing"
  ]);
  const tree = result as TreeResult;
  assert.equal(tree.verified, false);
  assert.deepEqual([tree.root.status, tree.root.output, tree.root.producer], [
    "abandoned", MISSING_412, { id: "writer", lineage: ["docs-team"] }
  ]);
  assert.equal(requests.length, 2);
  assert.equal(requests[0]!.view.system, WRITER);
  assert.deepEqual(requests[0]!.view.tools, ["list_changes"]);
  assert.equal(lastUserText(requests[0]!.view), GOAL, "the node's goal is the writer's input");
  assert.match(requests[1]!.view.toolResults[0]!.output, /A webhook that times out is retried/);
});

test("step 2: the check passes only the asked ids, and cannot decide a goal that names none", async () => {
  assert.deepEqual(await certify(node(GOAL, ALL_FIVE)), {
    verdict: "pass", evidence: "all 5 changes, no others", certificateKind: "execute"
  });
  assert.deepEqual(await certify(node(SECTIONS[0]!, `${FEATURES}\n- #412 x`)), {
    verdict: "fail", evidence: "#412 was not asked for", certificateKind: "execute"
  });
  assert.deepEqual(await certify(node("The features section", FEATURES)), {
    verdict: "insufficient", evidence: "the goal names no change", certificateKind: "execute"
  });
});

test("checkpoint 3: the retry is told what the check found, and fixes it", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await checkpoint("3");
  assert.deepEqual(lines(log), [
    "certify: verdict=fail kind=execute",
    "certify: verdict=pass kind=execute",
    "verified=true after 2 drafts",
    ALL_FIVE
  ]);
  const tree = result as TreeResult;
  assert.deepEqual([tree.verified, tree.root.attempts, tree.root.evidence], [
    true, 2, "all 5 changes, no others"
  ]);
  assert.equal(requests.length, 4);
  assert.equal(
    lastUserText(requests[2]!.view),
    `${GOAL}\nYour last draft was rejected: #412 is missing. Fix that; keep the rest.`,
    "the second draft was asked for with the check's evidence, not a bare 'try again'"
  );
});

test("step 3: the first draft is asked for with the goal alone, and names who wrote it", async () => {
  const solve = () =>
    solveWithFeedback(createProviderFromModel(MODELS.openai))(node(GOAL, ""), { siblings: [] });
  const { result, requests } = await withRoutedReplay(MODELS.openai, replies(), solve);
  assert.deepEqual(result, { output: MISSING_412, producer: WRITER_ID });
  assert.equal(lastUserText(requests[0]!.view), GOAL);
});

test("checkpoint 4: a model plans two sections, both are written at once, and the joined notes pass", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await checkpoint("4");
  assert.deepEqual(lines(log), [
    "certify: verdict=fail kind=execute",
    "certify: verdict=fail kind=execute",
    "decompose: children=2",
    "compose_certify: verdict=pass",
    `verified ${GOAL} (2 drafts rejected, then split)`,
    `  verified ${SECTIONS[0]}`,
    `  verified ${SECTIONS[1]}`,
    `${FEATURES}\n${FIXES_DRAFT}`
  ]);
  const tree = result as TreeResult;
  assert.equal(tree.verified, true);
  assert.equal(tree.root.evidence, "all 5 changes, no others", "the composition check read the joined notes");
  assert.deepEqual(tree.nodes.slice(1).map((child) => [child.goal, child.depth, child.attempts]), [
    [SECTIONS[0], 1, 1], [SECTIONS[1], 1, 1]
  ]);
  assert.equal(requests.length, 9, "4 for the two drafts, 1 for the plan, 2 per section");
  assert.match(lastUserText(requests[2]!.view), /rejected: #412 is missing/);
  const plan = requests[4]!.view;
  assert.ok(lastUserText(plan).startsWith(`${PLAN}\n\nGOAL:\n${GOAL}`), "the planning model saw the goal");
  assert.equal(plan.system, "", "llmNodeDecomposer's own system prompt is not sent");
  assert.deepEqual(plan.tools, []);
  // Both sections were in flight at the same time: their first calls came before either answer.
  const firstCalls = requests.slice(5, 7).map((request) => request.view);
  assert.deepEqual(firstCalls.map((view) => view.toolResults.length), [0, 0]);
  assert.deepEqual(firstCalls.map((view) => lastUserText(view)).sort(), [...SECTIONS].sort());
});

test("step 4: a plan that leaves a change out passes each section, and fails the composition check", async (t) => {
  t.mock.method(console, "log", () => {});
  const plan = ["Features in v2.4: #401, #405", "Fixes in v2.4: #412, #418"];
  const { result } = await withRoutedReplay(MODELS.openai, replies({ retry: MISSING_420, plan }), () =>
    splitTheWork()
  );
  assert.equal(result.verified, false);
  assert.deepEqual(result.nodes.slice(1).map((child) => child.status), ["verified", "verified"]);
  assert.deepEqual([result.root.status, result.root.evidence], ["abandoned", "#420 is missing"]);
});

test("step 4: a plan whose sub-steps name no change is never accepted", async (t) => {
  t.mock.method(console, "log", () => {});
  const plan = ["Write the features section", "Write the fixes section"];
  const { result, requests } = await withRoutedReplay(
    MODELS.openai,
    (view) => {
      const user = lastUserText(view);
      if (plan.includes(user)) return view.toolResults.length === 0
        ? { toolCalls: [{ id: "c", name: "list_changes", arguments: {} }] }
        : { text: FEATURES };
      return replies({ retry: MISSING_420, plan })(view);
    },
    () => splitTheWork()
  );
  assert.equal(result.verified, false);
  assert.ok(result.nodes.slice(1).every((child) => child.status === "abandoned"));
  assert.equal(result.nodes[1]!.evidence, "the goal names no change");
  assert.equal(writerCalls(requests).length, 4 + 4, "each vague sub-step was written once, then abandoned");
});

test("checkpoint 5: the skeptic names the wrong line, the writer repairs it, the receipt says verified", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await checkpoint("5");
  assert.deepEqual(lines(log), [
    `draft 1: refuted: ${FLAW_418}`,
    "draft 2: accepted",
    "receipt: verified",
    FIXES_REPAIRED
  ]);
  const { receipt } = result as Awaited<ReturnType<typeof skeptic>>;
  assert.equal(receipt.status, "verified");
  assert.equal(requests.length, 5, "writer 2, skeptic, repaired draft, skeptic");
  const skepticCalls = requests.filter((request) => request.view.system === "Find the flaw.");
  assert.equal(skepticCalls.length, 2);
  const shown = lastUserText(skepticCalls[0]!.view);
  assert.ok(shown.includes(`CLAIMED SOLUTION:\n${FIXES_DRAFT}`), "the skeptic reads the draft");
  assert.ok(shown.includes("A webhook that times out is retried"), "and what list_changes returned");
  const repair = requests[3]!.view;
  assert.ok(repair.messages.some((message) => message.text.includes(FLAW_418)), "the flaw goes back");
  assert.equal(lastUserText(requests[0]!.view), FIXES);
});

test("step 5: a skeptic that hands back its prompt gives no verdict: the receipt is not verified", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result } = await withRoutedReplay(MODELS.openai, replies({ echoSkeptic: true }), () =>
    skeptic()
  );
  assert.deepEqual(lines(log), [
    "draft 1: no verdict (verifier_judgement)",
    "receipt: abstained (verifier_judgement)",
    FIXES_DRAFT
  ]);
  assert.equal(result.result.content, FIXES_DRAFT, "nothing was repaired: no flaw was named");
});

/** The writer on `goal`, with a skeptic on its final answer, one repair and `fail_closed`, as in step 5's solve. */
const checkedDraft = (goal: string, verifier: AdversarialVerifier) => {
  const provider = createProviderFromModel(MODELS.openai);
  return runAgent(writerAgent(provider.id), goal, {
    providers: [provider],
    adversarialVerify: { verifier, maxRetries: 1, exhaustion: "fail_closed" }
  });
};

test("step 5: a skeptic whose model call throws accepts by default, unverified; onError block refuses", async () => {
  const throwing = (onError?: "block") => createModelAdversarialVerifier({
    generate: async () => { throw new Error("429 Too Many Requests"); },
    ...(onError === undefined ? {} : { onError })
  });
  const { result } = await withRoutedReplay(MODELS.openai, replies(), () =>
    checkedDraft(FIXES, throwing())
  );
  assert.deepEqual(result.metadata?.adversarialVerification, {
    status: "abstained",
    mode: "injected",
    capability: "verifier_judgement",
    policy: "abstain",
    claim: adversarialVerificationAbstentionClaim("verifier_judgement")
  }, "the answer passes, and the receipt says no verdict was given");
  assert.equal(result.content, FIXES_DRAFT, "the wrong #418 line was never repaired");
  await assert.rejects(
    withRoutedReplay(MODELS.openai, replies(), () => checkedDraft(FIXES, throwing("block"))),
    AdversarialVerificationExhaustedError
  );
});

test("step 5 in a solve: a draft refuted after its last repair throws; caught, it fails the node", async () => {
  const refuting = createModelAdversarialVerifier({ generate: async () => `VERDICT: WRONG\nFLAW: ${FLAW_418}` });
  const draft = async (goal: string) => String((await checkedDraft(goal, refuting)).content);
  const tree = (solve: NodeSolver) => withRoutedReplay(MODELS.openai, replies(), () =>
    runVerifiedTaskTree(FIXES, {
      solve,
      certify,
      decompose: async () => ({ subgoals: [] }),
      maxAttemptsPerNode: 1,
      maxDepth: 0
    })
  );
  await assert.rejects(
    tree(async (node) => ({ output: await draft(node.goal), producer: WRITER_ID })),
    AdversarialVerificationExhaustedError,
    "uncaught, it rejects the whole tree"
  );
  // The provider is made inside the replay, as a solve makes it, so its requests reach the replay.
  const { result, requests } = await tree((node, context) =>
    solveWithSkeptic(createProviderFromModel(MODELS.openai), refuting)(node, context)
  );
  assert.deepEqual([result.verified, result.root.status, result.root.evidence], [
    false, "abandoned", "#412 is missing; #418 is missing; #420 is missing"
  ], "caught in solveWithSkeptic, `certify` fails the node and the tree decides what happens next");
  assert.ok(requests.length >= 2, "the writer drafted, and was sent back once with the skeptic's flaw");
  assert.ok(requests.some((request) => JSON.stringify(request.body).includes(FLAW_418)), "the flaw reached the writer");
});

test("the scripted replies: every step has a script, and the writer's drafts differ as the story says", () => {
  assert.deepEqual(Object.keys(STEPS), ["1", "2", "3", "4", "5"]);
  assert.deepEqual(STEPS["4"]![0], { retry: MISSING_420 });
  assert.deepEqual(problemsIn(SECTIONS.flatMap((goal) => goal.match(/#\d+/g) ?? []), ALL_FIVE), []);
  assert.deepEqual(problemsIn(["#412", "#418", "#420"], FIXES_REPAIRED), []);
});

test("model.ts: a vendor:model argument, else OMEGA_LIVE_MODEL or OMEGA_LIVE_VERTEX, picks the provider; a missing key or key file is named", () => {
  const keys = { OPENAI_API_KEY: "sk-test", ANTHROPIC_API_KEY: "sk-test" };
  assert.equal(providerFromCommandLine(["node", "step.ts"], keys).id, MODELS.openai);
  assert.equal(providerFromCommandLine(["node", "step.ts", MODELS.anthropic], keys).id, MODELS.anthropic);
  assert.throws(() => providerFromCommandLine(["node", "step.ts"], {}), /needs OPENAI_API_KEY\. Set it, or pass another vendor:model id/);
  assert.throws(
    () => providerFromCommandLine(["node", "step.ts"], { OMEGA_LIVE_VERTEX: "1" }),
    /OMEGA_LIVE_VERTEX=1 needs OMEGA_VERTEX_CREDS .* Set it, or pass another vendor:model id/
  );
  // OMEGA_LIVE_MODEL names the model when the command line does not; an argument wins over it and over OMEGA_LIVE_VERTEX.
  assert.equal(providerFromCommandLine(["node", "step.ts"], { ...keys, OMEGA_LIVE_MODEL: MODELS.anthropic }).id, MODELS.anthropic);
  assert.equal(providerFromCommandLine(["node", "step.ts", MODELS.anthropic], { ...keys, OMEGA_LIVE_VERTEX: "1" }).id, MODELS.anthropic);
});
