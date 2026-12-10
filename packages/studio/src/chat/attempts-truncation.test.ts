// A chat reply says when the model's output limit cut it (R605): the agent step's stored outputTruncation is part of the
// reply the chat API returns (and the page shows), never inferred from the text; a normal reply has no such field.
import type { JsonObject } from "@omega/core";
import type { StudioRunView } from "@omega/studio-protocol";
import { describe, expect, it } from "vitest";
import { replyOf } from "./attempts.js";

const cut = { reason: "output_limit", providerStopReason: "length" };
const view = (output: JsonObject) => ({ id: "run-1", status: "succeeded", output: null,
  steps: [{ nodeId: "agent", kind: "agent", status: "succeeded", superstep: 0, startedAt: "t", endedAt: "t", input: "x", output }] }) as unknown as StudioRunView;

describe("a chat reply cut at the model's output limit", () => {
  it("carries the stored outputTruncation", () => {
    const reply = replyOf(view({ content: "partial answer", toolResults: [], outputTruncation: cut }), []);
    expect(reply.text).toBe("partial answer");
    expect(reply.outputTruncation).toEqual(cut);
  });

  it("has none when the reply ended normally, or when the stored value is not a truncation", () => {
    expect(Object.hasOwn(replyOf(view({ content: "done", toolResults: [] }), []), "outputTruncation")).toBe(false);
    expect(Object.hasOwn(replyOf(view({ content: "done", toolResults: [], outputTruncation: "yes" }), []), "outputTruncation")).toBe(false);
  });
});
