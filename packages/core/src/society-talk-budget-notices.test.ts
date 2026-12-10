/**
 * Conformance (lead ruling 261 (3d), and N6 of the SOC-T2-TALK-b check): society talk never stops silently for lack
 * of message budget.
 *  - Peer review: a lane whose first round has no room under `termination.maxMessages` for a question and a reply
 *    runs no round and records an `agent.society.decision` event of type `society-peer-review-not-run` with
 *    `reason: "messageBudget"`, `messagesUsed`, `maxMessages` and `needed`. A later round cut for budget, after one
 *    ran, reports nothing (the rounds that ran are recorded).
 *  - Asks: an ask that does not fit is refused before anyone runs, and the refusal is recorded as a
 *    `society-ask-member-refused` event with `reason: "messageBudget"` and the same counts.
 *  - `peerReviewExecutorRevision: true` with a `workerExecutor` and no `workerProvider` never revises: a
 *    `society-peer-review-revision-not-run` event says so (reason `noWorkerProvider`).
 * Public `@omega/core` surface and the review loop itself; scripted models, no network.
 */
import { describe, expect, it } from "vitest";
import { createMockDecompositionProvider, runSociety, type ModelRequest, type SocietyRuntimeOptions } from "./index.js";
import { runSocietyPeerReview, type SocietyPeerReviewNotRun } from "./society-peer-review.js";
import { createMockEmergenceProvider, functionModel } from "./testing.js";

const CANDIDATES = [
  { id: "ana", name: "Ana", capabilities: "research gather information explore planning" },
  { id: "bo", name: "Bo", capabilities: "test verify validate critic review" },
];
const ROLES = [
  { name: "researcher", description: "research planning", required: true },
  { name: "critic", description: "test verify validate", required: true },
];
const PLAN = [
  { id: "pick", objective: "Pick a message queue for the event stream", role: "explore", dependsOn: [], successCriterion: "names one" },
  { id: "write", objective: "Write the migration note", role: "review", dependsOn: [], successCriterion: "a note" },
];

const textOf = (content: ModelRequest["messages"][number]["content"]): string =>
  typeof content === "string" ? content : content.map((part) => ("text" in part ? String(part.text) : "")).join("");

function workerModel(asked: ModelRequest[] = []) {
  return functionModel({
    id: "talk-budget-scripted",
    respond: async (req) => {
      const input = req.messages.map((m) => textOf(m.content)).join("\n");
      if (/asks you a question/u.test(req.agent.instructions)) { asked.push(req); return "Use NATS."; }
      if (input.includes("validate my approach")) return "REVIEW: looks right.";
      if (input.includes("YOUR DRAFT")) return "REVISED";
      return input.includes("Pick a message queue") ? "DRAFT pick" : "DRAFT write";
    },
  });
}

function options(over: Partial<SocietyRuntimeOptions>): SocietyRuntimeOptions {
  return {
    roles: ROLES,
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider: createMockDecompositionProvider(PLAN),
    decompositionAuthority: "fixed",
    workerProvider: workerModel(),
    termination: { perSubtaskMs: 60_000, maxWallClockMs: 600_000 },
    ...over,
  };
}

type Event = { kind: string; metadata?: Record<string, unknown> };
const decisions = (result: Awaited<ReturnType<typeof runSociety>>, type: string): Record<string, unknown>[] =>
  (result.trace.events as unknown as Event[]).filter((e) => e.kind === "agent.society.decision" && e.metadata?.["type"] === type).map((e) => e.metadata!);
const rounds = (result: Awaited<ReturnType<typeof runSociety>>): number =>
  (result.trace.events as unknown as Event[]).filter((e) => e.kind === "agent.negotiation.updated").length;

describe("peer review that has no message budget for its first round says so (reason messageBudget)", () => {
  it("records the counts for each lane that ran no round, and nothing for a lane that ran one", async () => {
    const result = await runSociety("Pick a queue and write the note", CANDIDATES, { societyId: "budget-review" }, options({
      maxPeerRounds: 1, termination: { perSubtaskMs: 60_000, maxWallClockMs: 600_000, maxMessages: 4 },
    }));
    const notRun = decisions(result, "society-peer-review-not-run");
    // Lane 1: its dispatch is message 1, its round 2 and 3. Lane 2's dispatch is message 4: no room for a round.
    expect(rounds(result)).toBe(1);
    expect(notRun).toHaveLength(1);
    expect(notRun[0]).toMatchObject({ reason: "messageBudget", messagesUsed: 4, maxMessages: 4, needed: 2, societyId: "budget-review" });
    expect(typeof notRun[0]!["subtaskId"]).toBe("string");
    expect(typeof notRun[0]!["memberId"]).toBe("string");
  });

  it("with no room for any round, every lane that ran records it; with room, nothing is recorded", async () => {
    const tight = await runSociety("Pick a queue and write the note", CANDIDATES, { societyId: "budget-review-2" }, options({
      maxPeerRounds: 1, termination: { perSubtaskMs: 60_000, maxWallClockMs: 600_000, maxMessages: 2 },
    }));
    expect(rounds(tight)).toBe(0);
    expect(decisions(tight, "society-peer-review-not-run").map((m) => [m["reason"], m["messagesUsed"], m["maxMessages"], m["needed"]]))
      .toEqual([["messageBudget", 1, 2, 2], ["messageBudget", 2, 2, 2]]);
    const roomy = await runSociety("Pick a queue and write the note", CANDIDATES, { societyId: "budget-review-roomy" }, options({ maxPeerRounds: 1 }));
    expect(rounds(roomy)).toBe(2);
    expect(decisions(roomy, "society-peer-review-not-run")).toEqual([]);
  });

  it("the review loop: no budget for the first round reports once; a later round cut for budget reports nothing", async () => {
    const run = async (budgets: readonly number[]): Promise<{ readonly notRun: SocietyPeerReviewNotRun[]; readonly asked: number }> => {
      const notRun: SocietyPeerReviewNotRun[] = [];
      let asked = 0;
      let call = 0;
      await runSocietyPeerReview({
        draft: "draft", rounds: 3, peers: ["bo", "cy"],
        timeLeftMs: () => 120_000,
        mayStartRound: () => true,
        messageBudget: () => ({ messagesUsed: budgets[Math.min(call++, budgets.length - 1)]!, maxMessages: 10, needed: 2 }),
        ask: async () => { asked += 1; return { kind: "replied", reply: "review" }; },
        revise: async () => "revised",
        yieldBetweenRounds: async () => undefined,
        onNotRun: (entry) => notRun.push(entry),
      });
      return { notRun, asked };
    };
    expect(await run([9])).toEqual({ notRun: [{ reason: "messageBudget", messagesUsed: 9, maxMessages: 10, needed: 2 }], asked: 0 });
    expect(await run([2, 9])).toEqual({ notRun: [], asked: 1 });
    expect(await run([2])).toEqual({ notRun: [], asked: 3 });
  });
});

describe("an ask that does not fit the message budget is refused and recorded (reason messageBudget)", () => {
  it("an executor's context.askMember: refused before anyone runs, with the counts on the event", async () => {
    const asked: ModelRequest[] = [];
    const errors: string[] = [];
    const result = await runSociety("Pick a queue and write the note", CANDIDATES, { societyId: "budget-ask" }, options({
      workerProvider: workerModel(asked),
      askMember: true,
      termination: { perSubtaskMs: 60_000, maxWallClockMs: 600_000, maxMessages: 2 },
      workerExecutor: async ({ subtaskId, context }) => {
        if (subtaskId === "pick") {
          try { await context.askMember!(context.askMemberPeers![0]!.id, "Which queue does the server run?"); } catch (error) { errors.push(String((error as Error).message)); }
        }
        return `DRAFT ${subtaskId}`;
      },
    }));
    expect(asked).toHaveLength(0);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/^No message budget left for (ana|bo)'s reply: the society has used 1 of its termination\.maxMessages \(2\), and an ask is 2 messages\.$/u);
    const refused = decisions(result, "society-ask-member-refused");
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ reason: "messageBudget", tool: "ask_member", subtaskId: "pick", messagesUsed: 1, maxMessages: 2, needed: 2, societyId: "budget-ask" });
  });

  it("a model member's ask_member call: the same refusal and record, and the member carries on", async () => {
    const asked: ModelRequest[] = [];
    let toolResult = "";
    const member = functionModel({
      id: "talk-budget-member",
      respond: async (req) => {
        if (/asks you a question/u.test(req.agent.instructions)) { asked.push(req); return "Use NATS."; }
        const tools = req.messages.filter((m) => m.role === "tool").map((m) => textOf(m.content));
        const offered = req.tools.find((tool) => tool.name === "ask_member");
        if (offered !== undefined && tools.length === 0 && req.messages.some((m) => textOf(m.content).includes("Pick a message queue"))) {
          const ids = (offered.inputSchema["properties"] as Record<string, { enum?: string[] }>)["memberId"]?.enum ?? [];
          return { content: "", toolCalls: [{ id: "call-1", name: "ask_member", arguments: { memberId: ids[0] ?? "nobody", question: "Which queue does the server run?" } }] };
        }
        if (tools.length > 0) toolResult = tools.join(" ");
        return "DRAFT";
      },
    });
    const result = await runSociety("Pick a queue and write the note", CANDIDATES, { societyId: "budget-tool-ask" }, options({
      workerProvider: member, askMember: true, termination: { perSubtaskMs: 60_000, maxWallClockMs: 600_000, maxMessages: 2 },
    }));
    expect(asked).toHaveLength(0);
    expect(toolResult).toContain("No message budget left");
    expect(decisions(result, "society-ask-member-refused")).toEqual([
      expect.objectContaining({ reason: "messageBudget", tool: "ask_member", subtaskId: "pick", messagesUsed: 1, maxMessages: 2, needed: 2 }),
    ]);
  });
});

describe("peerReviewExecutorRevision without a workerProvider says it never revises (N6)", () => {
  it("records society-peer-review-revision-not-run with reason noWorkerProvider; with a workerProvider it does not", async () => {
    const executor: NonNullable<SocietyRuntimeOptions["workerExecutor"]> = async ({ subtaskId }) => `DRAFT ${subtaskId}`;
    const { workerProvider: _model, ...withoutModel } = options({ maxPeerRounds: 1, peerReviewExecutorRevision: true, workerExecutor: executor });
    const alone = await runSociety("Pick a queue and write the note", CANDIDATES, { societyId: "revision-alone" }, withoutModel);
    expect(decisions(alone, "society-peer-review-revision-not-run")).toEqual([
      { type: "society-peer-review-revision-not-run", reason: "noWorkerProvider", societyId: "revision-alone" },
    ]);
    const answered = await runSociety("Pick a queue and write the note", CANDIDATES, { societyId: "revision-answered" }, options({
      maxPeerRounds: 1, peerReviewExecutorRevision: true, workerExecutor: executor,
    }));
    expect(decisions(answered, "society-peer-review-revision-not-run")).toEqual([]);
    const off = await runSociety("Pick a queue and write the note", CANDIDATES, { societyId: "revision-off" }, { ...withoutModel, peerReviewExecutorRevision: false });
    expect(decisions(off, "society-peer-review-revision-not-run")).toEqual([]);
  });
});
