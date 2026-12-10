import { describe, expect, it } from "vitest";
import { createAgentOrchestrationPlan } from "./agent-orchestration.js";
import type { AgentInteractionEvent, AgentSocietyMember } from "./agent-communication.js";
import { societyPlanRejectionTrace, societyRunProgressEvents, societyRunResultTopicId, societyRunSessionEvents } from "./society-run-outcome-events.js";

const ids = () => { let n = 0; return () => `id-${n++}`; };
const op = { id: "agent:op" };
const a = { id: "agent:a" };
const b = { id: "agent:b" };
const plan = createAgentOrchestrationPlan({
  objective: "ship",
  conversationId: "c",
  initiator: op,
  createdAt: "2026-01-01T00:00:00.000Z",
  participants: [{ endpoint: op, role: "operator", required: true }, { endpoint: a, role: "owner", required: true }, { endpoint: b, role: "owner" }],
  workItems: [
    { id: "w1", title: "one", objective: "do one", ownerId: "agent:a", expectedEvidence: ["ev:1"] },
    { id: "w2", title: "two", objective: "do two", ownerId: "agent:b", expectedEvidence: ["ev:2"] }
  ]
});
const members: AgentSocietyMember[] = [
  { endpoint: a, role: "worker" }, { endpoint: b, role: "worker" }, { endpoint: { id: "agent:idle" }, role: "reviewer" }
];
const lane = (subtaskId: string, assignee: string, state: string, objective = "obj") => ({ subtaskId, objective, assignee, state });
const base = { societyId: "soc", goal: "ship it", plan, members, timestamp: "2026-01-01T00:00:00.000Z" };
const deliberations = (ev: AgentInteractionEvent[]) => ev.filter((e) => e.kind === "agent.society.deliberation");
const decisions = (ev: AgentInteractionEvent[]) => ev.filter((e) => e.kind === "agent.society.decision");

describe("societyRunSessionEvents", () => {
  it("maps done/degraded/failed lanes to support/concern/block and ignores other states", () => {
    const ev = societyRunSessionEvents({ ...base, status: "partial", idGen: ids(),
      lanes: [lane("w1", "agent:a", "done"), lane("w2", "agent:b", "degraded"), lane("w3", "agent:b", "failed"), lane("w4", "agent:a", "running")] });
    const stances = deliberations(ev).map((e) => (e as { deliberation: { stance: string } }).deliberation.stance);
    expect(stances).toEqual(["support", "concern", "block"]);
    expect(decisions(ev)).toHaveLength(0);
  });

  it("failed lanes cite no artifact evidence; done and degraded cite the lane artifact", () => {
    const ev = societyRunSessionEvents({ ...base, status: "failed", idGen: ids(),
      lanes: [lane("w1", "agent:a", "done"), lane("w3", "agent:b", "failed")] });
    const [d, f] = deliberations(ev).map((e) => (e as { deliberation: { evidenceRefs?: string[] } }).deliberation);
    expect(d.evidenceRefs).toEqual(["artifact:w1"]);
    expect(f.evidenceRefs ?? []).toEqual([]);
  });

  it("completed: seated members with no lane abstain once, and one decision is recorded", () => {
    const doubled: AgentSocietyMember[] = [...members, { endpoint: { id: "agent:idle" }, role: "reviewer" }];
    const ev = societyRunSessionEvents({ ...base, members: doubled, status: "completed", quorum: 2, idGen: ids(),
      lanes: [lane("w1", "agent:a", "done"), lane("w2", "agent:b", "done")] });
    const abst = deliberations(ev).map((e) => (e as { deliberation: { stance: string; from: { id: string } } }).deliberation).filter((d) => d.stance === "abstain");
    expect(abst.map((d) => d.from.id)).toEqual(["agent:idle"]); // listed twice, abstains once
    const dec = decisions(ev);
    expect(dec).toHaveLength(1);
    const d = (dec[0] as { decision: { status: string; outcome: string; decidedBy: { id: string }; quorum?: number; participantCount: number; evidenceRefs?: string[]; topicId: string } }).decision;
    expect(d).toMatchObject({ status: "approved", outcome: "merged", decidedBy: { id: "agent:op" }, quorum: 2, participantCount: 4, topicId: societyRunResultTopicId("soc") });
    expect(d.evidenceRefs).toEqual(expect.arrayContaining(["artifact:w1", "artifact:w2"]));
  });

  it("a worker that ran a lane does not abstain", () => {
    const ev = societyRunSessionEvents({ ...base, status: "completed", idGen: ids(), lanes: [lane("w1", "agent:a", "done"), lane("w2", "agent:b", "done")] });
    const abst = deliberations(ev).filter((e) => (e as { deliberation: { stance: string } }).deliberation.stance === "abstain");
    expect(abst).toHaveLength(1);
  });

  it("long multi-line objectives are collapsed and clipped in the statement", () => {
    const ev = societyRunSessionEvents({ ...base, status: "partial", idGen: ids(), lanes: [lane("w1", "agent:a", "done", `line1\n\n   line2 ${"x".repeat(500)}`)] });
    const s = (deliberations(ev)[0] as { deliberation: { statement: string } }).deliberation.statement;
    expect(s).not.toMatch(/\n/);
    expect(s.length).toBeLessThan(260);
    expect(s.endsWith("…")).toBe(true);
  });
});

describe("societyRunProgressEvents", () => {
  it("only done and failed lanes with a planned work item produce events; failed carry no evidence", () => {
    const none = societyRunProgressEvents({ plan, timestamp: "t", lanes: [lane("w1", "agent:a", "running"), lane("ghost", "agent:a", "done")] });
    expect(none).toEqual([]);
    const done = societyRunProgressEvents({ plan, timestamp: "t", lanes: [lane("w1", "agent:a", "done")] });
    const failed = societyRunProgressEvents({ plan, timestamp: "t", lanes: [lane("w2", "agent:b", "failed")] });
    expect(done.length).toBeGreaterThan(0);
    expect(failed.length).toBeGreaterThan(0);
    expect(JSON.stringify(done)).toContain("artifact:w1");
    expect(JSON.stringify(failed)).not.toContain("artifact:w2");
  });
});

describe("societyPlanRejectionTrace", () => {
  it("is a formed event then a decision, with a member endpoint named by its role and no lane", () => {
    const society = { id: "soc", members } as never;
    const rejection = { decision: "reject", reason: "no", proposedSubtaskIds: ["p1"], dispatchedSubtaskIds: [] } as never;
    const trace = societyPlanRejectionTrace({ society, goal: "g", rejection, protocol: "p/v0", startedAt: "s", rejectedAt: "r", idGen: ids() });
    expect(trace.events.map((e) => e.kind)).toEqual(["agent.society.formed", "agent.society.decision"]);
    expect(trace.endpoints.map((e) => e.name)).toEqual(["worker", "worker", "reviewer"]);
    expect(trace.conversationId).toBe("soc");
    expect(trace.endedAt).toBe("r");
    expect(JSON.stringify(trace.events[1])).toContain('"proposedSubtaskIds":["p1"]');
  });
});
