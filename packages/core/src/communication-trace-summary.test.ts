import { describe, expect, it } from "vitest";
import { reviewCommunicationTrace, summarizeCommunicationTrace, type TraceEvent, type TraceEventKind, type JsonObject } from "./index.js";

describe("communication trace summary", () => {
  it("summarizes protocol messages, leases, commitments, and society governance", () => {
    const events = [
      event(1, "agent.message.sent", {
        message: {
          from: { id: "agent:planner", agentId: "planner", name: "Planner" },
          to: { id: "agent:researcher", agentId: "researcher", name: "Researcher" },
          intent: "delegation",
          contentSummary: "Collect evidence for the release decision.",
          confidentiality: "internal",
          priority: "high"
        }
      }),
      event(2, "agent.task.delegated", {
        task: {
          from: { id: "agent:planner", agentId: "planner", name: "Planner" },
          to: { id: "agent:researcher", agentId: "researcher", name: "Researcher" },
          objective: "Collect evidence.",
          status: "succeeded"
        }
      }),
      event(3, "agent.context_lease.created", {
        contextLease: {
          issuer: { id: "agent:planner", agentId: "planner", name: "Planner" },
          holder: { id: "agent:researcher", agentId: "researcher", name: "Researcher" },
          refs: [{ kind: "context", id: "ctxv_release" }],
          permissions: ["read", "cite"]
        }
      }),
      event(4, "agent.commitment.updated", {
        commitment: {
          from: { id: "agent:researcher", agentId: "researcher", name: "Researcher" },
          to: { id: "agent:planner", agentId: "planner", name: "Planner" },
          statement: "Evidence is ready for review.",
          status: "fulfilled"
        }
      }),
      event(5, "agent.negotiation.updated", {
        negotiation: {
          from: { id: "agent:planner", agentId: "planner", name: "Planner" },
          to: { id: "agent:researcher", agentId: "researcher", name: "Researcher" },
          kind: "accept",
          taskId: "task_release",
          message: "Accept narrower evidence scope with same deadline."
        }
      }),
      event(6, "agent.society.formed", {
        society: {
          id: "society_release",
          name: "Release Review",
          purpose: "Decide whether the release evidence is sufficient.",
          members: [
            { endpoint: { id: "agent:planner", agentId: "planner", name: "Planner" }, role: "owner" },
            { endpoint: { id: "agent:reviewer", agentId: "reviewer", name: "Reviewer" }, role: "review" }
          ]
        }
      }),
      event(7, "agent.society.deliberation", {
        deliberation: {
          from: { id: "agent:reviewer", agentId: "reviewer", name: "Reviewer" },
          stance: "concern",
          topicId: "release-risk",
          statement: "Need clearer rollback evidence."
        }
      }),
      event(8, "agent.society.decision", {
        decision: {
          id: "decision_release",
          question: "Promote the release?",
          status: "approved",
          rule: "quorum",
          rationale: "Evidence and rollback plan are now present.",
          votes: [
            { voter: { id: "agent:planner", agentId: "planner", name: "Planner" } },
            { voter: { id: "agent:reviewer", agentId: "reviewer", name: "Reviewer" } }
          ]
        }
      })
    ];

    const summary = summarizeCommunicationTrace(events, { limitItems: 4 });

    expect(summary.total).toBe(9);
    expect(summary.counts).toMatchObject({
      messages: 1,
      tasks: 1,
      leases: 1,
      commitments: 1,
      negotiations: 1,
      societies: 1,
      deliberations: 1,
      decisions: 1,
      societyResolutionReceipts: 1,
      readySocietyResolutionReceipts: 0,
      blockedSocietyResolutionReceipts: 1,
      warningSocietyResolutionReceipts: 1
    });
    expect(summary.counts.societyResolutionIssues).toBeGreaterThan(0);
    expect(summary.peers).toEqual(expect.arrayContaining(["Planner", "Researcher", "Reviewer", "Reviewer:review"]));
    expect(summary.edges.find((edge) => edge.id === "Planner->Researcher")).toMatchObject({
      count: 4,
      kinds: ["context", "message", "negotiation", "task"],
      labels: ["accept", "delegation", "read+cite", "succeeded"]
    });
    expect(summary.edges.find((edge) => edge.id === "Researcher->Planner")).toMatchObject({
      count: 1,
      kinds: ["promise"],
      labels: ["fulfilled"]
    });
    expect(summary.items).toHaveLength(4);
    expect(summary.items.map((item) => item.id)).toEqual(expect.arrayContaining(["evt_8", "evt_7", "evt_6"]));
    expect(summary.items.find((item) => item.id === "evt_7")).toMatchObject({ outcome: "warning" });
    expect(summary.items.find((item) => item.id === "evt_8")).toMatchObject({ outcome: "ok" });
    expect(summary.items.find((item) => item.kind === "omega-agent-society-resolution/v0")).toMatchObject({ outcome: "failed" });
  });

  it("returns an empty summary when the trace has no protocol communication", () => {
    const summary = summarizeCommunicationTrace([
      event(1, "run.started", { agentId: "planner" }),
      event(2, "model.requested", { model: "local", turn: 0 })
    ]);

    expect(summary).toMatchObject({
      total: 0,
      peers: [],
      edges: [],
      items: []
    });
  });

  it("reviews communication traces for readiness and repair actions", () => {
    const review = reviewCommunicationTrace([
      event(1, "agent.message.sent", {
        message: {
          from: { id: "agent:planner", agentId: "planner", name: "Planner" },
          to: { id: "agent:researcher", agentId: "researcher", name: "Researcher" },
          intent: "delegation",
          contentSummary: "Collect evidence for release."
        }
      }),
      event(2, "agent.message.sent", {
        message: {
          from: { id: "agent:planner", agentId: "planner", name: "Planner" },
          to: { id: "agent:researcher", agentId: "researcher", name: "Researcher" },
          intent: "delegation",
          contentSummary: "Collect evidence for release."
        }
      })
    ], {
      requireContextLeases: true,
      requireCommitments: true
    });

    expect(review).toMatchObject({
      status: "watch",
      ready: false,
      summary: {
        total: 2,
        counts: expect.objectContaining({ messages: 2, leases: 0, commitments: 0 })
      }
    });
    expect(review.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "protocol_events", status: "pass" }),
      expect.objectContaining({ id: "context_leases", status: "warn" }),
      expect.objectContaining({ id: "commitments", status: "warn" })
    ]));
    expect(review.actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "attach_context_leases", severity: "recommended" }),
      expect.objectContaining({ kind: "capture_commitments", severity: "recommended" })
    ]));
  });

  it("blocks communication review when society-resolution receipts are not closed", () => {
    const review = reviewCommunicationTrace([
      event(1, "agent.society.formed", {
        society: {
          id: "society_release",
          purpose: "Decide whether release governance is complete.",
          policy: { quorum: 2, requireDissentCapture: true },
          members: [
            { endpoint: { id: "agent:planner", agentId: "planner", name: "Planner" }, role: "owner", required: true },
            { endpoint: { id: "agent:reviewer", agentId: "reviewer", name: "Reviewer" }, role: "dissent", required: true }
          ]
        }
      }),
      event(2, "agent.society.deliberation", {
        deliberation: {
          id: "delib_release",
          societyId: "society_release",
          topicId: "release",
          from: { id: "agent:planner", agentId: "planner", name: "Planner" },
          stance: "support",
          statement: "Release looks ready."
        }
      }),
      event(3, "agent.society.decision", {
        decision: {
          id: "decision_release",
          societyId: "society_release",
          topicId: "release",
          question: "Promote?",
          status: "approved",
          rule: "quorum",
          quorum: 2,
          participantCount: 1,
          eligibleCount: 2,
          votes: [
            { voter: { id: "agent:planner", agentId: "planner", name: "Planner" }, stance: "support" }
          ]
        }
      })
    ], { requireGovernance: true });

    expect(review.status).toBe("blocked");
    expect(review.summary.counts).toMatchObject({
      societyResolutionReceipts: 1,
      readySocietyResolutionReceipts: 0,
      blockedSocietyResolutionReceipts: 1
    });
    expect(review.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "society_resolution", status: "fail" })
    ]));
    expect(review.actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "close_society_resolution_receipt", severity: "required" })
    ]));
  });

  it("blocks readiness when no communication protocol events exist", () => {
    const review = reviewCommunicationTrace([
      event(1, "run.started", { agentId: "planner" }),
      event(2, "workflow.finished", { workflowId: "wf_release" })
    ]);

    expect(review.status).toBe("empty");
    expect(review.ready).toBe(false);
    expect(review.score).toBeLessThan(1);
    expect(review.actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "capture_protocol_trace", severity: "required" })
    ]));
  });
});

describe("communication review defaults (cap:599, cap:600)", () => {
  const endpoint = (id: string) => ({ id: `agent:${id}`, agentId: id, name: id });
  const plainTeam = (): TraceEvent[] => [
    event(1, "agent.task.delegated", { task: { from: endpoint("user"), to: endpoint("lead"), objective: "Plan.", status: "succeeded" } }),
    event(2, "agent.context_lease.created", {
      contextLease: { issuer: endpoint("lead"), holder: endpoint("writer"), refs: [{ kind: "context", id: "ctx" }], permissions: ["read"] }
    }),
    event(3, "agent.task.delegated", { task: { from: endpoint("lead"), to: endpoint("writer"), objective: "Write.", status: "succeeded" } }),
    event(4, "agent.message.sent", { message: { from: endpoint("writer"), to: endpoint("lead"), intent: "report", contentSummary: "Done." } })
  ];

  it("reviews a plain delegating team with no commitments or governance as ready by default", () => {
    const review = reviewCommunicationTrace(plainTeam());
    expect(review.summary.peers.length).toBeGreaterThanOrEqual(3);
    expect(review.summary.counts.tasks).toBeGreaterThan(0);
    expect(review.checks.filter((check) => check.status !== "pass").map((check) => check.id)).toEqual([]);
    expect(review.status).toBe("ready");
  });

  it("still asks for commitments and governance when the caller requires them", () => {
    const review = reviewCommunicationTrace(plainTeam(), { requireCommitments: true, requireGovernance: true });
    expect(review.status).toBe("watch");
    expect(review.checks.filter((check) => check.status === "warn").map((check) => check.id)).toEqual(["commitments", "governance"]);
  });

  it("limitItems trims the returned items without changing the verdict", () => {
    const events = Array.from({ length: 30 }, (_, index) =>
      event(index + 1, "agent.message.sent", {
        message: { from: endpoint(index % 2 === 0 ? "a" : "b"), to: endpoint(index % 2 === 0 ? "b" : "a"), intent: "chat", contentSummary: `m${index}` }
      })
    );
    const full = reviewCommunicationTrace(events);
    const limited = reviewCommunicationTrace(events, { limitItems: 5 });
    expect(full.summary.items).toHaveLength(30);
    expect(limited.summary.items).toHaveLength(5);
    expect(limited.summary.items).toEqual(full.summary.items.slice(0, 5));
    expect([limited.status, limited.score, limited.summary.total]).toEqual([full.status, full.score, full.summary.total]);
    expect(limited.checks).toEqual(full.checks);
  });
});

function event(index: number, kind: TraceEventKind, data: JsonObject): TraceEvent {
  return {
    id: `evt_${index}`,
    traceId: "trace_coordination",
    runId: "run_coordination",
    kind,
    timestamp: `2026-01-01T00:00:${String(index).padStart(2, "0")}.000Z`,
    data
  };
}
