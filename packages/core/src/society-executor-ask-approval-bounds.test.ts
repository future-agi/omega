/**
 * Conformance (lead ruling 261 (3c), the SOC-T2-TALK-b-c check's L1): the bounds of the approval an executor's ask
 * (`context.askMember`) waits for under the asker's `memberApproval`.
 *  - An abort of the run while the approval is pending ends the wait at once: nothing is sent and the addressee
 *    does not run, however long the approval would have taken.
 *  - The time the approval took comes off the reply wait (`askMember.replyTimeoutMs`).
 *  - With fewer than 2 messages left under `termination.maxMessages`, nobody is asked: the ask is refused for its
 *    budget, and the refusal is recorded with reason `messageBudget`.
 *  - An approval that edits `context` sends the edited context, not the original.
 * Public `@omega/core` surface, scripted models, no network.
 */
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
const PLAN = [
  { id: "notes", objective: "Write the release note for the version that ships next", role: "explore", dependsOn: [], successCriterion: "names the version" },
  { id: "bugs", objective: "List the bugs fixed this month", role: "review", dependsOn: [], successCriterion: "a list" },
];
const REPLY = "Version 2.4.0 ships next.";
const QUESTION = "Which version ships next?";
const STOPPED = "The subtask was stopped before the ask was sent.";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const textOf = (req: ModelRequest): string =>
  req.messages.map((m) => (typeof m.content === "string" ? m.content : m.content.map((part) => ("text" in part ? String(part.text) : "")).join(""))).join("\n");

/** The workerProvider: answers an ask after `replyAfterMs`, recording that the addressee ran. */
function model(addressee: ModelRequest[], replyAfterMs = 0) {
  return functionModel({
    id: "ask-approval-bounds-scripted",
    respond: async (req) => {
      if (/asks you a question|hands you a piece of/u.test(req.agent.instructions)) {
        addressee.push(req);
        if (replyAfterMs > 0) await sleep(replyAfterMs);
        return REPLY;
      }
      return "ok";
    },
  });
}

interface Seen { readonly results: unknown[]; readonly errors: string[] }
const fresh = (): Seen => ({ results: [], errors: [] });

/** The "notes" executor asks the first peer once through context.askMember. */
function askingExecutor(seen: Seen, context = "I am writing the release note."): NonNullable<SocietyRuntimeOptions["workerExecutor"]> {
  return async ({ subtaskId, context: executorContext }) => {
    if (subtaskId !== "notes") return "BUGS FIXED: the upload timeout (#41).";
    try {
      seen.results.push(await executorContext.askMember!(executorContext.askMemberPeers![0]!.id, QUESTION, context));
    } catch (error) {
      seen.errors.push(error instanceof Error ? error.message : String(error));
    }
    return "Release note.";
  };
}

function options(addressee: ModelRequest[], over: Partial<SocietyRuntimeOptions>): SocietyRuntimeOptions {
  return {
    roles: ROLES,
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider: createMockDecompositionProvider(PLAN),
    decompositionAuthority: "fixed",
    workerProvider: model(addressee),
    askMember: true,
    termination: { perSubtaskMs: 60_000, maxWallClockMs: 600_000 },
    ...over,
  };
}

type Event = { kind: string; message?: { metadata?: Record<string, unknown> }; metadata?: Record<string, unknown> };
const events = (result: Awaited<ReturnType<typeof runSociety>>): Event[] => result.trace.events as unknown as Event[];
const refusals = (result: Awaited<ReturnType<typeof runSociety>>): Record<string, unknown>[] =>
  events(result).filter((e) => e.kind === "agent.society.decision" && e.metadata?.["type"] === "society-ask-member-refused").map((e) => e.metadata!);

describe("the approval an executor's ask waits for: abort, time, budget and edits", () => {
  it("an abort of the run while the approval is pending ends the wait at once: nothing is sent, the addressee does not run", async () => {
    const addressee: ModelRequest[] = [];
    const controller = new AbortController();
    const caught: { readonly message: string; readonly approvalSettled: boolean }[] = [];
    let asked = 0;
    let approvalSettled = false;
    const run = runSociety("Ship the release note", CANDIDATES, { societyId: "exec-ask-approval-abort" }, options(addressee, {
      signal: controller.signal,
      memberApproval: {
        approvalRiskThreshold: "low",
        approveTool: async () => {
          asked += 1;
          setTimeout(() => controller.abort(), 20);
          await sleep(1_000);
          approvalSettled = true;
          return { approved: true };
        },
      },
      workerExecutor: async ({ subtaskId, context }) => {
        if (subtaskId !== "notes") return "BUGS FIXED: the upload timeout (#41).";
        try {
          await context.askMember!(context.askMemberPeers![0]!.id, QUESTION);
        } catch (error) {
          caught.push({ message: error instanceof Error ? error.message : String(error), approvalSettled });
        }
        return "Release note.";
      },
    }));
    await run.catch(() => undefined);
    // The executor's catch runs on the abort, well before the approval's 1 s would end.
    for (let i = 0; i < 50 && caught.length === 0; i++) await sleep(10);
    expect(asked).toBe(1);
    expect(caught).toEqual([{ message: STOPPED, approvalSettled: false }]);
    expect(addressee).toHaveLength(0);
  });

  it("the time the approval took comes off the reply wait", async () => {
    const addressee: ModelRequest[] = [];
    const seen = fresh();
    await runSociety("Ship the release note", CANDIDATES, { societyId: "exec-ask-approval-time" }, options(addressee, {
      workerProvider: model(addressee, 400),
      askMember: { replyTimeoutMs: 500 },
      memberApproval: { approvalRiskThreshold: "low", approveTool: async () => { await sleep(300); return { approved: true }; } },
      workerExecutor: askingExecutor(seen),
    }));
    // 500 ms less an approval of at least 300 ms leaves about 200 ms, so a reply after 400 ms misses the wait.
    expect(addressee).toHaveLength(1);
    expect(seen.results).toEqual([]);
    expect(seen.errors).toHaveLength(1);
    const waited = /^cy did not reply within (\d+) ms\.$/u.exec(seen.errors[0]!);
    expect(waited).not.toBeNull();
    expect(Number(waited![1])).toBeGreaterThanOrEqual(1);
    expect(Number(waited![1])).toBeLessThanOrEqual(210);
  });

  it("with fewer than 2 messages left nobody is asked: the ask is refused for its budget and recorded", async () => {
    const addressee: ModelRequest[] = [];
    const seen = fresh();
    let asked = 0;
    const result = await runSociety("Ship the release note", CANDIDATES, { societyId: "exec-ask-approval-budget" }, options(addressee, {
      termination: { perSubtaskMs: 60_000, maxWallClockMs: 600_000, maxMessages: 2 },
      memberApproval: { approvalRiskThreshold: "low", approveTool: () => { asked += 1; return { approved: true }; } },
      workerExecutor: askingExecutor(seen),
    }));
    expect(asked).toBe(0);
    expect(addressee).toHaveLength(0);
    expect(seen.errors).toEqual([
      "No message budget left for cy's reply: the society has used 1 of its termination.maxMessages (2), and an ask is 2 messages.",
    ]);
    const recorded = refusals(result);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ reason: "messageBudget", tool: "ask_member", askerId: "ana", memberId: "cy", messagesUsed: 1, maxMessages: 2, needed: 2 });
  });

  it("an approval that edits context sends the edited context, not the original", async () => {
    const addressee: ModelRequest[] = [];
    const seen = fresh();
    await runSociety("Ship the release note", CANDIDATES, { societyId: "exec-ask-approval-context" }, options(addressee, {
      memberApproval: {
        approvalRiskThreshold: "low",
        approveTool: (request) => ({ approved: true, arguments: { ...request.arguments, context: "Only the version number is needed." } }),
      },
      workerExecutor: askingExecutor(seen, "Draft context: the whole changelog."),
    }));
    expect(seen.errors).toEqual([]);
    expect(addressee).toHaveLength(1);
    expect(textOf(addressee[0]!)).toContain("Only the version number is needed.");
    expect(textOf(addressee[0]!)).not.toContain("the whole changelog");
  });
});
