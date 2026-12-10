import { describe, expect, it } from "vitest";
import {
  createAgentCommitment,
  createAgentDeliberationContribution,
  createAgentEndpoint,
  createAgentInteractionEvent,
  createAgentSociety,
  createAgentSocietyDecision,
  createAgentSocietySessionPlan,
  createAgentSocietySessionReceiptsFromTrace,
  createAgentSocietySessionReceipt,
  createAgentTask,
  createContextLease,
  isAgentSocietySessionReceipt,
  type InteractionTrace
} from "./index.js";

describe("agent society session protocol", () => {
  it("derives society resolution receipts directly from an interaction trace", () => {
    const planner = createAgentEndpoint({ id: "agent:planner", kind: "agent", agentId: "planner", name: "Planner" });
    const critic = createAgentEndpoint({ id: "agent:critic", kind: "agent", agentId: "critic", name: "Critic" });
    const remote = createAgentEndpoint({
      id: "agent:remote-researcher",
      kind: "remote_agent",
      agentId: "remote-researcher",
      name: "Remote Researcher",
      transports: ["a2a"],
      metadata: { a2aTrustEvidenceRefs: ["trust:remote-ready"] }
    });
    const society = createAgentSociety({
      id: "society:release-council",
      purpose: "Resolve release readiness with dissent and peer-trust evidence.",
      members: [
        { endpoint: planner, role: "owner", required: true },
        { endpoint: critic, role: "critic", required: true },
        { endpoint: remote, role: "remote researcher" }
      ],
      policy: { decisionRule: "quorum", quorum: 2, requireDissentCapture: true },
      createdAt: "2026-05-30T00:00:00.000Z"
    });
    const concern = createAgentDeliberationContribution({
      id: "delib:critic",
      societyId: society.id,
      topicId: "release:auto",
      from: critic,
      stance: "concern",
      statement: "Attach A2A trust evidence before approval.",
      evidenceRefs: ["trust:remote-ready"]
    });
    const decision = createAgentSocietyDecision({
      id: "decision:auto",
      societyId: society.id,
      topicId: "release:auto",
      question: "Approve the release?",
      status: "approved",
      rule: "quorum",
      rationale: "Required members participated, dissent was captured, and peer trust evidence is attached.",
      quorum: 2,
      participantCount: 3,
      eligibleCount: 3,
      dissentRefs: [concern.id],
      evidenceRefs: ["trust:remote-ready", concern.id],
      votes: [
        { voter: planner, stance: "support" },
        { voter: critic, stance: "concern", evidenceRefs: [concern.id] },
        { voter: remote, stance: "support", evidenceRefs: ["trust:remote-ready"] }
      ],
      metadata: { protocolEvolutionRefs: ["protocol:release-council-v2"] }
    });
    const trace: InteractionTrace = {
      id: "trace:auto-society",
      endpoints: [planner, critic, remote],
      startedAt: "2026-05-30T00:00:00.000Z",
      events: [
        createAgentInteractionEvent("agent.society.formed", { id: "evt:society", society, timestamp: "2026-05-30T00:00:01.000Z" }),
        createAgentInteractionEvent("agent.society.deliberation", { id: "evt:concern", deliberation: concern, timestamp: "2026-05-30T00:00:02.000Z" }),
        createAgentInteractionEvent("agent.society.decision", { id: "evt:decision", decision, timestamp: "2026-05-30T00:00:03.000Z" })
      ]
    };

    const bundle = createAgentSocietySessionReceiptsFromTrace({
      trace,
      generatedAt: "2026-05-30T00:00:04.000Z",
      now: "2026-05-30T00:00:04.000Z"
    });

    expect(bundle).toMatchObject({
      traceId: trace.id,
      readyCount: 1,
      blockedCount: 0,
      issueCount: 0,
      nextActions: []
    });
    expect(bundle.receipts).toHaveLength(1);
    expect(bundle.receipts[0]).toMatchObject({
      status: "ready",
      societyId: society.id,
      topicId: "release:auto",
      question: "Approve the release?",
      evidenceRefs: { remotePeerTrust: ["trust:remote-ready"] },
      metrics: {
        remotePeerCount: 1,
        remotePeerTrustEvidenceCount: 1,
        capturedDissentCount: 1
      }
    });
    expect(bundle.receipts[0]?.planId).toMatch(/^agent-society-session-/);
  });

  it("creates a ready governance receipt with quorum, dissent, commitments, leases, and A2A trust evidence", () => {
    const planner = createAgentEndpoint({ id: "agent:planner", kind: "agent", agentId: "planner", name: "Planner" });
    const critic = createAgentEndpoint({ id: "agent:critic", kind: "agent", agentId: "critic", name: "Critic" });
    const remote = createAgentEndpoint({
      id: "agent:remote-researcher",
      kind: "remote_agent",
      agentId: "remote-researcher",
      name: "Remote Researcher",
      transports: ["a2a", "https"]
    });
    const society = createAgentSociety({
      id: "society:release-council",
      purpose: "Govern release decisions with evidence, dissent, and peer trust.",
      members: [
        { endpoint: planner, role: "owner", required: true, authority: ["approve"] },
        { endpoint: critic, role: "dissent", required: true, duties: ["surface risks"] },
        { endpoint: remote, role: "researcher" }
      ],
      policy: {
        decisionRule: "quorum",
        quorum: 2,
        requireDissentCapture: true
      },
      createdAt: "2026-05-30T00:00:00.000Z"
    });
    const plan = createAgentSocietySessionPlan({
      society,
      topicId: "release:2026-05-30",
      question: "Can this agent team ship?",
      objective: "Resolve release readiness through a governed multi-agent session.",
      initiator: planner,
      createdAt: "2026-05-30T00:00:01.000Z",
      expectedEvidenceRefs: ["release-scorecard"],
      remotePeerTrustEvidenceRefs: {
        [remote.id]: ["a2a-trust-dispatch-ready"]
      }
    });
    const lease = createContextLease({
      id: "lease:release-context",
      issuer: planner,
      holder: remote,
      refs: [{ kind: "context", id: "ctx:release" }],
      permissions: ["read", "cite"],
      metadata: { societySessionPlanId: plan.planId }
    });
    const task = createAgentTask({
      id: "task:remote-research",
      from: planner,
      to: remote,
      objective: "Verify external peer evidence.",
      status: "succeeded",
      expectedEvidence: ["a2a-trust-dispatch-ready", "research-brief"],
      contextLeaseIds: [lease.id],
      metadata: { societySessionPlanId: plan.planId }
    });
    const commitment = createAgentCommitment({
      id: "commitment:remote-research",
      taskId: task.id,
      from: remote,
      to: planner,
      statement: "I will provide peer trust and research evidence before the decision.",
      status: "fulfilled",
      evidenceRefs: ["a2a-trust-dispatch-ready", "research-brief"],
      metadata: { societySessionPlanId: plan.planId }
    });
    const plannerView = createAgentDeliberationContribution({
      id: "delib:planner",
      societyId: society.id,
      topicId: plan.topicId,
      from: planner,
      stance: "support",
      statement: "Release evidence is complete.",
      evidenceRefs: ["release-scorecard"]
    });
    const criticDissent = createAgentDeliberationContribution({
      id: "delib:critic",
      societyId: society.id,
      topicId: plan.topicId,
      from: critic,
      stance: "concern",
      statement: "Peer trust evidence must be attached before release.",
      evidenceRefs: ["a2a-trust-dispatch-ready"]
    });
    const decision = createAgentSocietyDecision({
      id: "decision:release",
      societyId: society.id,
      topicId: plan.topicId,
      question: plan.question,
      status: "approved",
      rule: "quorum",
      outcome: "Approve with trust evidence attached.",
      rationale: "Quorum was met, dissent was captured, and A2A trust evidence is attached.",
      quorum: 2,
      participantCount: 3,
      eligibleCount: 3,
      dissentRefs: [criticDissent.id],
      evidenceRefs: ["release-scorecard", "a2a-trust-dispatch-ready", criticDissent.id],
      votes: [
        { voter: planner, stance: "support", rationale: "Core gates pass." },
        { voter: critic, stance: "concern", rationale: "Trust evidence is required.", evidenceRefs: [criticDissent.id] },
        { voter: remote, stance: "support", rationale: "Peer evidence is attached." }
      ],
      metadata: {
        learningRefs: ["memory:peer-trust-ritual"],
        policyRefs: ["policy:a2a-peer-trust"]
      }
    });
    const trace: InteractionTrace = {
      id: "trace:society-ready",
      endpoints: [planner, critic, remote],
      startedAt: "2026-05-30T00:00:02.000Z",
      events: [
        createAgentInteractionEvent("agent.society.formed", { id: "evt:society", society, timestamp: "2026-05-30T00:00:02.000Z" }),
        createAgentInteractionEvent("agent.context_lease.created", { id: "evt:lease", contextLease: lease, timestamp: "2026-05-30T00:00:03.000Z" }),
        createAgentInteractionEvent("agent.task.completed", { id: "evt:task", task, timestamp: "2026-05-30T00:00:04.000Z" }),
        createAgentInteractionEvent("agent.commitment.updated", { id: "evt:commitment", commitment, timestamp: "2026-05-30T00:00:05.000Z" }),
        createAgentInteractionEvent("agent.society.deliberation", { id: "evt:planner", deliberation: plannerView, timestamp: "2026-05-30T00:00:06.000Z" }),
        createAgentInteractionEvent("agent.society.deliberation", { id: "evt:critic", deliberation: criticDissent, timestamp: "2026-05-30T00:00:07.000Z" }),
        createAgentInteractionEvent("agent.society.decision", { id: "evt:decision", decision, timestamp: "2026-05-30T00:00:08.000Z" })
      ]
    };

    const receipt = createAgentSocietySessionReceipt({
      plan,
      trace,
      generatedAt: "2026-05-30T00:00:09.000Z",
      now: "2026-05-30T00:00:09.000Z"
    });

    expect(receipt).toMatchObject({
      protocol: "omega-agent-society-resolution/v0",
      status: "ready",
      planId: plan.planId,
      traceId: trace.id,
      decisionStatus: "approved",
      metrics: {
        requiredPresentCount: 2,
        dissentCount: 1,
        capturedDissentCount: 1,
        quorumObserved: 3,
        quorumRequired: 2,
        remotePeerCount: 1,
        remotePeerTrustEvidenceCount: 1
      },
      evidenceRefs: {
        remotePeerTrust: ["a2a-trust-dispatch-ready"]
      },
      nextActions: []
    });
    expect(receipt.gates.map((gate) => gate.status)).not.toContain("blocked");
    expect(receipt.gates.find((gate) => gate.phase === "reconcile")).toMatchObject({
      status: "passed",
      evidenceRefs: expect.arrayContaining(["a2a-trust-dispatch-ready", "evt:decision"])
    });
    expect(isAgentSocietySessionReceipt(receipt)).toBe(true);
  });

  it("blocks weak society resolutions before release evidence can trust them", () => {
    const planner = createAgentEndpoint({ id: "agent:planner", kind: "agent", agentId: "planner" });
    const critic = createAgentEndpoint({ id: "agent:critic", kind: "agent", agentId: "critic" });
    const reviewer = createAgentEndpoint({ id: "agent:reviewer", kind: "human", name: "Reviewer" });
    const remote = createAgentEndpoint({
      id: "agent:remote-researcher",
      kind: "remote_agent",
      agentId: "remote-researcher",
      transports: ["a2a"]
    });
    const society = createAgentSociety({
      id: "society:release-council",
      purpose: "Govern release decisions with dissent and trust.",
      members: [
        { endpoint: planner, role: "owner", required: true },
        { endpoint: critic, role: "dissent", required: true },
        { endpoint: reviewer, role: "reviewer", required: true },
        { endpoint: remote, role: "researcher" }
      ],
      policy: {
        decisionRule: "quorum",
        quorum: 3,
        requireDissentCapture: true
      }
    });
    const plan = createAgentSocietySessionPlan({
      society,
      topicId: "release:blocked",
      question: "Can this ship?",
      objective: "Find whether the decision is ready."
    });
    const dissent = createAgentDeliberationContribution({
      id: "delib:critic",
      societyId: society.id,
      topicId: plan.topicId,
      from: critic,
      stance: "block",
      statement: "The peer trust evidence is missing."
    });
    const task = createAgentTask({
      id: "task:remote-research",
      from: planner,
      to: remote,
      objective: "Verify remote evidence.",
      status: "succeeded",
      metadata: { societySessionPlanId: plan.planId }
    });
    const commitment = createAgentCommitment({
      id: "commitment:remote-research",
      taskId: task.id,
      from: remote,
      to: planner,
      statement: "I am still gathering evidence.",
      status: "active",
      metadata: { societySessionPlanId: plan.planId }
    });
    const decision = createAgentSocietyDecision({
      id: "decision:blocked",
      societyId: society.id,
      topicId: plan.topicId,
      question: plan.question,
      status: "approved",
      rule: "quorum",
      quorum: 3,
      participantCount: 2,
      eligibleCount: 4,
      votes: [
        { voter: planner, stance: "support" },
        { voter: remote, stance: "support" }
      ]
    });
    const trace: InteractionTrace = {
      id: "trace:society-blocked",
      endpoints: [planner, critic, reviewer, remote],
      startedAt: "2026-05-30T00:00:00.000Z",
      events: [
        createAgentInteractionEvent("agent.society.formed", { id: "evt:society", society }),
        createAgentInteractionEvent("agent.task.completed", { id: "evt:task", task }),
        createAgentInteractionEvent("agent.commitment.updated", { id: "evt:commitment", commitment }),
        createAgentInteractionEvent("agent.society.deliberation", { id: "evt:dissent", deliberation: dissent }),
        createAgentInteractionEvent("agent.society.decision", { id: "evt:decision", decision })
      ]
    };

    const receipt = createAgentSocietySessionReceipt({
      plan,
      trace,
      generatedAt: "2026-05-30T00:00:09.000Z",
      now: "2026-05-30T00:00:09.000Z"
    });

    expect(receipt.status).toBe("blocked");
    expect(receipt.issues.map((issue) => issue.code)).toEqual(expect.arrayContaining([
      "required_member_absent",
      "quorum_not_met",
      "dissent_not_captured",
      "commitment_open",
      "remote_peer_trust_evidence_missing",
      "missing_reconciliation_evidence",
      "missing_consolidation_plan"
    ]));
    expect(receipt.gates.filter((gate) => gate.status === "blocked").map((gate) => gate.phase)).toEqual(expect.arrayContaining([
      "deliberate",
      "dissent",
      "decide",
      "commit",
      "reconcile"
    ]));
    expect(receipt.nextActions).toEqual(expect.arrayContaining([
      "rerun_society_deliberation_with_required_members",
      "restore_quorum_and_record_decision",
      "capture_dissent_before_resolution",
      "reconcile_agent_commitments_with_evidence",
      "attach_a2a_peer_trust_evidence_refs",
      "create_memory_learning_or_protocol_consolidation_refs"
    ]));
  });
});
