/**
 * F-L07-08: a `defineTeam` run under the `governed-deliberation` protocol records what the preset checks,
 * through the same interaction records a society writes (`recordTo`): a team society whose members are the
 * team's agents, one deliberation contribution per agent, a commitment for each handoff, and a decision
 * with quorum from which the society resolution receipt is rebuilt. A clean two-agent team run passes all
 * 16 judges; a team run that records no deliberation fails the judges that read those records.
 */
import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink,
  agent,
  agentStep,
  createOmega,
  decisionStep,
  defineTeam,
  defineWorkflow,
  inputStep,
  outputStep,
  teamProtocol,
  withWorkflowCommunicationOptimizationProfile,
  workflowEdge,
  type OmegaTeamProtocolInput,
  type TraceEvent
} from "./index.js";

async function judgeTeam(protocol: OmegaTeamProtocolInput | undefined, options: { failWriter?: boolean } = {}) {
  const planner = agent({ id: "planner", name: "Planner", instructions: "Plan.", tools: [] });
  const writer = agent({
    id: "writer",
    name: "Writer",
    instructions: "Write.",
    tools: [],
    ...(options.failWriter === true ? { model: "broken" } : {})
  });
  const trace = new InMemoryTraceSink();
  const app = createOmega({
    agents: [planner, writer],
    trace,
    ...(options.failWriter === true
      ? { providers: [{ id: "broken", supports: ["text"] as const, generate: async () => { throw new Error("writer model down"); } }] }
      : {})
  });
  const team = defineTeam({ name: "Changelog team", agents: [planner, writer], ...(protocol !== undefined ? { protocol } : {}) });
  const suite = withWorkflowCommunicationOptimizationProfile(
    { id: "team-protocol", cases: [{ id: "changelog", input: "Write the 2.4.0 entry." }] },
    teamProtocol("governed-deliberation")
  );
  const result = await app.evaluateWorkflow(team, suite);
  const judges = result.caseResults[0]!.judgeResults;
  const failed = judges.filter((judge) => !judge.passed).map((judge) => judge.id.split(".").slice(1).join("."));
  return { judges, failed, events: trace.events };
}

describe("governed-deliberation on a defineTeam run", () => {
  it("governed-deliberation passes a clean team run: 16 of 16 judges", async () => {
    const { judges, failed } = await judgeTeam("governed-deliberation");
    expect(judges).toHaveLength(16);
    expect(failed).toEqual([]);
  });

  it("the run records a team society, a contribution per agent, a commitment per handoff and a quorum decision", async () => {
    const { events } = await judgeTeam("governed-deliberation");
    const formed = events.filter((event) => event.kind === "agent.society.formed");
    expect(formed).toHaveLength(1);
    const society = formed[0]!.data.society as { id: string; purpose: string; members: { endpoint: { id: string }; role: string; required: boolean }[]; policy: Record<string, unknown> };
    expect(society.members.map((member) => [member.endpoint.id, member.role, member.required])).toEqual([
      ["agent:planner", "owner", true],
      ["agent:writer", "reviewer", true]
    ]);
    expect(society.policy).toMatchObject({ decisionRule: "unanimous", quorum: 2, requireDissentCapture: true });
    const contributions = events.filter((event) => event.kind === "agent.society.deliberation")
      .map((event) => event.data.deliberation as { from: { id: string }; stance: string; evidenceRefs: string[] });
    expect(contributions.map((c) => [c.from.id, c.stance])).toEqual([["agent:planner", "support"], ["agent:writer", "support"]]);
    for (const contribution of contributions) expect(contribution.evidenceRefs.length).toBeGreaterThan(0);
    const commitments = events.filter((event) => event.kind === "agent.commitment.updated")
      .map((event) => event.data.commitment as { from: { id: string }; to: { id: string }; status: string; evidenceRefs: string[] });
    expect(commitments.map((c) => [c.from.id, c.to.id, c.status])).toEqual([
      ["agent:planner", "workflow:input", "fulfilled"],
      ["agent:writer", "agent:planner", "fulfilled"]
    ]);
    const decisions = events.filter((event) => event.kind === "agent.society.decision")
      .map((event) => event.data.decision as { status: string; quorum: number; participantCount: number; rationale: string; evidenceRefs: string[] });
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({ status: "approved", outcome: "accepted", quorum: 2, participantCount: 2 });
    expect(decisions[0]!.rationale).toBe("Every agent step succeeded (2/2); each member supported the result.");
  });

  it("a team run that records no deliberation fails the judges that need its records", async () => {
    // The default protocol of a two-agent team is handoff-review: the run records handoffs, no society.
    const { judges, failed } = await judgeTeam(undefined);
    expect(judges).toHaveLength(16);
    expect(failed).toEqual(["commitments", "society_membership", "deliberation", "society_quorum", "society_resolution"]);
  });

  it("a governed team run whose writer fails records its block and no decision", async () => {
    const { failed, events } = await judgeTeam("governed-deliberation", { failWriter: true });
    const stances = events.filter((event) => event.kind === "agent.society.deliberation")
      .map((event) => (event.data.deliberation as { from: { id: string }; stance: string }));
    expect(stances.map((c) => [c.from.id, c.stance])).toEqual([["agent:planner", "support"], ["agent:writer", "block"]]);
    expect(events.filter((event) => event.kind === "agent.society.decision")).toEqual([]);
    expect(failed).toEqual(expect.arrayContaining(["society_quorum", "society_resolution", "dissent_capture"]));
  });
});

/**
 * A governed workflow that routes: triage, a decision step, then billing on the `billing` branch or general
 * as the fallback. On a billing ticket general never runs, so the decision must not carry a vote from it,
 * each vote must cite its own voter's contribution, and the quorum of every agent is not met: fewer
 * participants than the quorum is never `approved` (lead ruling 174a).
 */
async function routedRun(order: "billing-first" | "general-first") {
  const triage = agent({ id: "triage", name: "Triage", instructions: "Triage.", tools: [] });
  const billing = agent({ id: "billing", name: "Billing", instructions: "Billing.", tools: [] });
  const general = agent({ id: "general", name: "General", instructions: "General.", tools: [] });
  const trace = new InMemoryTraceSink();
  const app = createOmega({ agents: [triage, billing, general], trace });
  const branches = [agentStep("billing", billing), agentStep("general", general)];
  const workflow = defineWorkflow({
    name: "Support desk",
    protocol: "governed-deliberation",
    outputNodeId: "final",
    steps: [
      inputStep(),
      agentStep("triage", triage),
      decisionStep("route", { input: { category: "{{input.category}}" } }),
      ...(order === "billing-first" ? branches : [...branches].reverse()),
      outputStep("final")
    ],
    edges: [
      workflowEdge("input", "triage"),
      workflowEdge("triage", "route"),
      workflowEdge("route", "billing", { kind: "branch", condition: { path: "output.category", equals: "billing" } }),
      workflowEdge("route", "general", { kind: "fallback" }),
      workflowEdge("billing", "final"),
      workflowEdge("general", "final")
    ]
  });
  const suite = withWorkflowCommunicationOptimizationProfile(
    { id: "routed", cases: [{ id: "refund", input: { category: "billing", text: "Refund my order." } }] },
    teamProtocol("governed-deliberation")
  );
  const result = await app.evaluateWorkflow(workflow, suite);
  const failed = result.caseResults[0]!.judgeResults.filter((judge) => !judge.passed).map((judge) => judge.id.split(".").slice(1).join("."));
  const contributions = trace.events.filter((event) => event.kind === "agent.society.deliberation")
    .map((event) => event.data.deliberation as { id: string; from: { id: string }; stance: string });
  const decisions = trace.events.filter((event) => event.kind === "agent.society.decision")
    .map((event) => event.data.decision as {
      status: string; outcome: string; rationale: string; quorum: number; participantCount: number; eligibleCount: number; evidenceRefs: string[];
      votes: { voter: { id: string }; stance: string; evidenceRefs: string[] }[];
    });
  return { failed, contributions, decisions };
}

describe("governed-deliberation on a workflow whose branch skips an agent", () => {
  for (const order of ["billing-first", "general-first"] as const) {
    it(`records votes only from the agents that ran, each citing its own contribution (${order})`, async () => {
      const { contributions, decisions } = await routedRun(order);
      expect(contributions.map((c) => [c.from.id, c.stance])).toEqual([["agent:triage", "support"], ["agent:billing", "support"]]);
      expect(decisions).toHaveLength(1);
      const decision = decisions[0]!;
      expect(decision.votes.map((vote) => vote.voter.id)).toEqual(["agent:triage", "agent:billing"]);
      for (const vote of decision.votes) {
        const own = contributions.find((c) => c.from.id === vote.voter.id)!;
        expect(vote.evidenceRefs).toEqual([own.id]);
      }
      expect(decision).toMatchObject({ quorum: 3, participantCount: 2, eligibleCount: 3 });
      expect(decision.evidenceRefs.some((ref) => ref.endsWith("/general"))).toBe(false);
    });

    it(`fewer participants than the quorum is never approved: the decision is no quorum, with the counted participants (${order})`, async () => {
      const { decisions } = await routedRun(order);
      expect(decisions).toHaveLength(1);
      expect(decisions[0]).toMatchObject({ status: "deferred", outcome: "no_quorum", quorum: 3, participantCount: 2, eligibleCount: 3 });
      expect(decisions[0]!.rationale).toBe(
        "No quorum: 2 of 3 agents took part (Triage, Billing), below the quorum of 3; General did not run, so the output of Support desk is not approved."
      );
    });
  }

  it("the quorum and resolution checks fail: no approved decision, and the society receipt is not ready", async () => {
    const { failed } = await routedRun("billing-first");
    // The two handoff checks fail because a decision step sits between the agents (no agent hands to an agent).
    expect(failed).toEqual(["message.handoff", "handoff_integrity", "society_quorum", "society_resolution"]);
  });
});

/**
 * A governed team released through a framework bundle is judged by the bundle's own workflow suite, whose
 * efficiency judge counts the society records against a communication-event budget. Without room for those
 * records, every governed team of two or more agents failed that judge and its release waited.
 */
describe("a governed team passes its framework bundle's workflow suite", () => {
  for (const size of [2, 3, 4]) {
    it(`${size} agents: every judge of the bundle suite passes, the efficiency budget included`, async () => {
      const agents = ["triage", "support", "review", "audit"].slice(0, size)
        .map((id) => agent({ id, name: id, instructions: `${id}.`, tools: [] }));
      const trace = new InMemoryTraceSink();
      const app = createOmega({ agents, trace });
      const team = defineTeam({ name: `Desk ${size}`, agents, protocol: "governed-deliberation" });
      const { bundle } = await app.prepareFramework({ name: "Desk", workflows: [team] });
      const suite = bundle.workflowEvalSuites[0]!;
      // The budget a team of this size had (4 per edge, size + 1 edges) plus its records: the society, the
      // decision, a contribution per agent and a commitment per edge into an agent.
      const budget = suite.judges!.find((judge) => judge.id === "agent-communication-efficiency")!.params;
      expect(budget).toMatchObject({ maxCommunicationEvents: 4 * (size + 1) + 2 + 2 * size });
      const result = await app.evaluateWorkflow(bundle.workflows[0]!, { ...suite, cases: [{ id: "refund", input: "Refund my order." }] });
      const judges = result.caseResults[0]!.judgeResults;
      expect(judges.map((judge) => judge.id)).toContain("agent-communication-efficiency");
      expect(judges.filter((judge) => !judge.passed).map((judge) => judge.id)).toEqual([]);
      const efficiency = judges.find((judge) => judge.id === "agent-communication-efficiency")!;
      // 2 + one contribution per agent + one commitment per edge into an agent (size of them).
      expect(efficiency.metadata).toMatchObject({ governanceEvents: size + 2, commitments: size });
    });
  }

  it("governed-deliberation given by the bundle alone, to a team defined under handoff-review, records nothing: five checks fail", async () => {
    const agents = ["triage", "support"].map((id) => agent({ id, name: id, instructions: `${id}.`, tools: [] }));
    const trace = new InMemoryTraceSink();
    const app = createOmega({ agents, trace });
    const team = defineTeam({ name: "Review Team", agents });
    const { bundle } = await app.prepareFramework({ name: "Desk", workflows: [team], workflowCommunicationProfiles: { "review-team": "governed-deliberation" } });
    const suite = bundle.workflowEvalSuites[0]!;
    const result = await app.evaluateWorkflow(bundle.workflows[0]!, { ...suite, cases: [{ id: "refund", input: "Refund my order." }] });
    const failed = result.caseResults[0]!.judgeResults.filter((judge) => !judge.passed).map((judge) => judge.id);
    expect(failed).toEqual(["commitments", "society_membership", "deliberation", "society_quorum", "society_resolution"].map((id) => `review-team-team-protocol.${id}`));
    expect(trace.events.filter((event) => event.kind.startsWith("agent.society."))).toEqual([]);
  });

  it("a team that records no society keeps the budget it had", async () => {
    const agents = ["triage", "support"].map((id) => agent({ id, name: id, instructions: `${id}.`, tools: [] }));
    const app = createOmega({ agents, trace: new InMemoryTraceSink() });
    const { bundle } = await app.prepareFramework({ name: "Desk", workflows: [defineTeam({ name: "Desk", agents })] });
    const efficiency = bundle.workflowEvalSuites[0]!.judges!.find((judge) => judge.id === "agent-communication-efficiency")!;
    expect(efficiency.params).toMatchObject({ maxCommunicationEvents: 12 });
  });
});

/**
 * SOC-B verify LOW-4: the runner writes a failed governed run's records in its catch block. A trace sink that
 * refuses them must not replace the run's own error: the run still returns failed with the step's error, and
 * its `workflow.failed` record names the write that was refused.
 */
describe("a trace sink that refuses the society records does not hide why a governed run failed", () => {
  it("the run returns its own error, and workflow.failed names the refused write", async () => {
    class RefusingSink extends InMemoryTraceSink {
      override record(event: TraceEvent): void {
        if (event.kind.startsWith("agent.society.")) throw new Error(`trace store refused ${event.kind}`);
        super.record(event);
      }
    }
    const planner = agent({ id: "planner", name: "Planner", instructions: "Plan.", tools: [] });
    const writer = agent({ id: "writer", name: "Writer", instructions: "Write.", tools: [], model: "broken" });
    const trace = new RefusingSink();
    const app = createOmega({
      agents: [planner, writer],
      trace,
      providers: [{ id: "broken", supports: ["text"] as const, generate: async () => { throw new Error("writer model down"); } }]
    });
    const team = defineTeam({ name: "Changelog team", agents: [planner, writer], protocol: "governed-deliberation" });
    const run = await app.runWorkflow(team, "Write the 2.4.0 entry.");
    expect(run.status).toBe("failed");
    expect(run.steps.map((step) => [step.nodeId, step.status])).toEqual([["input", "succeeded"], ["agent_1_planner", "succeeded"], ["agent_2_writer", "failed"]]);
    expect(run.output).toEqual({ error: "writer model down" });
    const failed = trace.events.filter((event) => event.kind === "workflow.failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]!.data).toEqual({ workflowId: "changelog-team", error: "writer model down", deliberationRecordError: "trace store refused agent.society.formed" });
  });
});
