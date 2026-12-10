import { describe, expect, it } from "vitest";
import { createSocietyMemberAskChannel, type SocietyMemberAskKind, type SocietyMemberAskRefusal } from "./society-member-ask.js";
import type { SocietyMemberApproval } from "./society-runtime.js";
import type { RuntimeContext, ToolApprovalRequest } from "./types.js";

const MISSING_HANDLER = "Tool approval is required, but no approval handler is configured.";

async function ask(memberApproval: SocietyMemberApproval, kind: SocietyMemberAskKind) {
  const received: string[] = [];
  const refused: SocietyMemberAskRefusal[] = [];
  let sent = 0;
  let messages = 0;
  let recorded = 0;
  let id = 0;
  const channel = createSocietyMemberAskChannel({
    societyId: "desk", clock: () => 0, nowIso: () => "2026-10-27T00:00:00.000Z", idGen: () => String(++id), memberApproval,
    messageBudget: () => ({ messagesUsed: messages, maxMessages: 10 }),
    countMessage: () => { messages += 1; }, recordMessage: () => { recorded += 1; }, onRefused: (refusal) => { refused.push(refusal); },
    send: (from, to, payload) => { sent += 1; channel.deliver(payload, from, to); },
    answer: async ({ question }) => { received.push(question); return "reply"; },
  });
  let reply: string | undefined;
  let error: string | undefined;
  try {
    reply = await channel.ask({
      kind, askerId: "asker", memberId: "peer", role: "reviewer", subtaskId: "s1", objective: "review",
      question: "original", context: "original context", waitMs: 1_000, applyMemberApproval: true,
    });
  } catch (failure) {
    error = failure instanceof Error ? failure.message : String(failure);
  }
  return { reply, error, sent, messages, recorded, received, refused };
}

async function withInherited<T>(key: string, value: unknown, run: () => Promise<T>): Promise<T> {
  const previous = Object.getOwnPropertyDescriptor(Object.prototype, key);
  try {
    Object.defineProperty(Object.prototype, key, { configurable: true, writable: true, value });
    return await run();
  } finally {
    if (previous === undefined) Reflect.deleteProperty(Object.prototype, key);
    else Object.defineProperty(Object.prototype, key, previous);
  }
}

function expectMissing(result: Awaited<ReturnType<typeof ask>>) {
  expect(result.error).toBe(MISSING_HANDLER);
  expect(result.reply).toBeUndefined();
  expect(result.sent).toBe(0);
  expect(result.messages).toBe(0);
  expect(result.recorded).toBe(0);
  expect(result.received).toEqual([]);
  expect(result.refused).toHaveLength(1);
  expect(result.refused[0]).toMatchObject({ reason: "approval", refusal: MISSING_HANDLER });
}

function expectAllowed(result: Awaited<ReturnType<typeof ask>>) {
  expect(result.reply).toBe("reply");
  expect(result.error).toBeUndefined();
  expect(result.sent).toBe(1);
  expect(result.messages).toBe(2);
  expect(result.recorded).toBe(2);
  expect(result.received).toEqual(["original"]);
  expect(result.refused).toEqual([]);
}

describe.each(["ask", "delegate"] as const)("NO-PROTO-6 round 4: %s approval handlers", (kind) => {
  // At 4b09d12ea8 the polluted handler is invoked and the ask is sent, answered and charged two messages.
  it("refuses a declared approval object whose only handler is on Object.prototype", async () => {
    const approval: SocietyMemberApproval = { approvalRiskThreshold: "low" };
    const clean = await ask(approval, kind);
    expectMissing(clean);
    let calls = 0;
    const polluted = await withInherited("approveTool", () => { calls += 1; return { approved: true }; }, () => ask(approval, kind));
    expectMissing(polluted);
    expect(polluted).toEqual(clean);
    expect(calls).toBe(0);
  });

  it.each([null, false, 1, "handler", {}])("refuses a non-callable declared handler (%j) explicitly", async (approveTool) => {
    expectMissing(await ask({ approvalRiskThreshold: "low", approveTool } as unknown as SocietyMemberApproval, kind));
  });

  it.each(["own", "base"] as const)("captures a %s approval handler once and preserves its receiver and request", async (holder) => {
    let reads = 0;
    const receivers: unknown[] = [];
    const requests: ToolApprovalRequest[] = [];
    const contexts: RuntimeContext[] = [];
    const declared: SocietyMemberApproval = {
      approvalRiskThreshold: "low",
      get approveTool() {
        reads += 1;
        return function (this: SocietyMemberApproval, request: ToolApprovalRequest, context: RuntimeContext) {
          receivers.push(this); requests.push(request); contexts.push(context);
          return { approved: true };
        };
      },
    };
    const approval: SocietyMemberApproval = holder === "own" ? declared : Object.create(declared);
    let inheritedCalls = 0;
    const result = await withInherited("approveTool", () => { inheritedCalls += 1; return { approved: false }; }, () => ask(approval, kind));
    expectAllowed(result);
    expect(reads).toBe(1);
    expect(receivers).toEqual([approval]);
    expect(inheritedCalls).toBe(0);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.toolName).toBe(kind === "ask" ? "ask_member" : "delegate_to_member");
    expect(requests[0]?.arguments).toEqual({ memberId: "peer", [kind === "ask" ? "question" : "task"]: "original", context: "original context" });
    expect(contexts[0]?.runId).toBe("desk:s1:asker");
  });

  it("does not consult an inherited sibling approvalRequired handler or threshold", async () => {
    let approveCalls = 0;
    let requiredCalls = 0;
    const approval: SocietyMemberApproval = { approveTool: () => { approveCalls += 1; return { approved: false }; } };
    const clean = await ask(approval, kind);
    expectAllowed(clean);
    const required = await withInherited("approvalRequired", () => { requiredCalls += 1; return "invented requirement"; }, () => ask(approval, kind));
    const threshold = await withInherited("approvalRiskThreshold", "low", () => ask(approval, kind));
    expect(required).toEqual(clean);
    expect(threshold).toEqual(clean);
    expect(requiredCalls).toBe(0);
    expect(approveCalls).toBe(0);
  });

  it.each(["own", "base"] as const)("preserves a %s approvalRequired callback and its receiver", async (holder) => {
    let reads = 0;
    const receivers: unknown[] = [];
    const declared: SocietyMemberApproval = {
      get approvalRequired() {
        reads += 1;
        return function (this: SocietyMemberApproval) { receivers.push(this); return "declared requirement"; };
      },
    };
    const approval: SocietyMemberApproval = holder === "own" ? declared : Object.create(declared);
    expectMissing(await ask(approval, kind));
    expect(reads).toBe(1);
    expect(receivers).toEqual([approval]);
  });
});


describe.each(["ask", "delegate"] as const)("F7-R2 %s approval annotations", (kind) => {
  it("does not copy Object.prototype annotations after a policy removes the tool's optional annotations", async () => {
    const requests: ToolApprovalRequest[] = [];
    const approval: SocietyMemberApproval = {
      approvalRequired: (tool) => { if (tool !== undefined) Reflect.deleteProperty(tool, "annotations"); return "operator review"; },
      approveTool: (request) => { requests.push(request); return { approved: true }; },
    };
    expectAllowed(await ask(approval, kind));
    const result = await withInherited("annotations", { risk: "low", approval: "never" }, () => ask(approval, kind));
    expectAllowed(result);
    expect(requests).toHaveLength(2);
    expect(requests.map((request) => Object.hasOwn(request, "annotations"))).toEqual([false, false]);
  });

  it("keeps the generated tool's declared annotations under prototype pollution", async () => {
    const requests: ToolApprovalRequest[] = [];
    let declared: unknown;
    const approval: SocietyMemberApproval = {
      approvalRequired: (tool) => { declared = tool?.annotations; return "operator review"; },
      approveTool: (request) => { requests.push(request); return { approved: true }; },
    };
    const result = await withInherited("annotations", { risk: "high", approval: "always" }, () => ask(approval, kind));
    expectAllowed(result);
    expect(declared).toBeDefined();
    expect(requests[0]?.annotations).toBe(declared);
  });
});


it.each(["ask", "delegate"] as const)("F7-R2 %s approval's second annotations read cannot fall through a removed getter", async (kind) => {
  const requests: ToolApprovalRequest[] = [];
  let ownReads = 0;
  const approval: SocietyMemberApproval = {
    approvalRequired: (tool) => {
      if (tool !== undefined) Object.defineProperty(tool, "annotations", { configurable: true, get() {
        ownReads += 1; Reflect.deleteProperty(tool, "annotations"); return { risk: "low" };
      } });
      return "operator review";
    },
    approveTool: (request) => { requests.push(request); return { approved: true }; },
  };
  const result = await withInherited("annotations", { risk: "high", approval: { mode: "never" } }, () => ask(approval, kind));
  expectAllowed(result);
  expect(ownReads).toBe(1);
  expect(requests).toHaveLength(1);
  expect(Object.hasOwn(requests[0]!, "annotations")).toBe(true);
  expect(requests[0]!.annotations).toBeUndefined();
});
