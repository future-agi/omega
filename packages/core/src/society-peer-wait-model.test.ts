/**
 * Conformance, through runSociety with a scripted model peer that takes its time: the in-lane
 * wait for a review is a third of the review time left (at most 60 s, never under 5 s; society-peer-wait.test.ts
 * pins the formula). A review that arrives inside the wait shapes the artifact; one that arrives after it is
 * recorded as timed out, never as a review, and the owner's draft stands. A lane with less than 10 s of review
 * time runs no round and records why in the trace. Public `@omega/core` surface only.
 */
import { describe, expect, it } from "vitest";
import { createMockDecompositionProvider, runSociety, type ModelRequest, type SocietyRuntimeOptions } from "./index.js";
import { createMockEmergenceProvider, functionModel } from "./testing.js";

const CANDIDATES = [
  { id: "ana", name: "Ana", capabilities: "research gather information explore planning" },
  { id: "bo", name: "Bo", capabilities: "implement write code build execute" },
];
const ROLES = [
  { name: "researcher", description: "research planning", required: true },
  { name: "implementer", description: "implement write code", required: true },
];
const PLAN = [
  { id: "pick", objective: "Pick a message queue for 200 events per second", role: "explore", dependsOn: [], successCriterion: "names one queue" },
  { id: "write", objective: "Write the decision record from the pick", role: "implement", dependsOn: ["pick"], successCriterion: "one record" },
];
const DRAFT = "DRAFT: Kafka, because it scales.";
const REVIEW = "Kafka runs on the JVM, which the team cannot run; NATS JetStream fits.";
const REVISED = "FINAL: NATS JetStream, because the review found Kafka needs the JVM.";

const textOf = (content: ModelRequest["messages"][number]["content"]): string =>
  typeof content === "string" ? content : content.map((part) => ("text" in part ? String(part.text) : "")).join("");
const lastUser = (req: ModelRequest): string => {
  const users = req.messages.filter((m) => m.role === "user");
  return users.length === 0 ? "" : textOf(users[users.length - 1]!.content);
};

/**
 * The "pick" lane's peer replies after `peerDelayMs`; its owner drafts, and revises when it is given the review.
 * The "write" lane's peer and owner answer at once.
 */
function slowPeerModel(peerDelayMs: number, log: { peerDone: number; revisions: number }) {
  return functionModel({
    id: "slow-peer",
    respond: async (req) => {
      const input = lastUser(req);
      const pick = /Complete subtask pick/u.test(req.agent.instructions);
      if (input.includes("validate my approach")) {
        if (!input.includes("subtask pick")) return "Fine.";
        await new Promise((resolve) => setTimeout(resolve, peerDelayMs));
        log.peerDone += 1;
        return REVIEW;
      }
      if (input.includes("REVIEW FROM ")) {
        if (!pick) return "Record written (revised).";
        log.revisions += 1;
        return REVISED;
      }
      return pick ? DRAFT : "Record written.";
    },
  });
}

function options(model: ReturnType<typeof functionModel>): SocietyRuntimeOptions {
  return {
    roles: ROLES,
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider: createMockDecompositionProvider(PLAN),
    decompositionAuthority: "fixed",
    workerProvider: model,
    maxPeerRounds: 1,
    // 17 s for the lane: the review margin is 1.7 s, so the first round has about 15.3 s and waits about 5.1 s.
    termination: { perSubtaskMs: 17_000, maxWallClockMs: 600_000 },
  };
}

type Negotiation = { kind: string; negotiation?: { message?: string; terms?: Record<string, unknown> }; metadata?: Record<string, unknown> };
/** The `society-peer-review-not-run` decision events, in trace order. */
const notRun = (result: Awaited<ReturnType<typeof runSociety>>): Record<string, unknown>[] =>
  (result.trace.events as unknown as Negotiation[])
    .filter((e) => e.kind === "agent.society.decision" && e.metadata?.["type"] === "society-peer-review-not-run")
    .map((e) => e.metadata ?? {});
/** The "pick" lane's rounds, as recorded on `agent.negotiation.updated`. */
const rounds = (result: Awaited<ReturnType<typeof runSociety>>): Record<string, unknown>[] =>
  (result.trace.events as unknown as Negotiation[])
    .filter((e) => e.kind === "agent.negotiation.updated" && e.negotiation?.message?.includes("subtask pick") === true)
    .map((e) => e.negotiation?.terms ?? {});

describe("the in-lane wait on a model peer", () => {
  it("a review that arrives inside the wait (2 s here, past the old 1 s wait) revises the draft", async () => {
    const log = { peerDone: 0, revisions: 0 };
    const result = await runSociety("Pick a queue", CANDIDATES, { societyId: "peer-wait-inside" }, options(slowPeerModel(2_000, log)));
    expect(rounds(result)).toEqual([expect.objectContaining({ reply: REVIEW, revised: true })]);
    expect(rounds(result)[0]).not.toHaveProperty("timedOut");
    expect(log.revisions).toBe(1);
    expect(result.mergedArtifact).toContain(REVISED);
    expect(result.mergedArtifact).not.toContain(DRAFT);
  }, 20_000);

  it("a review that arrives after the wait is recorded as timedOut, never as a review, and the draft stands unrevised", async () => {
    const log = { peerDone: 0, revisions: 0 };
    const result = await runSociety("Pick a queue", CANDIDATES, { societyId: "peer-wait-late" }, options(slowPeerModel(6_500, log)));
    // Let the late reply arrive, then check that nothing recorded it as the round's review.
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect(log.peerDone).toBe(1);
    const terms = rounds(result);
    expect(terms).toHaveLength(1);
    expect(terms[0]).toMatchObject({ timedOut: true, revised: false });
    expect(terms[0]).not.toHaveProperty("reply");
    expect(Number(terms[0]!["waitMs"])).toBeGreaterThanOrEqual(5_000);
    expect(Number(terms[0]!["waitMs"])).toBeLessThan(6_500);
    expect(log.revisions).toBe(0);
    expect(result.mergedArtifact).toContain(DRAFT);
    expect(result.mergedArtifact).not.toContain(REVISED);
  }, 30_000);

  it("a lane with less than 10 s of review time runs no round and records why: reason reviewTime, per lane", async () => {
    const log = { peerDone: 0, revisions: 0 };
    // 8 s for the lane: the review margin is 0.8 s, so at most 7.2 s of review time, under the 10 s a round needs.
    const result = await runSociety("Pick a queue", CANDIDATES, { societyId: "peer-wait-short" }, {
      ...options(slowPeerModel(0, log)),
      termination: { perSubtaskMs: 8_000, maxWallClockMs: 600_000 },
    });
    expect(rounds(result)).toEqual([]);
    expect(log.peerDone).toBe(0);
    const reports = notRun(result);
    expect(reports.map((r) => r["subtaskId"])).toEqual(["pick", "write"]);
    for (const report of reports) {
      expect(report).toMatchObject({ reason: "reviewTime", minReviewTimeMs: 10_000, societyId: "peer-wait-short" });
      expect(["ana", "bo"]).toContain(report["memberId"]);
      expect(Number(report["reviewTimeLeftMs"])).toBeGreaterThanOrEqual(0);
      expect(Number(report["reviewTimeLeftMs"])).toBeLessThanOrEqual(7_200);
    }
    expect(result.mergedArtifact).toContain(DRAFT);
    expect(result.mergedArtifact).not.toContain(REVISED);
  }, 20_000);

  it("records no reviewTime report where the round runs", async () => {
    const log = { peerDone: 0, revisions: 0 };
    const result = await runSociety("Pick a queue", CANDIDATES, { societyId: "peer-wait-runs" }, options(slowPeerModel(0, log)));
    expect(rounds(result)).toHaveLength(1);
    expect(notRun(result)).toEqual([]);
  }, 20_000);
});
