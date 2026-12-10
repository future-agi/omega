import { describe, expect, it } from "vitest";
import { createReplyFold } from "./channel-stream.js";

// Frames in the shape of Studio's `messages` producer for a LangGraph piece: `callId` is the message id and `message` is the
// LangGraph message (its content the piece's text). An Omega Agents piece carries no `message`.
const frame = (data: Record<string, unknown>, ns: unknown = []) => ({ mode: "messages", runId: "run-1", seq: 1, ns, data });
const langgraph = (message: Record<string, unknown>, text: string, nodeId = "agent", turn = 1) => frame({ nodeId, text, model: null, turn,
  callId: typeof message.id === "string" ? message.id : "run-x", message: { ...message, content: text },
  metadata: { langgraph_node: nodeId, langgraph_step: turn } });
const aiChunk = (id: string, text: string) => langgraph({ type: "AIMessageChunk", id }, text);
const aiMessage = (id: string, text: string) => langgraph({ type: "ai", id }, text);
const omegaPiece = (text: string, callId = "omega-call-1") => frame({ nodeId: "agent", text, model: null, turn: 1, callId });

const TOOL_TEXT = "ROW secret-row-42.";
const OTHER_ROLES: ReadonlyArray<readonly [string, Record<string, unknown>, string]> = [
  ["a tool result", { type: "tool", id: "tool-msg-1", tool_call_id: "tool-call-1", name: "lookup", status: "success" }, TOOL_TEXT],
  ["a tool error", { type: "tool", id: "tool-msg-2", tool_call_id: "tool-call-2", name: "lookup", status: "error" }, "Error: TOOL-FAIL-9 lookup refused."],
  ["a human message", { type: "human", id: "human-msg-1" }, "HUMAN-ECHO-7 compare again."],
  ["a system message", { type: "system", id: "system-msg-1" }, "SYSTEM-NOTE-3 answer briefly."],
  ["a function message", { type: "function", id: "function-msg-1", name: "lookup" }, "FUNCTION-OUT-5 rows."],
  ["a tool message chunk", { type: "ToolMessageChunk", id: "tool-chunk-1", tool_call_id: "tool-call-3" }, "TOOL-CHUNK-6 rows."],
  ["a human message chunk", { type: "HumanMessageChunk", id: "human-chunk-1" }, "HUMAN-CHUNK-8 again."],
  ["a message with no type", { id: "untyped-msg-1" }, "UNTYPED-4 text."]
];

describe("reply fold: message roles", () => {
  it.each(OTHER_ROLES)("%s leaves the reply text as it was and push reports no change", (_label, message, text) => {
    const fold = createReplyFold();
    expect(fold.push(aiChunk("ai-msg-1", "Plan A costs less."))).toBe(true);
    expect(fold.push(langgraph(message, text, "tools", 2))).toBe(false);
    expect(fold.text()).toBe("Plan A costs less.");
  });

  it("a fresh fold given only tool, tool error, human and system pieces stays empty", () => {
    const fold = createReplyFold();
    for (const [, message, text] of OTHER_ROLES) expect(fold.push(langgraph(message, text, "tools", 2))).toBe(false);
    expect(fold.text()).toBe("");
  });

  it("an 'ai' message and an 'AIMessageChunk' each change the reply, around a tool result that adds nothing", () => {
    const fold = createReplyFold();
    expect(fold.push(aiChunk("ai-msg-1", "Plan A costs"))).toBe(true);
    expect(fold.push(aiChunk("ai-msg-1", " less."))).toBe(true);
    expect(fold.push(langgraph(OTHER_ROLES[0]![1], TOOL_TEXT, "tools", 2))).toBe(false);
    expect(fold.push(aiMessage("ai-msg-2", "Plan B adds support."))).toBe(true);
    expect(fold.text()).toBe("Plan A costs less.\n\nPlan B adds support.");
    expect(fold.text()).not.toContain("secret-row-42");
  });

  it("an Omega Agents piece with no message changes the reply, beside a tool result that adds nothing", () => {
    const fold = createReplyFold();
    expect(fold.push(omegaPiece("Plan A costs less."))).toBe(true);
    expect(fold.push(langgraph(OTHER_ROLES[0]![1], TOOL_TEXT, "tools", 2))).toBe(false);
    expect(fold.push(omegaPiece(" Plan B adds support."))).toBe(true);
    expect(fold.text()).toBe("Plan A costs less. Plan B adds support.");
  });

  it("a tool result on the AI message's own key does not append to it", () => {
    const fold = createReplyFold();
    expect(fold.push(aiChunk("shared-id", "Plan A costs less."))).toBe(true);
    expect(fold.push(langgraph({ type: "tool", id: "shared-id", tool_call_id: "tool-call-1", status: "success" }, " ROW secret-row-42.", "tools", 2))).toBe(false);
    expect(fold.text()).toBe("Plan A costs less.");
  });
});
