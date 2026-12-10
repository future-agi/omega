/**
 * Conformance: an ask a member's executor makes from code (`context.askMember`) runs under the
 * ASKER's `memberApproval`, as a model member's `ask_member` call does. When those settings require approval for it,
 * the ask waits for `approveTool` before anything happens: the addressee does not run, and no `agent.message.sent`
 * event or durable ledger message exists until the decision. A refusal rejects with the documented message, is
 * recorded as an `agent.society.decision` event of type `society-ask-member-refused` (reason `approval`) and does
 * not use up `maxAsksPerSubtask`. Lead ruling 310 (6): an `approveTool` that throws is a refusal too, recorded with
 * the error's message only (`Tool approval failed: <message>`). Lead ruling 413: so is one that returns no decision
 * (anything but an object whose `approved` is `true` or `false`). Controls: settings that need no approval for a
 * low-risk tool ask nobody; `approvalRequired` that names the call asks every time; a model member's `ask_member`
 * tool is still approved once, by its own run. Public `@omega/core` surface, scripted models, no network.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createMockDecompositionProvider,
  runSociety,
  type ModelRequest,
  type SocietyMemberApproval,
  type SocietyRuntimeOptions,
  type ToolApprovalDecision,
  type ToolApprovalRequest,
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
const REPLY = "Version 2.4.0 ships next; it adds resumable uploads.";
const QUESTION = "Which version ships next, and what is its headline change?";

const textOf = (content: ModelRequest["messages"][number]["content"]): string =>
  typeof content === "string" ? content : content.map((part) => ("text" in part ? String(part.text) : "")).join("");
const lastUser = (req: ModelRequest): string => {
  const users = req.messages.filter((m) => m.role === "user");
  return users.length === 0 ? "" : textOf(users[users.length - 1]!.content);
};

/** The workerProvider: answers an ask (recording it) and, for a model member, asks once and uses the reply. */
function model(addressee: ModelRequest[], members: ModelRequest[] = []) {
  return functionModel({
    id: "ask-approval-scripted",
    respond: async (req) => {
      if (/asks you a question|hands you a piece of/u.test(req.agent.instructions)) {
        addressee.push(req);
        return REPLY;
      }
      if (lastUser(req).includes("Write the release note") || req.messages.some((m) => m.role === "tool")) {
        members.push(req);
        const offered = req.tools.find((tool) => tool.name === "ask_member");
        const answered = req.messages.filter((m) => m.role === "tool").map((m) => textOf(m.content));
        if (offered !== undefined && answered.length === 0) {
          const ids = (offered.inputSchema["properties"] as Record<string, { enum?: string[] }>)["memberId"]?.enum ?? [];
          return { content: "", toolCalls: [{ id: "call-ask-1", name: "ask_member", arguments: { memberId: ids[0] ?? "nobody", question: QUESTION } }] };
        }
        return `Release note. ${answered.join(" ")}`;
      }
      return "ok";
    },
  });
}

interface Seen { readonly results: unknown[]; readonly errors: string[]; readonly thrown: unknown[] }

/** The "notes" executor asks the first peer `asks` times through context.askMember (or context.delegateToMember). */
function askingExecutor(seen: Seen, asks = 1, via: "askMember" | "delegateToMember" = "askMember"): NonNullable<SocietyRuntimeOptions["workerExecutor"]> {
  return async ({ subtaskId, context }) => {
    if (subtaskId !== "notes") return "BUGS FIXED: the upload timeout (#41).";
    const replies: string[] = [];
    for (let i = 0; i < asks; i++) {
      try {
        const result = await context[via]!(context.askMemberPeers![0]!.id, QUESTION, "I am writing the release note.");
        seen.results.push(result);
        replies.push(result.reply);
      } catch (error) {
        seen.thrown.push(error);
        seen.errors.push(error instanceof Error ? error.message : String(error));
      }
    }
    return `Release note. ${replies.length > 0 ? replies.join(" ") : "Version unknown."}`;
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
    ...over,
  };
}

type Event = { kind: string; timestamp?: string; message?: { metadata?: Record<string, unknown> }; metadata?: Record<string, unknown> };
const events = (result: Awaited<ReturnType<typeof runSociety>>): Event[] => result.trace.events as unknown as Event[];
const askMessages = (result: Awaited<ReturnType<typeof runSociety>>): Event[] =>
  events(result).filter((e) => e.kind === "agent.message.sent" && typeof e.message?.metadata?.["askId"] === "string");
const refusals = (result: Awaited<ReturnType<typeof runSociety>>): Record<string, unknown>[] =>
  events(result).filter((e) => e.kind === "agent.society.decision" && e.metadata?.["type"] === "society-ask-member-refused").map((e) => e.metadata!);
const fresh = (): Seen => ({ results: [], errors: [], thrown: [] });
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("an executor's context.askMember runs under the asker's memberApproval", () => {
  it("waits for approveTool: until it decides, the addressee does not run and no ask message exists", async () => {
    const addressee: ModelRequest[] = [];
    const seen = fresh();
    const requests: ToolApprovalRequest[] = [];
    const whilePending: number[] = [];
    let seq = 0;
    let decidedAt = -1;
    const approval: SocietyMemberApproval = {
      approvalRiskThreshold: "low",
      approveTool: async (request): Promise<ToolApprovalDecision> => {
        requests.push(request);
        whilePending.push(addressee.length);
        await sleep(50);
        whilePending.push(addressee.length);
        decidedAt = seq;
        return { approved: true, reason: "lead approves" };
      },
    };
    const result = await runSociety("Ship the release note", CANDIDATES, { societyId: "exec-ask-approval" }, options(addressee, {
      workerExecutor: askingExecutor(seen),
      memberApproval: approval,
      nowIso: () => new Date(Date.UTC(2026, 9, 24) + (seq += 1)).toISOString(),
    }));
    // The approval saw the call as the ask_member tool would make it.
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ toolName: "ask_member", reason: "Tool risk is low; approval threshold is low.", risk: "low" });
    expect(requests[0]!.arguments).toMatchObject({ question: QUESTION, context: "I am writing the release note." });
    // The addressee did not run while the decision was pending.
    expect(whilePending).toEqual([0, 0]);
    // After the approval: the addressee ran once, and both ask messages were recorded after the decision.
    expect(addressee).toHaveLength(1);
    expect(seen.results).toEqual([{ memberId: requests[0]!.arguments["memberId"], reply: REPLY }]);
    const messages = askMessages(result);
    expect(messages).toHaveLength(2);
    for (const message of messages) expect(Date.parse(message.timestamp!) - Date.UTC(2026, 9, 24)).toBeGreaterThan(decidedAt);
    expect(refusals(result)).toEqual([]);
  });

  it("records no durable ledger message for an ask its approval refused, and 2 for one it approved", async () => {
    const recorded = async (memberApproval: SocietyMemberApproval | undefined, askMember: boolean): Promise<number> => {
      const queueFilePath = join(mkdtempSync(join(tmpdir(), "omega-ask-approval-")), "queue", "events.jsonl");
      const result = await runSociety("Ship the release note", CANDIDATES, { societyId: "exec-ask-durable", tenantId: "exec-ask-approval-tenant" }, options([], {
        workerExecutor: askingExecutor(fresh()), askMember, durableDispatch: { enabled: true, queueFilePath },
        ...(memberApproval !== undefined ? { memberApproval } : {}),
      }));
      return result.durableDispatch?.messagesRecorded ?? -1;
    };
    const without = await recorded(undefined, false);
    expect(without).toBeGreaterThanOrEqual(0);
    expect(await recorded({ approvalRiskThreshold: "low", approveTool: () => ({ approved: false, reason: "no" }) }, true)).toBe(without);
    expect(await recorded({ approvalRiskThreshold: "low", approveTool: () => { throw new Error("handler crashed"); } }, true)).toBe(without);
    expect(await recorded({ approvalRiskThreshold: "low", approveTool: () => undefined as unknown as ToolApprovalDecision }, true)).toBe(without);
    expect(await recorded({ approvalRiskThreshold: "low", approveTool: () => ({ approved: true }) }, true)).toBe(without + 2);
  });

  it("a refusal returns the documented refusal, is recorded, sends nothing and uses up no ask", async () => {
    const addressee: ModelRequest[] = [];
    const seen = fresh();
    let calls = 0;
    const result = await runSociety("Ship the release note", CANDIDATES, { societyId: "exec-ask-refused" }, options(addressee, {
      workerExecutor: askingExecutor(seen, 2),
      askMember: { maxAsksPerSubtask: 1 },
      memberApproval: {
        approvalRiskThreshold: "low",
        approveTool: () => (calls += 1) === 1 ? { approved: false, reason: "not now" } : { approved: true },
      },
    }));
    expect(seen.errors).toEqual(["not now"]);
    // The refused ask was never sent: the second ask still fits maxAsksPerSubtask: 1, and only it reached the addressee.
    expect(seen.results).toHaveLength(1);
    expect(addressee).toHaveLength(1);
    expect(askMessages(result)).toHaveLength(2);
    const [refusal] = refusals(result);
    expect(refusals(result)).toHaveLength(1);
    expect(refusal).toMatchObject({ type: "society-ask-member-refused", reason: "approval", tool: "ask_member", subtaskId: "notes", refusal: "not now", societyId: "exec-ask-refused" });
    expect([refusal!["askerId"], refusal!["memberId"]].sort()).toEqual(["ana", "cy"]);
  });

  it("a decision with no reason, and settings with no approveTool, give the runtime's refusal messages", async () => {
    for (const [memberApproval, message] of [
      [{ approvalRiskThreshold: "low", approveTool: () => ({ approved: false }) }, "Tool approval was rejected."],
      [{ approvalRiskThreshold: "low" }, "Tool approval is required, but no approval handler is configured."],
    ] as const) {
      const addressee: ModelRequest[] = [];
      const seen = fresh();
      const result = await runSociety("Ship the release note", CANDIDATES, { societyId: "exec-ask-no-handler" }, options(addressee, {
        workerExecutor: askingExecutor(seen), memberApproval,
      }));
      expect(seen.errors).toEqual([message]);
      expect(addressee).toHaveLength(0);
      expect(askMessages(result)).toEqual([]);
      expect(refusals(result).map((r) => r["refusal"])).toEqual([message]);
    }
  });

  it("an approval that edits the question sends the edit; one that changes memberId is a refusal", async () => {
    const addressee: ModelRequest[] = [];
    const seen = fresh();
    await runSociety("Ship the release note", CANDIDATES, { societyId: "exec-ask-edit" }, options(addressee, {
      workerExecutor: askingExecutor(seen),
      memberApproval: {
        approvalRiskThreshold: "low",
        approveTool: (request) => ({ approved: true, arguments: { ...request.arguments, question: "Which version ships next? One line." } }),
      },
    }));
    expect(addressee).toHaveLength(1);
    expect(lastUser(addressee[0]!)).toContain("Which version ships next? One line.");
    expect(lastUser(addressee[0]!)).not.toContain("headline change");

    const elsewhere: ModelRequest[] = [];
    const redirected = fresh();
    const result = await runSociety("Ship the release note", CANDIDATES, { societyId: "exec-ask-edit-member" }, options(elsewhere, {
      workerExecutor: askingExecutor(redirected),
      memberApproval: { approvalRiskThreshold: "low", approveTool: (request) => ({ approved: true, arguments: { ...request.arguments, memberId: "someone-else" } }) },
    }));
    expect(elsewhere).toHaveLength(0);
    expect(redirected.errors).toEqual(["The approval changed the ask's memberId or left its question empty."]);
    expect(refusals(result)).toHaveLength(1);
  });
});

describe("an approveTool that throws on an executor's ask is a refusal", () => {
  const HANDLER_MESSAGE = "handler crashed";
  const FAILED = `Tool approval failed: ${HANDLER_MESSAGE}`;
  // A value the error carries besides its message: it must never reach the trace or the executor.
  const CARRIED = ["carried", "detail", "value"].join("-");
  const crash = (): Error => Object.assign(new Error(HANDLER_MESSAGE), { detail: CARRIED });

  it("refuses the ask: recorded with the error's message only, nothing sent, the ask slot refunded", async () => {
    // Both a handler that throws when called and one whose promise rejects.
    for (const fail of [(): ToolApprovalDecision => { throw crash(); }, async (): Promise<ToolApprovalDecision> => { throw crash(); }]) {
      const addressee: ModelRequest[] = [];
      const seen = fresh();
      let calls = 0;
      const result = await runSociety("Ship the release note", CANDIDATES, { societyId: "exec-ask-approval-threw" }, options(addressee, {
        workerExecutor: askingExecutor(seen, 2),
        askMember: { maxAsksPerSubtask: 1 },
        memberApproval: { approvalRiskThreshold: "low", approveTool: () => ((calls += 1) === 1 ? fail() : { approved: true }) },
      }));
      expect(calls).toBe(2);
      expect(seen.errors).toEqual([FAILED]);
      // Nothing was sent for the failed approval, so the second ask still fits maxAsksPerSubtask: 1 and is answered.
      expect(seen.results).toHaveLength(1);
      expect(addressee).toHaveLength(1);
      expect(askMessages(result)).toHaveLength(2);
      expect(refusals(result)).toHaveLength(1);
      expect(refusals(result)[0]).toMatchObject({
        type: "society-ask-member-refused", reason: "approval", tool: "ask_member", subtaskId: "notes", refusal: FAILED, societyId: "exec-ask-approval-threw",
      });
      // The message only: neither a value the error carries nor its stack.
      const trace = JSON.stringify(result.trace.events);
      expect(trace).not.toContain(CARRIED);
      expect(JSON.stringify(refusals(result))).not.toContain("society-executor-ask-approval.test");
    }
  });

  it("the executor gets the refusal a denial gives, not the handler's own error", async () => {
    const thrownByHandler = crash();
    const failedSeen = fresh();
    await runSociety("Ship the release note", CANDIDATES, { societyId: "exec-ask-approval-threw-type" }, options([], {
      workerExecutor: askingExecutor(failedSeen),
      memberApproval: { approvalRiskThreshold: "low", approveTool: () => { throw thrownByHandler; } },
    }));
    const deniedSeen = fresh();
    await runSociety("Ship the release note", CANDIDATES, { societyId: "exec-ask-approval-denied-type" }, options([], {
      workerExecutor: askingExecutor(deniedSeen),
      memberApproval: { approvalRiskThreshold: "low", approveTool: () => ({ approved: false, reason: "not now" }) },
    }));
    const [failed] = failedSeen.thrown;
    const [denied] = deniedSeen.thrown;
    expect(failed).toBeInstanceOf(Error);
    expect(failed).not.toBe(thrownByHandler);
    expect(Object.getPrototypeOf(failed)).toBe(Object.getPrototypeOf(denied));
    expect((failed as Error).message).toBe(FAILED);
    expect((denied as Error).message).toBe("not now");
    expect(failed).not.toHaveProperty("detail");
  });

  it("a thrown value that is not an Error is refused without its content", async () => {
    const addressee: ModelRequest[] = [];
    const seen = fresh();
    const result = await runSociety("Ship the release note", CANDIDATES, { societyId: "exec-ask-approval-threw-value" }, options(addressee, {
      workerExecutor: askingExecutor(seen),
      memberApproval: { approvalRiskThreshold: "low", approveTool: () => Promise.reject(Object.freeze({ detail: CARRIED })) },
    }));
    const message = "Tool approval failed: the approval handler threw without an error message.";
    expect(seen.errors).toEqual([message]);
    expect(addressee).toHaveLength(0);
    expect(askMessages(result)).toEqual([]);
    expect(refusals(result).map((r) => r["refusal"])).toEqual([message]);
    expect(JSON.stringify(result.trace.events)).not.toContain(CARRIED);
  });

  it("context.delegateToMember: a throw is the same refusal, recorded for delegate_to_member, nothing sent", async () => {
    const addressee: ModelRequest[] = [];
    const seen = fresh();
    const result = await runSociety("Ship the release note", CANDIDATES, { societyId: "exec-delegate-approval-threw" }, options(addressee, {
      workerExecutor: askingExecutor(seen, 1, "delegateToMember"),
      askMember: { delegate: true },
      memberApproval: { approvalRiskThreshold: "low", approveTool: () => { throw crash(); } },
    }));
    expect(seen.errors).toEqual([FAILED]);
    expect(addressee).toHaveLength(0);
    expect(askMessages(result)).toEqual([]);
    expect(refusals(result)).toEqual([expect.objectContaining({ type: "society-ask-member-refused", reason: "approval", tool: "delegate_to_member", refusal: FAILED })]);
  });

  it("control: a model member's ask_member under a throwing approveTool sends nothing; its run fails, as before", async () => {
    const addressee: ModelRequest[] = [];
    const asked: string[] = [];
    const result = await runSociety("Ship the release note", CANDIDATES, { societyId: "tool-ask-approval-threw" }, {
      ...options(addressee, {}),
      workerProvider: model(addressee, []),
      memberApproval: { approvalRiskThreshold: "low", approveTool: (request) => { asked.push(request.toolName); throw crash(); } },
    });
    // The member's own run asks (the runtime's approval, not the ask channel's): the throw fails that run, so the call
    // never reaches the tool's execute. Nothing is sent, the addressee does not run, no ask is counted, and no ask
    // refusal is recorded; the member's subtask fails.
    expect(asked).toEqual(["ask_member"]);
    expect(addressee).toHaveLength(0);
    expect(askMessages(result)).toEqual([]);
    expect(refusals(result)).toEqual([]);
    expect(result.status).toBe("partial");
    expect(result.subtaskExecution?.find((s) => s.subtaskId === "notes")?.state).toBe("failed");
  });
});

describe("an approveTool that returns no decision on an executor's ask is a refusal", () => {
  const NO_DECISION = "Tool approval failed: the approval handler returned no decision.";
  // Not a ToolApprovalDecision: nothing, null, a non-object, and objects whose `approved` is neither true nor false.
  const RETURNED: readonly unknown[] = [undefined, null, "approved", { approved: "yes" }, {}];
  for (const [via, tool] of [["askMember", "ask_member"], ["delegateToMember", "delegate_to_member"]] as const) {
    it(`context.${via}: refused with the named text, recorded, nothing sent, the ask slot refunded`, async () => {
      const denied = fresh();
      await runSociety("Ship the release note", CANDIDATES, { societyId: "exec-ask-denied-type" }, options([], {
        workerExecutor: askingExecutor(denied, 1, via), askMember: { delegate: true },
        memberApproval: { approvalRiskThreshold: "low", approveTool: () => ({ approved: false, reason: "not now" }) },
      }));
      expect(denied.errors).toEqual(["not now"]);
      for (const returned of RETURNED) {
        const label = String(JSON.stringify(returned));
        const addressee: ModelRequest[] = [];
        const seen = fresh();
        let calls = 0;
        const result = await runSociety("Ship the release note", CANDIDATES, { societyId: "exec-ask-no-decision" }, options(addressee, {
          workerExecutor: askingExecutor(seen, 2, via),
          askMember: { delegate: true, maxAsksPerSubtask: 1 },
          memberApproval: { approvalRiskThreshold: "low", approveTool: () => ((calls += 1) === 1 ? returned : { approved: true }) as ToolApprovalDecision },
        }));
        expect(seen.errors, label).toEqual([NO_DECISION]);
        // The executor gets the error type a denial gives; the second ask still fits maxAsksPerSubtask: 1 and is answered.
        expect(Object.getPrototypeOf(seen.thrown[0]), label).toBe(Object.getPrototypeOf(denied.thrown[0]));
        expect(calls, label).toBe(2);
        expect(seen.results, label).toHaveLength(1);
        expect(addressee, label).toHaveLength(1);
        expect(askMessages(result), label).toHaveLength(2);
        expect(refusals(result), label).toEqual([
          expect.objectContaining({ type: "society-ask-member-refused", reason: "approval", tool, subtaskId: "notes", refusal: NO_DECISION }),
        ]);
      }
    });
  }
});

describe("controls: settings that need no approval, settings that always ask, and the ask_member tool path", () => {
  it("unset, or at the default threshold, nobody is asked and the ask runs", async () => {
    for (const memberApproval of [undefined, { approveTool: () => { throw new Error("must not be asked"); } }] as const) {
      const addressee: ModelRequest[] = [];
      const seen = fresh();
      await runSociety("Ship the release note", CANDIDATES, { societyId: "exec-ask-never" }, options(addressee, {
        workerExecutor: askingExecutor(seen), ...(memberApproval !== undefined ? { memberApproval } : {}),
      }));
      expect(seen.errors).toEqual([]);
      expect(addressee).toHaveLength(1);
    }
  });

  it("approvalRequired that names the call asks for every ask, with its reason", async () => {
    const addressee: ModelRequest[] = [];
    const seen = fresh();
    const reasons: string[] = [];
    await runSociety("Ship the release note", CANDIDATES, { societyId: "exec-ask-always" }, options(addressee, {
      workerExecutor: askingExecutor(seen, 2),
      memberApproval: {
        approvalRequired: (tool) => (tool?.name === "ask_member" ? "every ask is reviewed" : undefined),
        approveTool: (request) => { reasons.push(request.reason); return { approved: true }; },
      },
    }));
    expect(reasons).toEqual(["every ask is reviewed", "every ask is reviewed"]);
    expect(addressee).toHaveLength(2);
  });

  it("a model member's ask_member tool is approved once, by its own run, as before", async () => {
    const addressee: ModelRequest[] = [];
    const members: ModelRequest[] = [];
    const asked: string[] = [];
    await runSociety("Ship the release note", CANDIDATES, { societyId: "tool-ask-approval" }, {
      ...options(addressee, {}),
      workerProvider: model(addressee, members),
      memberApproval: { approvalRiskThreshold: "low", approveTool: (request) => { asked.push(request.toolName); return { approved: true }; } },
    });
    expect(asked).toEqual(["ask_member"]);
    expect(addressee).toHaveLength(1);
  });
});
