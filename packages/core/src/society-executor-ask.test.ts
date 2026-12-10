/**
 * Conformance: a society member run through a `workerExecutor` can ask another member while it
 * works. Its executor context carries `askMember(memberId, question, context)`, which runs the addressee once and
 * resolves `{ memberId, reply }` under the bounds of the `ask_member` tool: `maxAsksPerSubtask`, a wait of
 * `replyTimeoutMs` capped by the subtask's remaining time, 2 messages against `termination.maxMessages`, two
 * `agent.message.sent` events linked by `askId` and 2 durable ledger messages. `createSocietyExecutorAskTools`
 * turns it into the `ask_member` tool an executor offers its member, and a member that cannot ask is told why in
 * one line (`askMemberUnavailable`, `societyExecutorAskNote`). Public `@omega/core` surface; scripted models.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createMockDecompositionProvider,
  createSocietyExecutorAskTools,
  runSociety,
  societyCannotAskNote,
  societyExecutorAskNote,
  type ModelRequest,
  type SocietyRuntimeOptions,
  type SocietyWorkerExecutorContext,
  type ToolExecutionContext,
} from "./index.js";
import { createMockEmergenceProvider, functionModel } from "./testing.js";

const CANDIDATES = [
  { id: "ana", name: "Ana", capabilities: "research gather information explore planning" },
  { id: "cy", name: "Cy", capabilities: "test verify validate critic review" },
];
const ROLES = [
  { name: "researcher", description: "research planning", required: true },
  { name: "critic", description: "test verify validate", required: true },
];
const PLAN = [
  { id: "notes", objective: "Write the release note for the version that ships next", role: "explore", dependsOn: [], successCriterion: "names the version" },
  { id: "bugs", objective: "List the bugs fixed this month", role: "review", dependsOn: [], successCriterion: "a list" },
];
const CTX = {} as ToolExecutionContext;

const textOf = (content: ModelRequest["messages"][number]["content"]): string =>
  typeof content === "string" ? content : content.map((part) => ("text" in part ? String(part.text) : "")).join("");
const lastUser = (req: ModelRequest): string => {
  const users = req.messages.filter((m) => m.role === "user");
  return users.length === 0 ? "" : textOf(users[users.length - 1]!.content);
};

/** The addressee's model: it answers the release question, after `delayMs` when set. */
function addresseeModel(addressee: ModelRequest[], delayMs?: number) {
  return functionModel({
    id: "executor-ask-scripted",
    respond: async (req) => {
      if (/asks you a question|hands you a piece of/u.test(req.agent.instructions)) {
        addressee.push(req);
        if (delayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, delayMs));
        return "Version 2.4.0 ships next; it adds resumable uploads.";
      }
      return "ok";
    },
  });
}

interface Seen { readonly contexts: Map<string, SocietyWorkerExecutorContext>; readonly results: unknown[]; readonly errors: string[] }

/** The "notes" executor asks the first peer `asks` times (each through context.askMember) and writes the note. */
function askingExecutor(seen: Seen, options: { readonly asks?: number; readonly beforeAsk?: () => void; readonly delegate?: boolean } = {}): NonNullable<SocietyRuntimeOptions["workerExecutor"]> {
  return async ({ subtaskId, context }) => {
    seen.contexts.set(subtaskId, context);
    if (subtaskId !== "notes") return "BUGS FIXED: the upload timeout (#41).";
    const replies: string[] = [];
    for (let i = 0; i < (options.asks ?? 1); i++) {
      options.beforeAsk?.();
      const ask = options.delegate === true ? context.delegateToMember : context.askMember;
      try {
        const result = await ask!(context.askMemberPeers![0]!.id, "Which version ships next, and what is its headline change?", "I am writing the release note.");
        seen.results.push(result);
        replies.push(result.reply);
      } catch (error) {
        seen.errors.push(error instanceof Error ? error.message : String(error));
      }
    }
    return `Release note. ${replies.length > 0 ? `From my colleague: ${replies.join(" ")}` : "Version unknown."}`;
  };
}

function options(model: ReturnType<typeof functionModel> | undefined, executor: NonNullable<SocietyRuntimeOptions["workerExecutor"]>, over: Partial<SocietyRuntimeOptions> = {}): SocietyRuntimeOptions {
  return {
    roles: ROLES,
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider: createMockDecompositionProvider(PLAN),
    decompositionAuthority: "fixed",
    ...(model !== undefined ? { workerProvider: model } : {}),
    workerExecutor: executor,
    askMember: true,
    ...over,
  };
}

type SentEvent = { kind: string; message?: { id?: string; from?: { id?: string }; to?: { id?: string }; intent?: string; content?: unknown; metadata?: Record<string, unknown> }; metadata?: Record<string, unknown> };
const askMessages = (result: Awaited<ReturnType<typeof runSociety>>): SentEvent[] =>
  (result.trace.events as unknown as SentEvent[]).filter((e) => e.kind === "agent.message.sent" && typeof e.message?.metadata?.["askId"] === "string");
const notesArtifact = (result: Awaited<ReturnType<typeof runSociety>>): string => {
  for (const event of result.trace.events as unknown as SentEvent[]) {
    if (event.kind === "agent.message.sent" && event.message?.to?.id === "sr-coordinator" && event.message.metadata?.["subtaskId"] === "notes") return String(event.message.content);
  }
  return "";
};
const notices = (result: Awaited<ReturnType<typeof runSociety>>): unknown[] =>
  (result.trace.events as unknown as SentEvent[]).filter((e) => e.kind === "agent.society.decision" && e.metadata?.["type"] === "society-ask-member-not-offered").map((e) => e.metadata?.["reason"]);
const fresh = (): Seen => ({ contexts: new Map(), results: [], errors: [] });

describe("an executor member asks another member through context.askMember", () => {
  it("runs the addressee once with the question and resolves { memberId, reply }, which the executor uses", async () => {
    const addressee: ModelRequest[] = [];
    const seen = fresh();
    const result = await runSociety("Ship the release note", CANDIDATES, { societyId: "exec-ask" }, options(addresseeModel(addressee), askingExecutor(seen)));
    const context = seen.contexts.get("notes")!;
    const asker = (result.subtaskExecution ?? []).find((lane) => lane.subtaskId === "notes")!.assignee;
    const other = CANDIDATES.find((c) => c.id !== asker)!.id;
    expect(context.askMemberPeers?.map((peer) => peer.id)).toEqual([other]);
    expect(context.askMemberUnavailable).toBeUndefined();
    expect(context.delegateToMember).toBeUndefined();
    expect(seen.results).toEqual([{ memberId: other, reply: "Version 2.4.0 ships next; it adds resumable uploads." }]);
    expect(addressee).toHaveLength(1);
    expect(lastUser(addressee[0]!)).toContain(`QUESTION FROM ${asker}:\nWhich version ships next`);
    expect(lastUser(addressee[0]!)).toContain(`CONTEXT FROM ${asker}:\nI am writing the release note.`);
    expect(addressee[0]!.tools).toEqual([]);
    expect(notesArtifact(result)).toContain("2.4.0");
    // Two agent.message.sent events, asker -> addressee then back, linked by askId.
    const messages = askMessages(result);
    expect(messages.map((e) => [e.message?.from?.id, e.message?.to?.id, e.message?.intent])).toEqual([[asker, other, "request"], [other, asker, "response"]]);
    expect(messages[0]!.message?.metadata?.["askId"]).toBe(messages[1]!.message?.metadata?.["askId"]);
    expect(messages[1]!.message?.metadata?.["inReplyTo"]).toBe(messages[0]!.message?.id);
    expect(notices(result)).toEqual([]);
  });

  it("stops at maxAsksPerSubtask: the ask past the limit rejects and the addressee does not run again", async () => {
    const addressee: ModelRequest[] = [];
    const seen = fresh();
    await runSociety("Ship the release note", CANDIDATES, { societyId: "exec-ask-limit" }, options(addresseeModel(addressee), askingExecutor(seen, { asks: 2 }), {
      askMember: { maxAsksPerSubtask: 1 },
    }));
    expect(addressee).toHaveLength(1);
    expect(seen.results).toHaveLength(1);
    expect(seen.errors).toEqual(["Ask limit reached: 1 per subtask. Finish with what you have."]);
  });

  it("rejects an unknown memberId and an empty question before anyone runs; neither uses up an ask", async () => {
    const addressee: ModelRequest[] = [];
    const errors: string[] = [];
    const replies: string[] = [];
    const executor: NonNullable<SocietyRuntimeOptions["workerExecutor"]> = async ({ subtaskId, context }) => {
      if (subtaskId !== "notes") return "BUGS FIXED: the upload timeout (#41).";
      const peer = context.askMemberPeers![0]!.id;
      for (const [memberId, question] of [["nobody", "Which version ships next?"], [peer, "   "], [peer, ""]] as const) {
        try {
          await context.askMember!(memberId, question);
        } catch (error) {
          errors.push(error instanceof Error ? error.message : String(error));
        }
      }
      replies.push((await context.askMember!(peer, "Which version ships next?")).reply);
      return `Release note. From my colleague: ${replies.join(" ")}`;
    };
    await runSociety("Ship the release note", CANDIDATES, { societyId: "exec-ask-reject" }, options(addresseeModel(addressee), executor, {
      askMember: { maxAsksPerSubtask: 1 },
    }));
    expect(errors).toHaveLength(3);
    expect(errors[0]).toMatch(/^memberId must be one of: (ana|cy)\.$/u);
    expect(errors.slice(1)).toEqual(["question must be a non-empty string.", "question must be a non-empty string."]);
    // Only the valid ask ran the addressee, and it was still within maxAsksPerSubtask: 1.
    expect(addressee).toHaveLength(1);
    expect(replies).toEqual(["Version 2.4.0 ships next; it adds resumable uploads."]);
  });

  it("counts both messages against termination.maxMessages: an ask that does not fit rejects and nobody runs", async () => {
    const addressee: ModelRequest[] = [];
    const seen = fresh();
    // The "notes" dispatch is message 1; with maxMessages 2 only one is left, and an ask is 2.
    await runSociety("Ship the release note", CANDIDATES, { societyId: "exec-ask-budget" }, options(addresseeModel(addressee), askingExecutor(seen), {
      termination: { maxMessages: 2 },
    }));
    expect(addressee).toHaveLength(0);
    expect(seen.errors[0]).toMatch(/No message budget left .*an ask is 2 messages/u);
  });

  it("a successful ask uses 2 messages: with 3, the next lane has none left to start", async () => {
    const seen = fresh();
    const result = await runSociety("Ship the release note", CANDIDATES, { societyId: "exec-ask-count" }, options(addresseeModel([]), askingExecutor(seen), {
      termination: { maxMessages: 3 },
    }));
    expect(seen.results).toHaveLength(1);
    expect(result.terminatedBy).toBe("maxMessages:3");
    expect(result.subtaskExecution?.find((lane) => lane.subtaskId === "bugs")?.state).not.toBe("done");
  });

  it("caps the wait by the subtask's remaining time: a slow addressee is a rejection that names the wait", async () => {
    const addressee: ModelRequest[] = [];
    const seen = fresh();
    // The injected clock jumps 59 s just before the ask, so the 60 s subtask has about 1 s left.
    let skewMs = 0;
    const result = await runSociety("Ship the release note", CANDIDATES, { societyId: "exec-ask-capped" }, options(addresseeModel(addressee, 2_000), askingExecutor(seen, { beforeAsk: () => { skewMs = 59_000; } }), {
      clock: () => Date.now() + skewMs, termination: { perSubtaskMs: 60_000, maxWallClockMs: 600_000 },
    }));
    expect(result.status).toBe("completed");
    const waited = /did not reply within (\d+) ms/u.exec(seen.errors.join(" "));
    expect(waited).not.toBeNull();
    expect(Number(waited![1])).toBeLessThanOrEqual(1_000);
    // The wait's end stops the addressee's turn: its reply is never recorded.
    expect(addressee[0]!.signal?.aborted).toBe(true);
    expect(askMessages(result).map((e) => e.message?.intent)).toEqual(["request"]);
  });

  it("projects both ask messages onto the durable ledger with durableDispatch", async () => {
    const recorded = async (askMember: boolean): Promise<number> => {
      const queueFilePath = join(mkdtempSync(join(tmpdir(), "omega-society-exec-ask-")), "queue", "events.jsonl");
      const result = await runSociety("Ship the release note", CANDIDATES, { societyId: "exec-ask-durable", tenantId: "exec-ask-tenant" }, options(addresseeModel([]), askingExecutor(fresh()), {
        askMember, durableDispatch: { enabled: true, queueFilePath },
      }));
      return result.durableDispatch?.messagesRecorded ?? -1;
    };
    const without = await recorded(false);
    expect(without).toBeGreaterThanOrEqual(0);
    expect(await recorded(true)).toBe(without + 2);
  });

  it("delegate: true also sets delegateToMember, which hands the addressee a piece of the work", async () => {
    const addressee: ModelRequest[] = [];
    const seen = fresh();
    const result = await runSociety("Ship the release note", CANDIDATES, { societyId: "exec-ask-delegate" }, options(addresseeModel(addressee), askingExecutor(seen, { delegate: true }), {
      askMember: { delegate: true },
    }));
    expect(addressee).toHaveLength(1);
    expect(addressee[0]!.agent.instructions).toMatch(/hands you a piece of/u);
    expect(askMessages(result).map((e) => e.message?.intent)).toEqual(["delegation", "response"]);
  });
});

describe("createSocietyExecutorAskTools and societyExecutorAskNote", () => {
  it("offer context.askMember as the ask_member tool, whose result is { memberId, reply }", async () => {
    const asked: unknown[][] = [];
    const context = {
      askMember: async (memberId: string, question: string, extra?: string) => { asked.push([memberId, question, extra]); return { memberId, reply: "2.4.0" }; },
      askMemberPeers: [{ id: "cy", role: "critic" }],
    };
    const tools = createSocietyExecutorAskTools(context);
    expect(tools.map((tool) => tool.name)).toEqual(["ask_member"]);
    const schema = tools[0]!.inputSchema["properties"] as Record<string, { enum?: string[] }>;
    expect(schema["memberId"]?.enum).toEqual(["cy"]);
    expect(await tools[0]!.execute({ memberId: "cy", question: "Which version?", context: "release note" }, CTX)).toEqual({ memberId: "cy", reply: "2.4.0" });
    expect(asked).toEqual([["cy", "Which version?", "release note"]]);
    await expect(Promise.resolve().then(() => tools[0]!.execute({ memberId: "nobody", question: "x" }, CTX))).rejects.toThrow("memberId must be one of: cy.");
    expect(societyExecutorAskNote(context, true)).toBe("If you need information or a check from another member (cy (critic)), call ask_member; their answer comes back as the tool result.");
    expect(societyExecutorAskNote(context, false)).toBe("You cannot ask other members in this run: this member's executor does not offer the ask_member tool.");
  });

  it("offer nothing and say why when the context cannot ask", () => {
    const context = { askMemberUnavailable: "askMember is off" };
    expect(createSocietyExecutorAskTools(context)).toEqual([]);
    expect(societyExecutorAskNote(context, true)).toBe("You cannot ask other members in this run: askMember is off.");
    expect(societyCannotAskNote("you are the only member of this society.")).toBe("You cannot ask other members in this run: you are the only member of this society.");
  });
});

describe("a member that cannot ask is told why, never offered an ask that does nothing", () => {
  it("names the reason in the executor context: askMember off, one member, a debate, no workerProvider to answer", async () => {
    const seenOff = fresh();
    await runSociety("Ship the release note", CANDIDATES, { societyId: "exec-ask-off" }, options(addresseeModel([]), askingExecutor(seenOff, { asks: 0 }), { askMember: false }));
    expect(seenOff.contexts.get("notes")?.askMemberUnavailable).toBe("askMember is off");
    expect(seenOff.contexts.get("notes")?.askMember).toBeUndefined();

    const seenOne = fresh();
    const one = await runSociety("Ship the release note", [CANDIDATES[0]!], { societyId: "exec-ask-one" }, options(addresseeModel([]), askingExecutor(seenOne, { asks: 0 }), {
      roles: [ROLES[0]!],
    }));
    expect(seenOne.contexts.get("notes")?.askMemberUnavailable).toBe("you are the only member of this society");
    expect(notices(one)).toEqual(["singleMember"]);

    const seenDebate = fresh();
    const debate = await runSociety("Ship the release note", CANDIDATES, { societyId: "exec-ask-debate" }, options(addresseeModel([]), askingExecutor(seenDebate, { asks: 0 }), {
      assignmentPolicy: "debate", debateFanOut: 2, debateRounds: 1,
    }));
    expect(seenDebate.contexts.get("notes")?.askMemberUnavailable).toBe("members do not ask each other during a debate");
    expect(notices(debate)).toEqual(["debate"]);

    const seenNoModel = fresh();
    const noModel = await runSociety("Ship the release note", CANDIDATES, { societyId: "exec-ask-no-model" }, options(undefined, askingExecutor(seenNoModel, { asks: 0 })));
    expect(seenNoModel.contexts.get("notes")?.askMemberUnavailable).toBe("the society has no workerProvider to answer a question");
    expect(notices(noModel)).toEqual(["noWorkerProvider"]);
  });
});
