import { describe, expect, it } from "vitest";
import { modelResponseRejectedToolCall } from "./model-finish-reason.js";
import { modelResponseCutAtOutputCap, modelResponseOutputCapStop } from "./model-finish-reason-output-cap.js";
import type { ModelResponse } from "./types.js";

const ending = (raw: unknown): ModelResponse => ({ content: "I'll start by looking up all", raw } as ModelResponse);

describe("modelResponseCutAtOutputCap", () => {
  it.each([
    [{ finishReasons: ["length"] }],
    [{ stopReason: "max_tokens" }],
    [{ finishReason: "MAX_TOKENS" }],
    [{ finishReason: "max_output_tokens" }],
    [{ finishReasons: ["stop", "length"] }]
  ])("is true for a reply the vendor stopped at its output cap: %j", (raw) => {
    expect(modelResponseCutAtOutputCap(ending(raw))).toBe(true);
  });

  it.each([[{ finishReasons: ["stop"] }], [{ stopReason: "end_turn" }], [{ finishReason: "STOP" }], [{ finishReason: "SAFETY" }], [undefined], ["length"]])(
    "is false for any other ending, and when the adapter recorded none: %j",
    (raw) => {
      expect(modelResponseCutAtOutputCap(ending(raw))).toBe(false);
    }
  );

  it("is not a rejected tool call (the two readings never overlap)", () => {
    expect(modelResponseRejectedToolCall(ending({ finishReason: "MAX_TOKENS" }))).toBe(false);
  });
});

describe("modelResponseOutputCapStop", () => {
  it.each([
    [{ finishReasons: ["stop", "length"] }, "length"],
    [{ stopReason: "max_tokens" }, "max_tokens"],
    [{ finishReason: "max_output_tokens" }, "max_output_tokens"],
    // A reply that was not streamed keeps the vendor's own body as `raw`.
    [{ choices: [{ index: 0, finish_reason: "length" }] }, "length"],
    [{ stop_reason: "max_tokens" }, "max_tokens"],
    [{ finish_reason: "MAX_TOKENS" }, "MAX_TOKENS"],
    [{ done_reason: "length" }, "length"],
    [{ doneReason: "length" }, "length"],
    [{ status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }, "max_output_tokens"],
    [{ candidates: [{ finishReason: "MAX_TOKENS" }] }, "MAX_TOKENS"]
  ])("names the provider's own output-cap stop, verbatim: %j", (raw, reason) => {
    expect(modelResponseOutputCapStop(ending(raw))).toBe(reason);
    expect(modelResponseCutAtOutputCap(ending(raw))).toBe(true);
  });

  it.each([
    [{ choices: [{ finish_reason: "stop" }, { finish_reason: "tool_calls" }] }],
    [{ stop_reason: "end_turn" }],
    [{ stop_reason: "refusal" }],
    [{ finish_reason: "COMPLETE" }],
    [{ status: "incomplete", incomplete_details: { reason: "content_filter" } }],
    [{ candidates: [{ finishReason: "SAFETY" }] }],
    [{ choices: "length" }],
    [undefined]
  ])("is undefined for any other ending: %j", (raw) => {
    expect(modelResponseOutputCapStop(ending(raw))).toBeUndefined();
  });
});
