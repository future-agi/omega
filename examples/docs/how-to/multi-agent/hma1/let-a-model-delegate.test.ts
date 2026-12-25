// "Let a model delegate": the lead is offered delegate_to_society and decides to call it; the tool
// runs one member per lane with no tools, one call each; the lead answers from the result. A failed
// lane is reported in the result and flagged on the lead's answer. With fanOutAdmission, the model's
// own lanes are admitted or refused before any member runs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  agent,
  createDelegateSocietyTool,
  createMockDecompositionProvider,
  createOmega,
  createProviderFromModel,
  type ToolExecutionContext
} from "@omega/core";
import { type ModelRequestView, type ReplyOptions, withRoutedReplay } from "@omega/core/testing";
import { admittedTool, lanes, main as delegate } from "./let-a-model-delegate.ts";
import { LANE_ANSWERS, laneOf, main as check, MODEL, QUESTION, responder } from "./let-a-model-delegate-check.ts";

test("steps 2 to 4: the lead calls the tool, one member runs each lane, the lead answers from it", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withRoutedReplay(MODEL, responder(), () => delegate(QUESTION));
  assert.equal(requests.length, 4, "lead, two lanes, lead");
  const offered = requests[0]!.body.tools as { name: string; parameters: { required?: string[] } }[];
  assert.deepEqual(offered.map((tool) => tool.name), ["delegate_to_society"]);
  assert.deepEqual(offered[0]!.parameters.required, ["task"]);

  const members = requests.filter((request) => laneOf(request.view) !== undefined);
  assert.deepEqual(members.map((request) => laneOf(request.view)).sort(), ["limits", "prices"]);
  for (const { view } of members) assert.deepEqual(view.tools, [], "members have no tools");

  const delegation = result.delegation!;
  assert.equal(delegation.executionSucceeded, true);
  assert.equal(delegation.completedMemberCount, 2);
  assert.equal(delegation.mergedArtifact, `${LANE_ANSWERS.prices}\n---\n${LANE_ANSWERS.limits}`);
  const content = result.result.toolResults[0]!.content as { totalNodes: number; subSocietyCount: number };
  assert.deepEqual([content.totalNodes, content.subSocietyCount], [1, 0], "defaultDepth: 0 grows no sub-societies");
  assert.ok(String(result.result.content).startsWith("From 2 specialists:"));
});

test("step 3: the lead's approveTool approves the delegation and nothing else the lead might call", async () => {
  const source = readFileSync(new URL("./let-a-model-delegate.ts", import.meta.url), "utf8");
  const handlerSource = /approveTool: (async \(request\) => \(\{[^}]*\}\))/.exec(source)?.[1];
  assert.ok(handlerSource !== undefined, "the example passes a handler that reads the request");
  const approveTool = new Function(`return ${handlerSource}`)() as (request: { toolName: string }) => Promise<{ approved: boolean }>;
  assert.equal((await approveTool({ toolName: "delegate_to_society" })).approved, true);
  for (const toolName of ["file_write", "terminal_exec", "send_email"]) {
    assert.equal((await approveTool({ toolName })).approved, false, toolName);
  }
});

test("a failed lane: executionSucceeded is false, and one sentence above the lead's answer says which part is missing", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withRoutedReplay(MODEL, responder("limits"), () => delegate(QUESTION));
  assert.equal(result.result.toolResults[0]!.ok, true, "the tool call itself counts as ok");
  assert.equal(result.delegation?.executionSucceeded, false);
  assert.equal(result.delegation?.completedMemberCount, 1);
  assert.match(result.delegation?.answerConstraint ?? "", /^This delegation did NOT succeed: 1 member lane failed: limits \(/);
  assert.match(String(result.result.content), /^_Note: .+ did not finish the part ".+", so it may be missing from this answer\._\n\n/);
  assert.ok(String(result.result.content).endsWith("The research did not finish."));
});

test("maxPeerRounds: 0 keeps a delegation to one member call per lane; the tool's default of 1 adds two each", async () => {
  const members = async (peerRounds?: number) => {
    const { requests } = await withRoutedReplay(MODEL, () => ({ text: "done" }), async () => {
      const tool = createDelegateSocietyTool({
        workerProvider: createProviderFromModel(MODEL),
        decompositionProvider: createMockDecompositionProvider(lanes),
        defaultDepth: 0,
        ...(peerRounds !== undefined ? { maxPeerRounds: peerRounds } : {})
      });
      return tool.execute({ task: QUESTION }, {} as ToolExecutionContext);
    });
    return requests.length;
  };
  assert.equal(await members(0), 2);
  // One peer review round per lane: the peer's reply and the member's revision.
  assert.equal(await members(), 6);
});

const lane = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  goal: `Read the ${id} page`,
  role: "explore",
  independent: true,
  scope: [`docs/${id}.md`],
  successCriterion: `exactly "${id}.md" appears in the output`,
  ...extra
});
const PROPOSALS = [
  { task: QUESTION, children: [lane("pricing")] },
  { task: QUESTION, children: [lane("pricing", { successCriterion: "a thorough summary" }), lane("limits")] },
  { task: QUESTION, children: [lane("pricing"), lane("limits")] },
  { task: QUESTION, children: [lane("pricing"), lane("limits")] }
];

test("variation: fan-out admission admits two well-formed lanes once, and refuses the rest before any member runs", async () => {
  const turn = (view: ModelRequestView): ReplyOptions => {
    const member = laneOf(view);
    if (member !== undefined) return { text: `${member}.md: read` };
    const k = view.toolResults.length;
    if (k < PROPOSALS.length) return { toolCalls: [{ id: `call_${k}`, name: "delegate_to_society", arguments: PROPOSALS[k]! }] };
    return { text: "Done." };
  };
  const { result, requests } = await withRoutedReplay(MODEL, turn, () => {
    const lead = agent({ id: "lead", name: "Plans lead", instructions: "Delegate well-formed lanes.", model: MODEL, tools: [admittedTool()] });
    return createOmega({ providers: [createProviderFromModel(MODEL)], agents: [lead], approveTool: async () => ({ approved: true }) }).run("lead", QUESTION);
  });
  const admissions = result.toolResults.map((r) => (r.content as { admission: { decision: string; reason: string } }).admission);
  assert.deepEqual(admissions.map((a) => [a.decision, a.reason]), [
    ["single", "insufficient-children"],
    ["rejected", "uncheckable-criterion"],
    ["fan_out", "accepted"],
    ["rejected", "delegation-limit"]
  ]);
  assert.equal(requests.filter((request) => laneOf(request.view) !== undefined).length, 2, "only the admitted lanes ran");
});

test("check that it works: the page's output", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await check();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "delegated: true",
    "executionSucceeded: true",
    "lanes finished: 2",
    `answer: From 2 specialists:\n${LANE_ANSWERS.prices}\n---\n${LANE_ANSWERS.limits}`
  ]);
});
