/**
 * Conformance (EMG-04): a society member asks another member a question DURING its own subtask with the
 * `ask_member` tool, and the answer comes back as the tool result. Public `@omega/core` surface only; the
 * members are a scripted model (no model call leaves the process).
 *
 * What the tests pin:
 * - a model-backed member is offered `ask_member` (memberId limited to the other seated members);
 * - the question and its context reach the addressee, who runs once with them (no tools of its own);
 * - the reply is the tool result, so it lands in the asker's artifact before the lane settles;
 * - both messages are `agent.message.sent` events, asker -> addressee and addressee -> asker, linked by `askId`;
 * - they count against `termination.maxMessages` (an ask that does not fit is refused, nobody runs);
 * - the wait is bounded (`replyTimeoutMs`), the member's approval rules apply, and it is on unless `askMember: false`;
 * - `delegate: true` adds `delegate_to_member`, which hands the addressee a piece of work.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createMockDecompositionProvider,
  runSociety,
  type ModelRequest,
  type SocietyRuntimeOptions,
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
// The member writing the release note does not know the version; the other member (who owns the second,
// unrelated lane) does.
const PLAN = [
  { id: "notes", objective: "Write the release note for the version that ships next", role: "explore", dependsOn: [], successCriterion: "names the version" },
  { id: "bugs", objective: "List the bugs fixed this month", role: "review", dependsOn: [], successCriterion: "a list" },
];

const textOf = (content: ModelRequest["messages"][number]["content"]): string =>
  typeof content === "string" ? content : content.map((part) => ("text" in part ? String(part.text) : "")).join("");
const systemOf = (req: ModelRequest): string => [req.agent.instructions, ...req.messages.filter((m) => m.role === "system").map((m) => textOf(m.content))].join("\n");
const lastUser = (req: ModelRequest): string => {
  const users = req.messages.filter((m) => m.role === "user");
  return users.length === 0 ? "" : textOf(users[users.length - 1]!.content);
};
const toolResults = (req: ModelRequest): string[] => req.messages.filter((m) => m.role === "tool").map((m) => textOf(m.content));

interface Log {
  readonly askerRequests: ModelRequest[];
  readonly addresseeRequests: ModelRequest[];
}

/**
 * The asker calls `tool` `asks` times (default once, to the first other member offered), then writes the note
 * from the tool results. `onAsk` runs as the asker's first turn starts; `answerDelayMs` delays its last turn.
 */
function scripted(log: Log, options: {
  readonly tool?: string;
  readonly addresseeDelayMs?: number;
  readonly asks?: number;
  readonly answerDelayMs?: number;
  readonly onAsk?: () => void;
} = {}) {
  const tool = options.tool ?? "ask_member";
  return functionModel({
    id: "talk-scripted",
    respond: async (req) => {
      const sys = systemOf(req);
      if (/asks you a question|hands you a piece of/u.test(sys)) {
        log.addresseeRequests.push(req);
        if (options.addresseeDelayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, options.addresseeDelayMs));
        return "Version 2.4.0 ships next; it adds resumable uploads.";
      }
      if (/Complete subtask bugs/u.test(sys)) return "BUGS FIXED: the upload timeout (#41).";
      if (/Complete subtask notes/u.test(sys)) {
        log.askerRequests.push(req);
        const offered = req.tools.find((t) => t.name === tool);
        if (toolResults(req).length === 0) options.onAsk?.();
        if (toolResults(req).length < (options.asks ?? 1) && offered !== undefined) {
          const ids = ((offered.inputSchema["properties"] as Record<string, { enum?: string[] }>)["memberId"]?.enum) ?? [];
          return {
            content: "",
            toolCalls: [{
              id: `call-ask-${toolResults(req).length + 1}`,
              name: tool,
              arguments: tool === "ask_member"
                ? { memberId: ids[0] ?? "nobody", question: "Which version ships next, and what is its headline change?", context: "I am writing the release note for the next version." }
                : { memberId: ids[0] ?? "nobody", task: "Write the one-line headline for the next version's release note.", context: "The note is for end users." },
            }],
          };
        }
        if (options.answerDelayMs !== undefined) await new Promise((resolve) => setTimeout(resolve, options.answerDelayMs));
        const answer = toolResults(req).join(" ");
        return `Release note. ${answer.length > 0 ? `From my colleague: ${answer}` : "Version unknown."}`;
      }
      return "ok";
    },
  });
}

function options(model: ReturnType<typeof functionModel>, over: Partial<SocietyRuntimeOptions> = {}, plan = PLAN): SocietyRuntimeOptions {
  return {
    roles: ROLES,
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider: createMockDecompositionProvider(plan),
    decompositionAuthority: "fixed",
    workerProvider: model,
    askMember: true,
    ...over,
  };
}

type SentEvent = { kind: string; message?: { id?: string; from?: { id?: string }; to?: { id?: string }; intent?: string; content?: unknown; metadata?: Record<string, unknown> } };
/** The artifact the "notes" owner reported, read from the trace (its response to the coordinator). */
const notesArtifact = (result: Awaited<ReturnType<typeof runSociety>>): string => {
  for (const event of result.trace.events as readonly SentEvent[]) {
    if (event.kind === "agent.message.sent" && event.message?.to?.id === "sr-coordinator" && event.message.metadata?.["subtaskId"] === "notes") {
      return String(event.message.content);
    }
  }
  return "";
};

const askMessages = (result: Awaited<ReturnType<typeof runSociety>>): SentEvent[] =>
  (result.trace.events as readonly SentEvent[]).filter((e) => e.kind === "agent.message.sent" && typeof e.message?.metadata?.["askId"] === "string");

describe("ask_member: a member asks another member mid-task", () => {
  it("offers ask_member, runs the addressee with the question and context, and returns the reply as the tool result", async () => {
    const log: Log = { askerRequests: [], addresseeRequests: [] };
    const result = await runSociety("Ship the release note", CANDIDATES, { societyId: "ask-desk" }, options(scripted(log)));

    expect(result.status).toBe("completed");
    const asker = result.subtaskExecution?.find((lane) => lane.subtaskId === "notes")?.assignee;
    const other = CANDIDATES.map((c) => c.id).find((id) => id !== asker);
    // The tool is offered, addressed to the other seated member only.
    const offered = log.askerRequests[0]?.tools.find((t) => t.name === "ask_member");
    expect(offered).toBeDefined();
    expect((offered!.inputSchema["properties"] as Record<string, { enum?: string[] }>)["memberId"]?.enum).toEqual([other]);
    // The addressee ran once, with the question and the asker's context.
    expect(log.addresseeRequests).toHaveLength(1);
    expect(lastUser(log.addresseeRequests[0]!)).toContain("Which version ships next");
    expect(lastUser(log.addresseeRequests[0]!)).toContain("I am writing the release note");
    expect(systemOf(log.addresseeRequests[0]!)).toContain(`You are agent ${other}`);
    expect(log.addresseeRequests[0]!.tools).toEqual([]);
    // The reply came back to the asker as the tool result, and is in its artifact.
    expect(toolResults(log.askerRequests[1]!).join(" ")).toContain("2.4.0");
    expect(notesArtifact(result)).toContain("From my colleague");
    expect(notesArtifact(result)).toContain("2.4.0");
    // Both messages are attributable in the trace and linked by askId.
    const sent = askMessages(result);
    expect(sent.map((e) => [e.message?.from?.id, e.message?.to?.id, e.message?.intent])).toEqual([
      [asker, other, "request"],
      [other, asker, "response"],
    ]);
    expect(sent[0]?.message?.metadata?.["askId"]).toBe(sent[1]?.message?.metadata?.["askId"]);
    expect(sent[0]?.message?.metadata?.["subtaskId"]).toBe("notes");
    expect(String(sent[1]?.message?.content)).toContain("2.4.0");
  });

  it("counts both messages against termination.maxMessages: an ask that does not fit is refused and nobody runs", async () => {
    const log: Log = { askerRequests: [], addresseeRequests: [] };
    // The dispatch of the lane is message 1; an ask needs 2 more.
    const result = await runSociety("Ship the release note", CANDIDATES, { societyId: "ask-budget" }, options(scripted(log), {
      termination: { maxMessages: 2 },
    }));
    expect(log.addresseeRequests).toHaveLength(0);
    expect(toolResults(log.askerRequests[1]!).join(" ")).toMatch(/maxMessages/u);
    expect(askMessages(result)).toHaveLength(0);
  });

  it("bounds the wait: an addressee slower than replyTimeoutMs gives the asker a timeout result, and the lane still settles", async () => {
    const log: Log = { askerRequests: [], addresseeRequests: [] };
    const started = Date.now();
    const result = await runSociety("Ship the release note", CANDIDATES, { societyId: "ask-slow" }, options(scripted(log, { addresseeDelayMs: 2_000 }), {
      askMember: { replyTimeoutMs: 100 },
    }));
    expect(Date.now() - started).toBeLessThan(1_900);
    expect(result.status).toBe("completed");
    expect(toolResults(log.askerRequests[1]!).join(" ")).toMatch(/did not reply within 100 ms/u);
    // The question is on the record; no reply message was invented.
    expect(askMessages(result).map((e) => e.message?.intent)).toEqual(["request"]);
  });

  it("applies the member's approval rules: a denied ask never reaches the addressee", async () => {
    const log: Log = { askerRequests: [], addresseeRequests: [] };
    const asked: string[] = [];
    await runSociety("Ship the release note", CANDIDATES, { societyId: "ask-approval" }, options(scripted(log), {
      memberApproval: {
        approvalRequired: (tool) => (tool?.name === "ask_member" ? "asking a colleague needs the lead's approval" : undefined),
        approveTool: (request) => { asked.push(request.toolName); return { approved: false, reason: "not now" }; },
      },
    }));
    expect(asked).toEqual(["ask_member"]);
    expect(log.addresseeRequests).toHaveLength(0);
    expect(toolResults(log.askerRequests[1]!).join(" ")).toContain("not now");
  });

  it("is on by default: unset offers ask_member with the default bound and no delegate_to_member", async () => {
    const log: Log = { askerRequests: [], addresseeRequests: [] };
    const { askMember: _on, ...rest } = options(scripted(log));
    await runSociety("Ship the release note", CANDIDATES, { societyId: "ask-default-on" }, rest);
    expect(log.askerRequests[0]?.tools.map((tool) => tool.name)).toEqual(["ask_member"]);
    expect(log.askerRequests[0]!.agent.instructions).not.toContain("askMember is off");
    expect(log.addresseeRequests.length).toBeGreaterThan(0);
  });

  it("askMember: false turns it off: the members get no tool and are told why", async () => {
    const log: Log = { askerRequests: [], addresseeRequests: [] };
    await runSociety("Ship the release note", CANDIDATES, { societyId: "ask-off" }, options(scripted(log), { askMember: false }));
    expect(log.askerRequests[0]?.tools).toEqual([]);
    expect(systemOf(log.askerRequests[0]!)).not.toContain("ask_member");
    // The member is told, in one line, that it cannot ask and why.
    expect(log.askerRequests[0]!.agent.instructions).toMatch(/ You cannot ask other members in this run: askMember is off\.$/u);
    expect(log.addresseeRequests).toHaveLength(0);
  });

  it("delegate: true also offers delegate_to_member, which runs the addressee on the handed-over work", async () => {
    const log: Log = { askerRequests: [], addresseeRequests: [] };
    const result = await runSociety("Ship the release note", CANDIDATES, { societyId: "ask-delegate" }, options(scripted(log, { tool: "delegate_to_member" }), {
      askMember: { delegate: true },
    }));
    expect(log.askerRequests[0]?.tools.map((t) => t.name).sort()).toEqual(["ask_member", "delegate_to_member"]);
    expect(log.addresseeRequests).toHaveLength(1);
    expect(systemOf(log.addresseeRequests[0]!)).toMatch(/hands you a piece of/u);
    expect(lastUser(log.addresseeRequests[0]!)).toContain("Write the one-line headline");
    expect(askMessages(result).map((e) => e.message?.intent)).toEqual(["delegation", "response"]);
    expect(notesArtifact(result)).toContain("2.4.0");
  });

  it("a successful ask uses 2 messages of termination.maxMessages: with 3, the next lane has none left to start", async () => {
    const log: Log = { askerRequests: [], addresseeRequests: [] };
    // The "notes" dispatch is message 1 and its ask messages 2 and 3, so "bugs" cannot be dispatched.
    const result = await runSociety("Ship the release note", CANDIDATES, { societyId: "ask-count" }, options(scripted(log), {
      termination: { maxMessages: 3 },
    }));
    expect(askMessages(result).map((e) => e.message?.intent)).toEqual(["request", "response"]);
    expect(notesArtifact(result)).toContain("2.4.0");
    expect(result.terminatedBy).toBe("maxMessages:3");
    expect(result.subtaskExecution?.find((lane) => lane.subtaskId === "bugs")?.state).not.toBe("done");
  });

  it("stops at maxAsksPerSubtask: the ask past the limit is a failed tool result and the addressee does not run again", async () => {
    const log: Log = { askerRequests: [], addresseeRequests: [] };
    await runSociety("Ship the release note", CANDIDATES, { societyId: "ask-limit" }, options(scripted(log, { asks: 2 }), {
      askMember: { maxAsksPerSubtask: 1 },
    }));
    expect(log.addresseeRequests).toHaveLength(1);
    const results = toolResults(log.askerRequests[2]!);
    expect(results).toHaveLength(2);
    expect(results[0]).toContain("2.4.0");
    expect(results[1]).toContain("Ask limit reached: 1 per subtask");
  });

  it("caps the reply wait by the asker's remaining subtask time, not only replyTimeoutMs", async () => {
    const log: Log = { askerRequests: [], addresseeRequests: [] };
    // The injected clock jumps 59 s once the asker starts, so its 60 s subtask has about 1 s left when it asks.
    let skewMs = 0;
    const result = await runSociety("Ship the release note", CANDIDATES, { societyId: "ask-capped" }, options(
      scripted(log, { addresseeDelayMs: 2_000, onAsk: () => { skewMs = 59_000; } }),
      { clock: () => Date.now() + skewMs, termination: { perSubtaskMs: 60_000, maxWallClockMs: 600_000 } },
    ));
    expect(result.status).toBe("completed");
    const waited = /did not reply within (\d+) ms/u.exec(toolResults(log.askerRequests[1]!).join(" "));
    expect(waited).not.toBeNull();
    expect(Number(waited![1])).toBeLessThanOrEqual(1_000);
  });

  it("does not record a reply that arrives after the wait, even while the asker's lane is still running", async () => {
    const log: Log = { askerRequests: [], addresseeRequests: [] };
    const result = await runSociety("Ship the release note", CANDIDATES, { societyId: "ask-late" }, options(
      scripted(log, { addresseeDelayMs: 200, answerDelayMs: 500 }),
      { askMember: { replyTimeoutMs: 50 } },
    ));
    expect(result.status).toBe("completed");
    expect(log.addresseeRequests).toHaveLength(1);
    // The wait's end stops the addressee's turn, so its reply never reaches the asker or the trace.
    expect(log.addresseeRequests[0]!.signal?.aborted).toBe(true);
    expect(toolResults(log.askerRequests[1]!).join(" ")).toMatch(/did not reply within 50 ms/u);
    expect(askMessages(result).map((e) => e.message?.intent)).toEqual(["request"]);
  });

  it("gives the addressee its own finished work in this run", async () => {
    const log: Log = { askerRequests: [], addresseeRequests: [] };
    // "bugs" runs first, so its owner has finished work when the "notes" owner asks it.
    const result = await runSociety("Ship the release note", CANDIDATES, { societyId: "ask-own-work" }, options(scripted(log), {}, [PLAN[1]!, PLAN[0]!]));
    const owners = Object.fromEntries((result.subtaskExecution ?? []).map((lane) => [lane.subtaskId, lane.assignee]));
    expect(owners["bugs"]).not.toBe(owners["notes"]);
    expect(log.addresseeRequests).toHaveLength(1);
    expect(lastUser(log.addresseeRequests[0]!)).toContain("YOUR FINISHED WORK IN THIS SOCIETY:\nbugs: BUGS FIXED: the upload timeout (#41).");
  });

  it("projects both ask messages onto the durable ledger with durableDispatch", async () => {
    const recorded = async (askMember: boolean): Promise<number> => {
      const queueFilePath = join(mkdtempSync(join(tmpdir(), "omega-society-ask-")), "queue", "events.jsonl");
      const result = await runSociety("Ship the release note", CANDIDATES, { societyId: "ask-durable", tenantId: "ask-tenant" }, options(
        scripted({ askerRequests: [], addresseeRequests: [] }),
        { askMember, durableDispatch: { enabled: true, queueFilePath } },
      ));
      return result.durableDispatch?.messagesRecorded ?? -1;
    };
    const without = await recorded(false);
    expect(without).toBeGreaterThanOrEqual(0);
    expect(await recorded(true)).toBe(without + 2);
  });

  it("says so in the trace when askMember cannot act: no workerProvider to answer, placeholder workers or a debate", async () => {
    type Decision = { kind: string; metadata?: Record<string, unknown> };
    const notices = (result: Awaited<ReturnType<typeof runSociety>>): unknown[] =>
      (result.trace.events as readonly Decision[]).filter((e) => e.kind === "agent.society.decision" && e.metadata?.["type"] === "society-ask-member-not-offered")
        .map((e) => e.metadata?.["reason"]);
    const log: Log = { askerRequests: [], addresseeRequests: [] };
    const { workerProvider: _model, ...noModel } = options(scripted(log));
    // An executor member asks through context.askMember (society-executor-ask.test.ts), so with a workerProvider
    // to answer there is no notice; with none there is.
    const executor = await runSociety("Ship the release note", CANDIDATES, { societyId: "ask-inert-exec" }, { ...noModel,
      workerExecutor: async ({ subtaskId }) => `${subtaskId} done`,
    });
    const placeholders = await runSociety("Ship the release note", CANDIDATES, { societyId: "ask-inert-placeholder" }, { ...noModel, placeholderWorkers: true });
    const debate = await runSociety("Ship the release note", CANDIDATES, { societyId: "ask-inert-debate" }, options(scripted(log), { assignmentPolicy: "debate", debateFanOut: 2, debateRounds: 1 }));
    expect([notices(executor), notices(placeholders), notices(debate)]).toEqual([["noWorkerProvider"], ["placeholderWorkers"], ["debate"]]);
    expect(notices(await runSociety("Ship the release note", CANDIDATES, { societyId: "ask-exec-acts" }, options(scripted(log), {
      workerExecutor: async ({ subtaskId }) => `${subtaskId} done`,
    })))).toEqual([]);
    expect(log.addresseeRequests).toHaveLength(0);
    // Where it acts, no notice is recorded.
    expect(notices(await runSociety("Ship the release note", CANDIDATES, { societyId: "ask-acts" }, options(scripted(log))))).toEqual([]);
  });

  it("records no not-offered notice when askMember was not set: the default is not a request", async () => {
    const log: Log = { askerRequests: [], addresseeRequests: [] };
    const { workerProvider: _model, askMember: _on, ...rest } = options(scripted(log));
    const result = await runSociety("Ship the release note", CANDIDATES, { societyId: "ask-default-quiet" }, { ...rest, placeholderWorkers: true });
    const types = (result.trace.events as readonly { kind: string; metadata?: Record<string, unknown> }[])
      .filter((e) => e.kind === "agent.society.decision").map((e) => e.metadata?.["type"]);
    expect(types).not.toContain("society-ask-member-not-offered");
  });

  it("tells a model member that cannot ask why, in one line: one member, a debate", async () => {
    const one: Log = { askerRequests: [], addresseeRequests: [] };
    await runSociety("Ship the release note", [CANDIDATES[0]!], { societyId: "ask-one" }, options(scripted(one), { roles: [ROLES[0]!] }));
    expect(one.askerRequests[0]?.tools).toEqual([]);
    expect(one.askerRequests[0]!.agent.instructions).toMatch(/ You cannot ask other members in this run: you are the only member of this society\.$/u);
    const debate: Log = { askerRequests: [], addresseeRequests: [] };
    await runSociety("Ship the release note", CANDIDATES, { societyId: "ask-debate-note" }, options(scripted(debate), { assignmentPolicy: "debate", debateFanOut: 2, debateRounds: 1 }));
    expect(debate.askerRequests.length).toBeGreaterThan(0);
    for (const req of debate.askerRequests) {
      expect(req.tools).toEqual([]);
      expect(req.agent.instructions).toMatch(/ You cannot ask other members in this run: members do not ask each other during a debate\.$/u);
    }
  });

  it("refuses an askMember setting that is not a positive whole number", async () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      await expect(runSociety("x", CANDIDATES, {}, options(scripted({ askerRequests: [], addresseeRequests: [] }), { askMember: { maxAsksPerSubtask: bad } })))
        .rejects.toThrow(RangeError);
      await expect(runSociety("x", CANDIDATES, {}, options(scripted({ askerRequests: [], addresseeRequests: [] }), { askMember: { replyTimeoutMs: bad } })))
        .rejects.toThrow(RangeError);
    }
  });
});
