// The step view's words (STUDIO-10X §6.6, ruling 2026-10-21): where the step is, what it was told and given, what it
// used; never an id or a runtime field.
import { describe, expect, it } from "vitest";
import type { StudioNodeCall } from "@omega/studio-protocol/client";
import { firstLines, givenByCall, inputWords, stepWhere, toldText, usedWords } from "./step-words.js";
import type { StepRow } from "../story/step-rows.js";

const row = (nodeId: string, kind: "step" | "wait" = "step") => ({ key: nodeId, kind, nodeId, occurrence: 1, status: "done", title: nodeId, nodeKind: "agent", durationMs: 1 }) as StepRow;
const model = (callId: string, extra: Record<string, unknown> = {}): StudioNodeCall => ({
  kind: "model",
  call: {
    callId, model: "vertex:gemini-3.5-flash", turn: 0, durationMs: 900, toolCalls: [], costUsd: null,
    usage: { inputTokens: 300, outputTokens: 40, totalTokens: 340 },
    content: { promptSource: "transcript", response: "{}", prompt: [
      { role: "system", content: "You decide how Acme's support desk handles one customer message." },
      { role: "user", content: "Customer message:\nMy order A-1001 never arrived" }
    ] },
    ...extra
  }
}) as unknown as StudioNodeCall;
const tool = (name: string, status: string): StudioNodeCall => ({ kind: "tool", call: { callId: `tool_${name}`, toolName: name, status, durationMs: 5 } }) as unknown as StudioNodeCall;

describe("the step view's words", () => {
  it("says where the step is in the story's words, numbered as the map numbers it", () => {
    expect(stepWhere("Turn 1 · v1", { step: 2, count: 4 })).toBe("Turn 1 · v1 · step 2 of 4");
    expect(stepWhere(undefined, { step: 3, count: 4 })).toBe("step 3 of 4");
    expect(stepWhere("Turn 2 · v1", undefined)).toBe("Turn 2 · v1");
    expect(stepWhere(undefined, undefined)).toBeUndefined();
  });

  it("reads what an agent was told and given from its first model call, and what it used from every call", () => {
    const calls = [model("call_1"), tool("write_file", "succeeded"), model("call_2", { usage: { inputTokens: null, outputTokens: null, totalTokens: 60 } })];
    expect(toldText(calls)).toBe("You decide how Acme's support desk handles one customer message.");
    expect(givenByCall(calls)).toBe("Customer message:\nMy order A-1001 never arrived");
    expect(usedWords(calls, undefined)).toEqual({ model: "gemini-3.5-flash · 2 model calls · 400 tokens", tools: ["write_file · Done"] });
    // Nothing recorded yet: the model the node declares, and no counts.
    expect(usedWords([], "vertex:gemini-3.5-flash")).toEqual({ model: "gemini-3.5-flash", tools: [] });
    // A call that asked first says who let it run, in words (never the reviewer's id).
    const approved = (reviewerId: string): StudioNodeCall => {
      const row = tool("issue_refund", "succeeded") as Extract<StudioNodeCall, { kind: "tool" }>;
      return { ...row, call: { ...row.call, approval: { reviewerId, reason: null } } };
    };
    expect(usedWords([approved("studio-tests")], undefined).tools).toEqual(["issue_refund · Done · Approved by the tests"]);
    expect(usedWords([approved("local")], undefined).tools).toEqual(["issue_refund · Done · Approved by you"]);
    expect(toldText([])).toBeUndefined();
  });

  it("reads an input by the answer rules: no runtime fields, no ids", () => {
    expect(inputWords({ message: "Where is A-1003?", traceId: "trace_9", agentId: "a" })).toBe("Where is A-1003?");
    expect(inputWords({ orderId: "A-1001", amount: 89 })).toBe("orderId: A-1001\namount: 89");
    expect(inputWords(null)).toBeUndefined();
  });

  it("keeps the first six lines of long instructions and says more follow", () => {
    expect(firstLines("a\nb\nc\nd\ne\nf\ng")).toEqual({ head: "a\nb\nc\nd\ne\nf", more: true });
    expect(firstLines("a\nb")).toEqual({ head: "a\nb", more: false });
  });
});
