/**
 * Cookbook 48: a lead agent that delegates to a society through the delegate_to_society tool.
 *
 * createDelegateSocietyTool turns a whole society run into one tool. The lead agent's model decides
 * to call it with a task; the tool plans the task into lanes, runs one member per lane, and returns
 * the merged artifact plus counts the lead can check before it answers. A second tool built with
 * fanOutAdmission: true makes the model name the lanes itself, and admits or refuses the proposal
 * before any member runs.
 *
 * Keyless by default: the lead, the plan and the members are scripted. With OMEGA_LIVE_MODEL=<vendor>:<model>
 * (or OMEGA_LIVE_VERTEX=1 for Gemini on Vertex AI) the two members of the first delegation run on that model
 * (two model calls); the lead stays scripted, and so does the admission drill, which would need more calls.
 *
 *     node examples/cookbook/48-delegate-to-society-tool/index.mjs
 */
import { createDelegateSocietyTool, createMockDecompositionProvider, runAgent } from "@omega/core";
import { isMain } from "../_shared/fixtures.mjs";
import { isLive, lastToolOutputs, liveOrScripted, scriptedModel } from "@omega/core/testing";

// 1. The members' model. Each member runs one lane; its system prompt names the lane
//    ("Complete subtask <id>: ..."), and the scripted member answers for that lane.
export const LANE_ANSWERS = {
  prices: "PRICES: Starter $10/month, Team $25/month, Business $60/month.",
  limits: "LIMITS: Starter 3 seats, Team 20 seats, Business unlimited seats."
};

export function laneTurn(request) {
  const system = request.messages.find((message) => message.role === "system")?.content ?? "";
  const lane = /Complete subtask (\S+):/.exec(system)?.[1];
  if (!(lane in LANE_ANSWERS)) throw new Error(`No scripted answer for: ${system.slice(0, 80)}`);
  return { content: LANE_ANSWERS[lane] };
}

export function createWorker() {
  return liveOrScripted({ scripted: { id: "scripted-members", turns: [laneTurn, laneTurn] }, maxCalls: 2 });
}

// 2. The tool. The plan is fixed here (two independent lanes); leave decompositionProvider out and
//    the tool plans the task itself. defaultDepth 0 and maxPeerRounds 0 keep it to one call per lane.
//    Members have no tools, so each objective carries the catalog the member answers from.
export const CATALOG = "Starter $10/month, 3 seats; Team $25/month, 20 seats; Business $60/month, unlimited seats";
export const LANES = [
  { id: "prices", objective: `List the monthly price of each plan tier, using only this catalog: ${CATALOG}`, role: "explore", dependsOn: [], successCriterion: "every tier has a price" },
  { id: "limits", objective: `List the seat limit of each plan tier, using only this catalog: ${CATALOG}`, role: "explore", dependsOn: [], successCriterion: "every tier has a seat limit" }
];

export function createSocietyTool({ worker = createWorker() } = {}) {
  return createDelegateSocietyTool({
    workerProvider: worker,
    decompositionProvider: createMockDecompositionProvider(LANES),
    defaultDepth: 0,
    maxPeerRounds: 0, askMember: false,
    termination: { maxWallClockMs: isLive() ? 300_000 : 20_000 }
  });
}

// 3. The lead. Its model (always scripted here) delegates on the first turn and answers from the
//    tool result on the second. It checks executionSucceeded, not just that the tool returned.
export const QUESTION = "Compare our plan tiers: price and seat limit for each.";

export function leadTurns() {
  return [
    { content: "", toolCalls: [{ id: "delegate_1", name: "delegate_to_society", arguments: { task: QUESTION } }] },
    (request) => {
      const [{ output }] = lastToolOutputs(request);
      if (output.executionSucceeded !== true) return { content: `The research did not finish (${output.message ?? output.terminationReason}).` };
      return { content: `From ${output.completedMemberCount} specialists:\n${output.mergedArtifact}` };
    }
  ];
}

export async function runLead({ tool = createSocietyTool(), lead = scriptedModel({ id: "scripted-lead", turns: leadTurns() }) } = {}) {
  return runAgent(
    {
      name: "Plans lead",
      instructions: "Answer plan questions. Delegate research with several independent parts to delegate_to_society.",
      model: lead.id,
      tools: [tool]
    },
    QUESTION,
    { providers: [lead], approveTool: async (request) => ({ approved: request.toolName === "delegate_to_society", reason: "delegations approved" }) }
  );
}

// 4. Fan-out admission. The model must name 2-8 lanes, each with a specialist role, a scope and a
//    success criterion that quotes the exact text a member's tools should return. A second
//    delegation runs when it is a different one. The scripted lead sends five proposals, one per turn.
export const lane = (id, goal, extra = {}) => ({
  id,
  goal,
  role: "explore",
  independent: true,
  scope: [`docs/${id}.md`],
  successCriterion: `exactly "${id}.md" appears in the output`,
  ...extra
});

const TASK = "Summarise plan pricing and seat limits from the docs";
export const PROPOSALS = [
  ["one lane", { task: TASK, children: [lane("pricing", "Read the pricing page")] }],
  ["a role outside the specialist set", { task: TASK, children: [lane("pricing", "Read the pricing page", { role: "researcher" }), lane("limits", "Read the limits page")] }],
  ["a criterion with no quoted text", { task: TASK, children: [lane("pricing", "Read the pricing page", { successCriterion: "a thorough summary" }), lane("limits", "Read the limits page")] }],
  ["two valid lanes", { task: TASK, children: [lane("pricing", "Read the pricing page"), lane("limits", "Read the limits page")] }],
  ["the same proposal again", { task: TASK, children: [lane("pricing", "Read the pricing page"), lane("limits", "Read the limits page")] }]
];

export async function runAdmissionDrill({ worker = scriptedModel({ id: "scripted-members", turns: [() => "pricing.md: Starter $10/month", () => "limits.md: Starter 3 seats"] }) } = {}) {
  const tool = createDelegateSocietyTool({
    workerProvider: worker,
    fanOutAdmission: true,
    memberWorkspaceIsolation: "read-only-lanes",
    termination: { maxWallClockMs: 20_000 }
  });
  const turns = PROPOSALS.map(([, args], index) => ({ content: "", toolCalls: [{ id: `proposal_${index + 1}`, name: tool.name, arguments: args }] }));
  const lead = scriptedModel({ id: "scripted-lead", turns: [...turns, "I will research the rest myself."] });
  const result = await runAgent({ name: "Plans lead", instructions: "Delegate only well-formed lanes.", model: lead.id, tools: [tool] }, TASK, { providers: [lead], approveTool: async () => ({ approved: true }) });
  return { result, worker, lead };
}

export function describeAdmission(toolResult) {
  if (!toolResult.ok) return `refused by the input schema: ${toolResult.error}`;
  const { admission, executionSucceeded } = toolResult.content;
  if (admission.decision === "fan_out") return `admitted (${admission.reason}); ran ${admission.executedChildIds.join(", ")}; executionSucceeded=${executionSucceeded}`;
  return `${admission.decision} (${admission.reason}); control returns to the lead; nothing ran`;
}

// 5. The script: print both runs, and exit 1 when the delegation did not succeed, so a gate that
//    checks the exit code sees the failure.
export async function main({ worker } = {}) {
  const lead = await runLead(worker !== undefined ? { tool: createSocietyTool({ worker }) } : {});
  const [delegation] = lead.toolResults;
  const { executionSucceeded, completedMemberCount, totalNodes } = delegation?.content ?? {};
  console.log(`delegate_to_society: executionSucceeded=${executionSucceeded} members=${completedMemberCount} nodes=${totalNodes}`);
  console.log(`answer: ${lead.content}`);
  console.log("fan-out admission:");
  const { result } = await runAdmissionDrill();
  result.toolResults.forEach((toolResult, index) => console.log(`  ${PROPOSALS[index][0]}: ${describeAdmission(toolResult)}`));
  if (executionSucceeded !== true) {
    console.error(`delegation failed: ${delegation?.content?.answerConstraint ?? delegation?.error ?? "the lead never called delegate_to_society"}`);
    process.exitCode = 1;
  }
  return { lead, delegation };
}

if (isMain(import.meta.url)) await main();
