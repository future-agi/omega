/**
 * Conformance (EMG-02): peer negotiation is a real review DURING the work. With `maxPeerRounds` above 0, the
 * owner's draft goes to the peer with the question, the peer's reply goes back to the owner, and the owner
 * revises once with it before the lane settles, so the reply is in the lane's artifact and in what its
 * dependents read. The default is 0 (no peer turns). A `workerExecutor` owner with a `workerProvider` revises by
 * default (a second executor run); `peerReviewExecutorRevision: false` keeps its draft and only records the reply. Public `@omega/core` surface only; scripted members.
 */
import { describe, expect, it } from "vitest";
import {
  createDelegateSocietyTool,
  createMockDecompositionProvider,
  runSociety,
  type JsonObject,
  type ModelProvider,
  type ModelRequest,
  type SocietyRuntimeOptions,
  type SocietyWorkerExecutorContext,
  type ToolExecutionContext,
} from "./index.js";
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

const textOf = (content: ModelRequest["messages"][number]["content"]): string =>
  typeof content === "string" ? content : content.map((part) => ("text" in part ? String(part.text) : "")).join("");
const systemOf = (req: ModelRequest): string => [req.agent.instructions, ...req.messages.filter((m) => m.role === "system").map((m) => textOf(m.content))].join("\n");
const lastUser = (req: ModelRequest): string => {
  const users = req.messages.filter((m) => m.role === "user");
  return users.length === 0 ? "" : textOf(users[users.length - 1]!.content);
};

const DRAFT = "DRAFT: Kafka, because it scales.";
const REVIEW = "Kafka is heavy for two people at 200 events/s; NATS JetStream is simpler to run.";
const REVISED = "FINAL: NATS JetStream (revised after review).";

interface Call { readonly kind: "draft" | "peer" | "revision" | "dependent"; readonly system: string; readonly input: string }

function reviewModel(calls: Call[]) {
  return functionModel({
    id: "review-scripted",
    respond: (req) => {
      const system = systemOf(req);
      const input = lastUser(req);
      if (input.includes("validate my approach")) {
        calls.push({ kind: "peer", system, input });
        return REVIEW;
      }
      if (/Complete subtask pick/u.test(system)) {
        const kind = input.includes(REVIEW) ? "revision" : "draft";
        calls.push({ kind, system, input });
        return kind === "revision" ? REVISED : DRAFT;
      }
      calls.push({ kind: "dependent", system, input });
      return "Decision record written.";
    },
  });
}

function options(over: Partial<SocietyRuntimeOptions>): SocietyRuntimeOptions {
  return {
    roles: ROLES,
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider: createMockDecompositionProvider(PLAN),
    decompositionAuthority: "fixed",
    askMember: false,
    ...over,
  };
}

type Negotiation = { kind: string; negotiation?: { from?: { id?: string }; to?: { id?: string }; message?: string; terms?: Record<string, unknown> } };
const negotiations = (result: Awaited<ReturnType<typeof runSociety>>): Negotiation[] =>
  (result.trace.events as readonly Negotiation[]).filter((e) => e.kind === "agent.negotiation.updated" && e.negotiation?.terms?.["reply"] !== undefined);
const roundFor = (result: Awaited<ReturnType<typeof runSociety>>, subtaskId: string): Negotiation | undefined =>
  negotiations(result).find((e) => e.negotiation?.message?.includes(`subtask ${subtaskId}?`) === true);

describe("peer review during the work (maxPeerRounds)", () => {
  it("defaults to no peer turns", async () => {
    const calls: Call[] = [];
    const result = await runSociety("Pick a queue", CANDIDATES, { societyId: "peer-default" }, options({ workerProvider: reviewModel(calls) }));
    expect(result.status).toBe("completed");
    expect(calls.filter((c) => c.kind === "peer")).toHaveLength(0);
    expect(negotiations(result)).toHaveLength(0);
  });

  it("sends the draft with the question, revises with the reply before the lane settles, and the dependent reads the revision", async () => {
    const calls: Call[] = [];
    const memberEvents: string[] = [];
    const result = await runSociety("Pick a queue", CANDIDATES, { societyId: "peer-review" }, options({
      workerProvider: reviewModel(calls),
      maxPeerRounds: 1,
      onMemberEvent: (e) => { if (e.kind === "member.completed") memberEvents.push(`${e.subtaskId}:${e.summary}`); },
    }));
    expect(result.status).toBe("completed");
    const order = calls.map((c) => c.kind);
    // draft -> peer review -> revision, all inside the "pick" lane, then the dependent lane.
    expect(order.slice(0, 3)).toEqual(["draft", "peer", "revision"]);
    expect(order.indexOf("dependent")).toBeGreaterThan(order.indexOf("revision"));
    const peer = calls.find((c) => c.kind === "peer")!;
    expect(peer.input).toContain(DRAFT);
    expect(peer.input).toContain("Pick a message queue");
    // The second lane's reviewer (the first lane's owner) reviews with its own finished work in this run.
    const secondPeer = calls.filter((c) => c.kind === "peer")[1]!;
    expect(secondPeer.input).toContain(`YOUR FINISHED WORK IN THIS SOCIETY:\npick: ${REVISED}`);
    const revision = calls.find((c) => c.kind === "revision")!;
    expect(revision.input).toContain(DRAFT);
    expect(revision.input).toContain(REVIEW);
    // The lane's artifact is the revision: in the completed event, the dependent's input and the merged artifact.
    expect(memberEvents.find((e) => e.startsWith("pick:"))).toBe(`pick:${REVISED}`);
    const dependentInputs = calls.filter((c) => c.kind === "dependent").map((c) => c.input).join("\n");
    expect(dependentInputs).toContain(REVISED);
    expect(dependentInputs).not.toContain(DRAFT);
    expect(result.mergedArtifact).toContain(REVISED);
    expect(result.mergedArtifact).not.toContain(DRAFT);
    // The trace names who reviewed whose draft and carries the reply.
    const first = negotiations(result)[0]!;
    const owner = result.subtaskExecution?.find((lane) => lane.subtaskId === "pick")?.assignee;
    expect(first.negotiation?.from?.id).toBe(owner);
    expect(first.negotiation?.to?.id).not.toBe(owner);
    expect(first.negotiation?.terms?.["reply"]).toBe(REVIEW);
    expect(first.negotiation?.terms?.["revised"]).toBe(true);
  });

  it("a workerExecutor owner with a workerProvider revises by default: its executor runs again with the draft and the review", async () => {
    const executorCalls: { subtaskId: string; peerReview: SocietyWorkerExecutorContext["peerReview"] }[] = [];
    const calls: Call[] = [];
    const result = await runSociety("Pick a queue", CANDIDATES, { societyId: "peer-executor-default" }, options({
      workerProvider: reviewModel(calls),
      maxPeerRounds: 1,
      workerExecutor: async ({ subtaskId, context }) => {
        executorCalls.push({ subtaskId, peerReview: context.peerReview });
        if (subtaskId !== "pick") return "Decision record written.";
        return context.peerReview === undefined ? DRAFT : REVISED;
      },
    }));
    expect(result.status).toBe("completed");
    expect(executorCalls.filter((c) => c.subtaskId === "pick")).toHaveLength(2);
    expect(roundFor(result, "pick")?.negotiation?.terms).toMatchObject({ reply: REVIEW, revised: true });
    expect(result.mergedArtifact).toContain(REVISED);
  });

  it("peerReviewExecutorRevision: false keeps the executor's draft: it runs once, and the peer's reply is only recorded", async () => {
    const executorCalls: { subtaskId: string; peerReview: SocietyWorkerExecutorContext["peerReview"] }[] = [];
    const calls: Call[] = [];
    const result = await runSociety("Pick a queue", CANDIDATES, { societyId: "peer-executor" }, options({
      workerProvider: reviewModel(calls),
      maxPeerRounds: 1,
      peerReviewExecutorRevision: false,
      workerExecutor: async ({ subtaskId, context }) => {
        executorCalls.push({ subtaskId, peerReview: context.peerReview });
        return subtaskId === "pick" ? DRAFT : "Decision record written.";
      },
    }));
    expect(result.status).toBe("completed");
    // One executor run per lane: the executor's tools and side effects are not repeated for a review.
    expect(executorCalls.map((c) => c.subtaskId)).toEqual(["pick", "write"]);
    expect(executorCalls.every((c) => c.peerReview === undefined)).toBe(true);
    // The peer still reviewed the real draft, and the reply is on the round's record with revised: false.
    const peer = calls.find((c) => c.kind === "peer" && c.input.includes("subtask pick"));
    expect(peer?.input).toContain(DRAFT);
    expect(roundFor(result, "pick")?.negotiation?.terms).toMatchObject({ reply: REVIEW, revised: false });
    expect(result.mergedArtifact).toContain(DRAFT);
  });

  it("the default revision is bounded by maxPeerRounds: with 0 rounds the executor runs once", async () => {
    let pickCalls = 0;
    const result = await runSociety("Pick a queue", CANDIDATES, { societyId: "peer-executor-zero" }, options({
      workerProvider: reviewModel([]),
      maxPeerRounds: 0,
      workerExecutor: async ({ subtaskId }) => { if (subtaskId === "pick") pickCalls += 1; return subtaskId === "pick" ? DRAFT : "Decision record written."; },
    }));
    expect(result.status).toBe("completed");
    expect(pickCalls).toBe(1);
  });

  it("peerReviewExecutorRevision: true runs the owner's executor again with its draft and the review, and keeps that answer", async () => {
    const executorCalls: { subtaskId: string; meshInbox: string; peerReview: SocietyWorkerExecutorContext["peerReview"] }[] = [];
    const calls: Call[] = [];
    const result = await runSociety("Pick a queue", CANDIDATES, { societyId: "peer-executor-revise" }, options({
      workerProvider: reviewModel(calls),
      maxPeerRounds: 1,
      peerReviewExecutorRevision: true,
      workerExecutor: async ({ subtaskId, meshInbox, context }) => {
        executorCalls.push({ subtaskId, meshInbox, peerReview: context.peerReview });
        if (subtaskId !== "pick") return "Decision record written.";
        return context.peerReview === undefined ? DRAFT : REVISED;
      },
    }));
    expect(result.status).toBe("completed");
    const pick = executorCalls.filter((c) => c.subtaskId === "pick");
    expect(pick).toHaveLength(2);
    expect(pick[1]?.peerReview).toMatchObject({ round: 1, draft: DRAFT, reply: REVIEW });
    // An executor that reads only meshInbox sees the draft it is revising and the review.
    expect(pick[1]?.meshInbox).toContain(`YOUR DRAFT:\n${DRAFT}`);
    expect(pick[1]?.meshInbox).toMatch(/PEER REVIEW FROM \S+:\n/u);
    expect(pick[1]?.meshInbox).toContain(REVIEW);
    expect(pick[0]?.meshInbox).not.toContain("YOUR DRAFT");
    expect(roundFor(result, "pick")?.negotiation?.terms).toMatchObject({ reply: REVIEW, revised: true });
    expect(result.mergedArtifact).toContain(REVISED);
    expect(result.mergedArtifact).not.toContain(DRAFT);
  });

  it("with no workerProvider no member can answer: the question is recorded and the owner does not revise", async () => {
    let pickCalls = 0;
    const result = await runSociety("Pick a queue", CANDIDATES, { societyId: "peer-noprovider" }, options({
      maxPeerRounds: 1,
      peerReviewExecutorRevision: true,
      workerExecutor: async ({ subtaskId }) => { if (subtaskId === "pick") pickCalls += 1; return subtaskId === "pick" ? DRAFT : "Decision record written."; },
    }));
    expect(result.status).toBe("completed");
    expect(pickCalls).toBe(1);
    expect(result.mergedArtifact).toContain(DRAFT);
    // The round is on the record: the question names the subtask, the reply is the placeholder, nobody revised.
    const round = roundFor(result, "pick");
    expect(round?.negotiation?.message).toContain("Can you validate my approach for subtask pick?");
    expect(String(round?.negotiation?.terms?.["reply"])).toMatch(/^peer-reply:/u);
    expect(round?.negotiation?.terms?.["revised"]).toBe(false);
  });

  it("says so in the trace when no round can run: placeholder workers, a debate or one member", async () => {
    type Decision = { kind: string; metadata?: Record<string, unknown> };
    const notices = (result: Awaited<ReturnType<typeof runSociety>>): unknown[] =>
      (result.trace.events as readonly Decision[]).filter((e) => e.kind === "agent.society.decision" && e.metadata?.["type"] === "society-peer-review-not-run")
        .map((e) => e.metadata?.["reason"]);
    const placeholders = await runSociety("Pick a queue", CANDIDATES, { societyId: "peer-inert-placeholder" }, options({ maxPeerRounds: 2, placeholderWorkers: true }));
    const debate = await runSociety("Pick a queue", CANDIDATES, { societyId: "peer-inert-debate" }, options({
      workerProvider: reviewModel([]), maxPeerRounds: 1, assignmentPolicy: "debate", debateFanOut: 2, debateRounds: 1,
    }));
    const single = await runSociety("Pick a queue", CANDIDATES.slice(0, 1), { societyId: "peer-inert-single" }, options({
      roles: ROLES.slice(0, 1), workerProvider: reviewModel([]), maxPeerRounds: 1,
    }));
    const formed = (single.trace.events as unknown as { kind: string; society?: { members?: unknown[] } }[]).find((e) => e.kind === "agent.society.formed");
    expect(formed?.society?.members).toHaveLength(1);
    expect([notices(placeholders), notices(debate), notices(single)]).toEqual([["placeholderWorkers"], ["debate"], ["singleMember"]]);
    expect([negotiations(placeholders), negotiations(debate), negotiations(single)]).toEqual([[], [], []]);
    // Where rounds run, no notice is recorded.
    expect(notices(await runSociety("Pick a queue", CANDIDATES, { societyId: "peer-acts" }, options({ workerProvider: reviewModel([]), maxPeerRounds: 1 })))).toEqual([]);
  });
});

describe("peer review in delegate_to_society as omega chat builds it (workerProvider + workerExecutor, maxPeerRounds 1)", () => {
  async function delegate(over: { peerReviewExecutorRevision?: boolean }) {
    const executorRuns: { subtaskId: string; meshInbox: string }[] = [];
    const peerInputs: string[] = [];
    const provider: ModelProvider = {
      id: "chat-provider",
      supports: ["text"] as const,
      async generate(req) {
        peerInputs.push(lastUser(req));
        return { content: "Looks fine; also check the error path." };
      },
    };
    const tool = createDelegateSocietyTool({
      workerProvider: provider,
      emergenceProvider: createMockEmergenceProvider(),
      decompositionProvider: createMockDecompositionProvider([
        { id: "subtask-1", objective: "research the problem", role: "researcher", dependsOn: [], successCriterion: "research done" },
        { id: "subtask-2", objective: "implement the solution", role: "implementer", dependsOn: [], successCriterion: "implementation done" },
      ]),
      assignmentPolicy: "contract-net",
      maxPeerRounds: 1,
      mesh: { enabled: true },
      defaultDepth: 0,
      ...over,
      workerExecutor: async ({ subtaskId, meshInbox }) => {
        executorRuns.push({ subtaskId, meshInbox });
        return `EXECUTOR-RAN ${subtaskId}: edited auth.ts and ran the tests`;
      },
    });
    const out = await tool.execute({ task: "build auth module", depth: 0 } as JsonObject, {} as unknown as ToolExecutionContext);
    expect((out as Record<string, unknown>)["ok"]).toBe(true);
    const perLane = new Map<string, number>();
    for (const run of executorRuns) perLane.set(run.subtaskId, (perLane.get(run.subtaskId) ?? 0) + 1);
    return { executorRuns, peerInputs, perLane: Object.fromEntries(perLane) };
  }

  it("runs each lane's executor once by default: a second run would repeat its side effects", async () => {
    const { executorRuns, peerInputs, perLane } = await delegate({});
    expect(perLane).toEqual({ "subtask-1": 1, "subtask-2": 1 });
    expect(executorRuns.some((run) => run.meshInbox.includes("PEER REVIEW"))).toBe(false);
    expect(peerInputs).toHaveLength(2);
  });

  it("peerReviewExecutorRevision true runs each lane's executor twice: the second run revises with the review", async () => {
    const { executorRuns, peerInputs, perLane } = await delegate({ peerReviewExecutorRevision: true });
    expect(perLane).toEqual({ "subtask-1": 2, "subtask-2": 2 });
    expect(executorRuns.some((run) => run.meshInbox.includes("PEER REVIEW"))).toBe(true);
    expect(peerInputs).toHaveLength(2);
  });

  it("peerReviewExecutorRevision false runs each lane's executor once: the review is recorded, not re-executed", async () => {
    const { executorRuns, peerInputs, perLane } = await delegate({ peerReviewExecutorRevision: false });
    expect(perLane).toEqual({ "subtask-1": 1, "subtask-2": 1 });
    expect(executorRuns.some((run) => run.meshInbox.includes("PEER REVIEW"))).toBe(false);
    // One peer reply per lane, and each one reviewed that lane's real draft.
    expect(peerInputs).toHaveLength(2);
    for (const id of ["subtask-1", "subtask-2"]) {
      expect(peerInputs.some((input) => input.includes(`subtask ${id}?`) && input.includes(`MY DRAFT:\nEXECUTOR-RAN ${id}`))).toBe(true);
    }
  });
});
