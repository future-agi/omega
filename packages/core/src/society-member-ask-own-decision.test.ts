import { describe, expect, it } from "vitest";
import { createSocietyMemberAskChannel, type SocietyMemberAskKind, type SocietyMemberAskRefusal } from "./society-member-ask.js";
import type { ToolApprovalDecision } from "./types.js";

async function ask(decision: unknown, kind: SocietyMemberAskKind = "ask") {
  const received: { memberId: string; question: string; context: string }[] = [];
  const refused: SocietyMemberAskRefusal[] = [];
  let messages = 0;
  let sent = 0;
  let id = 0;
  const channel = createSocietyMemberAskChannel({
    societyId: "desk", clock: () => 0, nowIso: () => "2026-10-27T00:00:00.000Z", idGen: () => String(++id),
    memberApproval: { approvalRiskThreshold: "low", approveTool: async () => decision as ToolApprovalDecision },
    messageBudget: () => ({ messagesUsed: messages, maxMessages: 10 }),
    countMessage: () => { messages += 1; }, recordMessage: () => {}, onRefused: (refusal) => { refused.push(refusal); },
    send: (from, to, payload) => { sent += 1; channel.deliver(payload, from, to); },
    answer: async ({ memberId, question, context }) => { received.push({ memberId, question, context }); return "reply"; },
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
  return { reply, error, received, refused, sent, messages };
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
const edit = (kind: SocietyMemberAskKind) => ({ memberId: "peer", [kind === "ask" ? "question" : "task"]: " edited ", context: "edited context" });

function expectRefused(result: Awaited<ReturnType<typeof ask>>) {
  expect(result.reply).toBeUndefined();
  expect(result.error).toBeTypeOf("string");
  expect(result.sent).toBe(0);
  expect(result.messages).toBe(0);
  expect(result.received).toEqual([]);
  expect(result.refused).toHaveLength(1);
  expect(result.refused[0]?.reason).toBe("approval");
}

describe.each(["ask", "delegate"] as const)("NO-PROTO-6: %s approval fields", (kind) => {
  it("does not take an inherited arguments edit, and preserves an own approved edit", async () => {
    const clean = await ask({ approved: true }, kind);
    expect(clean.received).toEqual([{ memberId: "peer", question: "original", context: "original context" }]);
    expect(clean.reply).toBe("reply");
    expect(clean.messages).toBe(2);
    expect(await withInherited("arguments", edit(kind), () => ask({ approved: true }, kind))).toEqual(clean);
    const own = { approved: true, arguments: edit(kind) };
    const edited = await ask(own, kind);
    expect(edited.received).toEqual([{ memberId: "peer", question: "edited", context: "edited context" }]);
    expect(await withInherited("arguments", { memberId: "other" }, () => ask(own, kind))).toEqual(edited);
  });

  it("requires an actual boolean approval, never an inherited approved flag", async () => {
    const missing = { arguments: edit(kind) };
    const clean = await ask(missing, kind);
    expectRefused(clean);
    expect(await withInherited("approved", true, () => ask(missing, kind))).toEqual(clean);
    const denied = { approved: false, reason: "declined", arguments: edit(kind) };
    expect(await withInherited("approved", true, () => ask(denied, kind))).toEqual(await ask(denied, kind));
    expect((await ask(denied, kind)).error).toBe("declined");
    expectRefused(await ask({ approved: "yes", arguments: edit(kind) }, kind));
    expectRefused(await ask(null, kind));
  });

  it.each(["memberId", "text", "context"] as const)("does not read inherited %s from a supplied edit", async (field) => {
    const key = field === "text" ? kind === "ask" ? "question" : "task" : field;
    const ownEdit = edit(kind);
    const { [key]: _removed, ...incomplete } = ownEdit;
    const decision = { approved: true, arguments: incomplete };
    const clean = await ask(decision, kind);
    if (field === "context") {
      expect(clean.received).toEqual([{ memberId: "peer", question: "edited", context: "original context" }]);
    } else {
      expectRefused(clean);
    }
    expect(await withInherited(key, ownEdit[key], () => ask(decision, kind))).toEqual(clean);
    expect(await withInherited(key, "inherited", () => ask({ approved: true, arguments: ownEdit }, kind)))
      .toEqual(await ask({ approved: true, arguments: ownEdit }, kind));
  });

  it("keeps caller-declared base objects and reads approval/edit getters once", async () => {
    const textKey = kind === "ask" ? "question" : "task";
    let approvedReads = 0;
    let argumentReads = 0;
    let textReads = 0;
    let contextReads = 0;
    const declaredEdit = Object.create({
      memberId: "peer",
      get [textKey]() { textReads += 1; return " edited "; },
      get context() { contextReads += 1; return "edited context"; },
    });
    const decision = Object.create({
      get approved() { approvedReads += 1; return true; },
      get arguments() { argumentReads += 1; return declaredEdit; },
    });
    const result = await ask(decision, kind);
    expect(result.received).toEqual([{ memberId: "peer", question: "edited", context: "edited context" }]);
    expect([approvedReads, argumentReads, textReads, contextReads]).toEqual([1, 1, 1, 1]);
  });

  it.each([null, [], "edit", 42])("refuses a malformed supplied edit (%s)", async (arguments_) => {
    expectRefused(await ask({ approved: true, arguments: arguments_ }, kind));
  });
});
