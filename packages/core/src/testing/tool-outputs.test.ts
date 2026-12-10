import { describe, expect, it } from "vitest";
import type { ModelRequest } from "../types.js";
import { lastToolOutputs, toolOutputs } from "./tool-outputs.js";

describe("toolOutputs and lastToolOutputs", () => {
  const messages: ModelRequest["messages"] = [
    { role: "user", content: "go" },
    { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "a", arguments: {} }] },
    { role: "tool", name: "a", toolCallId: "c1", content: '{"ok":false,"error":"refused"}' },
    { role: "assistant", content: "", toolCalls: [{ id: "c2", name: "b", arguments: {} }] },
    { role: "tool", name: "b", toolCallId: "c2", content: "plain text" }
  ];

  it("parses JSON results and keeps other text as it is, oldest first", () => {
    expect(toolOutputs({ messages })).toEqual([
      { name: "a", callId: "c1", output: { ok: false, error: "refused" } },
      { name: "b", callId: "c2", output: "plain text" }
    ]);
  });

  it("keeps only the results after the last assistant message", () => {
    expect(lastToolOutputs({ messages })).toEqual([{ name: "b", callId: "c2", output: "plain text" }]);
    expect(lastToolOutputs({ messages: [{ role: "user", content: "hi" }] })).toEqual([]);
  });
});
