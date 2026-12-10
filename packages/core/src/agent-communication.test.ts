import { describe, expect, it } from "vitest";
import {
  agentCommitmentToJson,
  agentDeliberationContributionToJson,
  agentMessageToJson,
  agentSocietyDecisionToJson,
  agentSocietyToJson,
  agentTaskToJson,
  createAgentEndpointFromA2aAgentCard,
  createAgentEndpointFromRealtimeTransport,
  createAgentMessageFromA2aMessage,
  createAgentMessageFromRealtimeEvent,
  createInteractionTraceFromA2aTask,
  createInteractionTraceFromRealtimeEvents,
  createAgentCommitment,
  createAgentDeliberationContribution,
  createAgentEndpoint,
  createAgentMessage,
  createAgentSociety,
  createAgentSocietyDecision,
  createAgentTask,
  createContextLease,
  createRealtimeRoomTransportDescriptor,
  contextLeaseToJson
} from "./index.js";
import type { RealtimeEvent } from "./index.js";

describe("Omega Agent Interaction Protocol", () => {
  it("creates portable endpoints, messages, tasks, commitments, and context leases", () => {
    const planner = createAgentEndpoint({
      id: "agent:planner",
      kind: "agent",
      agentId: "planner",
      name: "Planner",
      modalities: ["text", "event"],
      capabilities: ["routing", "budgeting"],
      trustDomain: "workspace"
    });
    const researcher = createAgentEndpoint({
      id: "agent:researcher",
      kind: "agent",
      agentId: "researcher",
      name: "Researcher",
      modalities: ["text", "file"],
      capabilities: ["search", "citation"]
    });
    const lease = createContextLease({
      id: "lease_research_context",
      issuer: planner,
      holder: researcher,
      refs: [{ kind: "context", id: "ctxv_1" }],
      permissions: ["read", "cite"],
      scope: "workflow:research"
    });
    const task = createAgentTask({
      id: "task_research",
      from: planner,
      to: researcher,
      objective: "Find cited evidence for the release plan.",
      status: "accepted",
      successCriteria: ["At least two cited sources"],
      allowedTools: ["search_docs"],
      contextLeaseIds: [lease.id],
      budget: { maxDurationMs: 30_000, maxToolCalls: 4 }
    });
    const message = createAgentMessage({
      id: "msg_research",
      conversationId: "workflow_run_1",
      taskId: task.id,
      from: planner,
      to: researcher,
      intent: "delegation",
      content: "Use lease_research_context and return cited evidence.",
      contextRefs: [lease.id],
      priority: "high",
      confidentiality: "internal"
    });
    const commitment = createAgentCommitment({
      id: "commit_research",
      taskId: task.id,
      from: researcher,
      to: planner,
      statement: "I will return cited evidence before the review step.",
      status: "active",
      confidence: 0.82,
      evidenceRefs: ["trace_research"]
    });

    expect(agentTaskToJson(task)).toMatchObject({
      id: "task_research",
      from: { id: "agent:planner", kind: "agent", agentId: "planner" },
      to: { id: "agent:researcher", kind: "agent", agentId: "researcher" },
      contextLeaseIds: ["lease_research_context"],
      budget: { maxDurationMs: 30000, maxToolCalls: 4 }
    });
    expect(agentMessageToJson(message)).toMatchObject({
      intent: "delegation",
      contentSummary: "Use lease_research_context and return cited evidence.",
      contextRefs: ["lease_research_context"]
    });
    expect(agentCommitmentToJson(commitment)).toMatchObject({
      taskId: "task_research",
      status: "active",
      confidence: 0.82
    });
    expect(contextLeaseToJson(lease)).toMatchObject({
      refs: [{ kind: "context", id: "ctxv_1" }],
      permissions: ["read", "cite"]
    });
  });

  it("creates agent society, deliberation, and decision records for multi-party governance", () => {
    const planner = createAgentEndpoint({
      id: "agent:planner",
      kind: "agent",
      agentId: "planner",
      name: "Planner"
    });
    const critic = createAgentEndpoint({
      id: "agent:critic",
      kind: "agent",
      agentId: "critic",
      name: "Critic"
    });
    const reviewer = createAgentEndpoint({
      id: "agent:reviewer",
      kind: "agent",
      agentId: "reviewer",
      name: "Reviewer"
    });
    const society = createAgentSociety({
      id: "society_release_council",
      name: "Release Council",
      purpose: "Deliberate release risk before promotion.",
      members: [
        { endpoint: planner, role: "owner", duties: ["frame decision"], authority: ["approve"], required: true },
        { endpoint: critic, role: "dissent", duties: ["surface risks"], required: true },
        { endpoint: reviewer, role: "reviewer", duties: ["verify evidence"] }
      ],
      policy: {
        decisionRule: "quorum",
        quorum: 2,
        requireDissentCapture: true,
        escalationEndpoint: reviewer
      },
      createdAt: "2026-05-24T00:00:00.000Z"
    });
    const dissent = createAgentDeliberationContribution({
      id: "delib_risk",
      societyId: society.id,
      topicId: "release_1",
      from: critic,
      stance: "concern",
      statement: "The release needs rollback evidence before promotion.",
      evidenceRefs: ["trace_release"],
      timestamp: "2026-05-24T00:01:00.000Z"
    });
    const decision = createAgentSocietyDecision({
      id: "decision_release_1",
      societyId: society.id,
      topicId: "release_1",
      question: "Promote the release?",
      status: "approved",
      rule: "quorum",
      outcome: "Approve with rollback evidence attached.",
      rationale: "Quorum reached and dissent was captured in the decision.",
      quorum: 2,
      participantCount: 3,
      eligibleCount: 3,
      dissentRefs: [dissent.id],
      evidenceRefs: ["trace_release", dissent.id],
      votes: [
        { voter: planner, stance: "support", rationale: "Gates passed." },
        { voter: critic, stance: "concern", rationale: "Needs rollback evidence.", evidenceRefs: [dissent.id] },
        { voter: reviewer, stance: "support", rationale: "Rollback evidence is present." }
      ],
      timestamp: "2026-05-24T00:02:00.000Z"
    });

    expect(agentSocietyToJson(society)).toMatchObject({
      id: "society_release_council",
      policy: { decisionRule: "quorum", quorum: 2, requireDissentCapture: true }
    });
    expect(agentSocietyToJson(society).members).toEqual(expect.arrayContaining([
        expect.objectContaining({ role: "owner", endpoint: expect.objectContaining({ id: "agent:planner", agentId: "planner" }) }),
        expect.objectContaining({ role: "dissent", required: true })
    ]));
    expect(agentDeliberationContributionToJson(dissent)).toMatchObject({
      societyId: "society_release_council",
      stance: "concern",
      evidenceRefs: ["trace_release"]
    });
    expect(agentSocietyDecisionToJson(decision)).toMatchObject({
      status: "approved",
      rule: "quorum",
      participantCount: 3,
      dissentRefs: ["delib_risk"],
      votes: expect.arrayContaining([expect.objectContaining({ stance: "concern" })])
    });
  });

  it("maps A2A agent cards, messages, and tasks into Omega interaction artifacts", () => {
    const local = createAgentEndpoint({
      id: "agent:planner",
      kind: "agent",
      agentId: "planner",
      name: "Planner"
    });
    const card = {
      name: "Remote Researcher",
      url: "https://research.example/a2a",
      version: "1.2.3",
      protocolVersion: "0.3",
      capabilities: { streaming: true, pushNotifications: true },
      defaultInputModes: ["text/plain", "image/png"],
      defaultOutputModes: ["application/json", "application/pdf"],
      skills: [
        {
          id: "cited_research",
          name: "Cited Research",
          tags: ["citations", "web"],
          inputModes: ["text/plain"],
          outputModes: ["application/pdf"]
        }
      ],
      securitySchemes: {
        oauth: { type: "oauth2", scopes: ["tasks:write", "tasks:read"] }
      }
    };
    const remote = createAgentEndpointFromA2aAgentCard(card, {
      cardUrl: "https://research.example/.well-known/agent-card.json",
      trustDomain: "external"
    });
    const request = {
      messageId: "a2a_msg_request",
      role: "user",
      contextId: "ctx_research",
      taskId: "a2a_task_research",
      parts: [
        { kind: "text", text: "Find cited evidence for the launch plan." },
        { kind: "data", data: { priority: "high" } },
        { kind: "file", file: { uri: "https://files.example/brief.png", mimeType: "image/png", name: "brief.png" } }
      ],
      metadata: { intent: "delegation", traceRefs: ["trace_planner"] }
    };
    const message = createAgentMessageFromA2aMessage(request, { local, remote });
    const trace = createInteractionTraceFromA2aTask({
      id: "a2a_task_research",
      contextId: "ctx_research",
      status: { state: "completed" },
      history: [
        request,
        {
          messageId: "a2a_msg_response",
          role: "agent",
          parts: [{ kind: "text", text: "Evidence is attached." }]
        }
      ],
      artifacts: [{ id: "artifact_sources" }],
      metadata: { objective: "Find cited launch evidence." }
    }, { local, remote, endpoint: remote, traceId: "interaction_trace_a2a" });

    expect(remote).toMatchObject({
      kind: "remote_agent",
      name: "Remote Researcher",
      trustDomain: "external",
      modalities: expect.arrayContaining(["text", "image", "event", "file"]),
      capabilities: expect.arrayContaining(["streaming", "pushNotifications", "cited_research", "citations"]),
      transports: expect.arrayContaining(["a2a", "https"]),
      authScopes: expect.arrayContaining(["oauth", "tasks:write", "tasks:read"])
    });
    expect(message).toMatchObject({
      id: "a2a_msg_request",
      conversationId: "ctx_research",
      taskId: "a2a_task_research",
      intent: "delegation",
      from: { id: "agent:planner", agentId: "planner" },
      to: { id: remote.id, agentId: remote.agentId },
      traceRefs: ["trace_planner"]
    });
    expect(message.content).toEqual([
      expect.objectContaining({ type: "text", text: "Find cited evidence for the launch plan." }),
      expect.objectContaining({ type: "event", name: "a2a.data", payload: { priority: "high" } }),
      expect.objectContaining({ type: "image", url: "https://files.example/brief.png", mimeType: "image/png" })
    ]);
    expect(trace).toMatchObject({
      id: "interaction_trace_a2a",
      conversationId: "ctx_research",
      taskId: "a2a_task_research",
      endpoints: expect.arrayContaining([expect.objectContaining({ id: remote.id })])
    });
    expect(trace.events.map((event) => event.kind)).toEqual([
      "agent.task.delegated",
      "agent.message.sent",
      "agent.message.sent",
      "agent.task.completed"
    ]);
  });

  it("maps realtime transport and session events into Omega interaction traces", () => {
    const transport = createRealtimeRoomTransportDescriptor();
    const agent = {
      id: "voice_agent",
      name: "Voice Agent",
      instructions: "Handle realtime user turns.",
      model: "echo",
      modalities: ["text", "audio", "event"] as const
    };
    const voiceEndpoint = createAgentEndpointFromRealtimeTransport(transport, { agent });
    const participant = createAgentEndpoint({
      id: "human:caller",
      kind: "human",
      name: "Caller",
      modalities: ["audio", "text"]
    });
    const events: RealtimeEvent[] = [
      realtimeEvent("rt_session", "realtime.session.started", { agentId: "voice_agent" }, "2026-05-24T00:00:00.000Z"),
      realtimeEvent("rt_session", "realtime.input.appended", {
        source: "transport",
        part: { type: "audio", mimeType: "audio/pcm", data: "AAAA" }
      }, "2026-05-24T00:00:01.000Z"),
      realtimeEvent("rt_session", "realtime.turn.committed", {
        turnId: "rt_turn_1",
        turnIndex: 1
      }, "2026-05-24T00:00:02.000Z"),
      realtimeEvent("rt_session", "realtime.response.completed", {
        turnId: "rt_turn_1",
        turnIndex: 1,
        output: "Realtime response"
      }, "2026-05-24T00:00:03.000Z"),
      realtimeEvent("rt_session", "realtime.session.closed", {}, "2026-05-24T00:00:04.000Z")
    ];

    const trace = createInteractionTraceFromRealtimeEvents(events, {
      sessionEndpoint: participant,
      agentEndpoint: voiceEndpoint,
      traceId: "interaction_trace_realtime"
    });

    expect(voiceEndpoint).toMatchObject({
      id: "realtime:realtime.room:voice_agent",
      kind: "agent",
      agentId: "voice_agent",
      modalities: expect.arrayContaining(["text", "audio", "video", "event"]),
      capabilities: expect.arrayContaining(["audio", "data", "duplex", "serverWorkers", "telephony"]),
      transports: expect.arrayContaining(["omega-room", "webrtc", "data-channel", "sip"])
    });
    expect(trace).toMatchObject({
      id: "interaction_trace_realtime",
      conversationId: "rt_session",
      endedAt: "2026-05-24T00:00:04.000Z",
      metadata: { protocol: "omega.realtime", eventCount: 5, messageCount: 3 }
    });
    expect(trace.events.map((event) => event.message?.intent)).toEqual(["request", "request", "response"]);
    expect(trace.events[0]?.message).toMatchObject({
      from: { id: "human:caller", kind: "human" },
      to: { id: "realtime:realtime.room:voice_agent", agentId: "voice_agent" }
    });
    expect(trace.events[2]?.message).toMatchObject({
      content: "Realtime response",
      from: { id: "realtime:realtime.room:voice_agent", agentId: "voice_agent" },
      to: { id: "human:caller", kind: "human" }
    });
  });

  it("maps cancelled realtime responses as agent status, not user requests", () => {
    const agentEndpoint = createAgentEndpoint({
      id: "agent:voice",
      kind: "agent",
      agentId: "voice_agent",
      modalities: ["text", "audio"]
    });
    const sessionEndpoint = createAgentEndpoint({
      id: "human:caller",
      kind: "human",
      modalities: ["audio", "text"]
    });
    const message = createAgentMessageFromRealtimeEvent(
      realtimeEvent("rt_session_cancelled", "realtime.response.cancelled", {
        turnId: "rt_turn_cancelled",
        turnIndex: 1,
        interrupted: true,
        error: "Realtime turn interrupted: barge-in."
      }, "2026-05-24T00:00:03.100Z"),
      {
        sessionEndpoint,
        agentEndpoint
      }
    );

    expect(message).toMatchObject({
      taskId: "rt_turn_cancelled",
      intent: "status",
      from: { id: "agent:voice", agentId: "voice_agent" },
      to: { id: "human:caller", kind: "human" },
      content: [
        {
          type: "event",
          name: "realtime.response.cancelled",
          payload: {
            interrupted: true,
            error: "Realtime turn interrupted: barge-in."
          }
        }
      ]
    });
  });
});

function realtimeEvent(sessionId: string, kind: RealtimeEvent["kind"], data: RealtimeEvent["data"], timestamp: string): RealtimeEvent {
  return {
    id: `evt_${kind.replace(/[^a-z0-9]+/gi, "_")}`,
    sessionId,
    kind,
    timestamp,
    data
  };
}
