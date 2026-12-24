import { describe, expect, it } from "vitest";
import { contextTokensAfter, requestTokens } from "./request-size.js";

const usage = { inputTokens: 200, outputTokens: 50 };

describe("the size of one model call", () => {
  it("leaves out a reply that was thrown away", () => {
    const response = {
      usage,
      metadata: {
        discardedReply: { reason: "schema_enforcement_failed", inputTokens: 90, outputTokens: 20 },
      },
    };
    expect(requestTokens(response)).toBe(110);
    expect(contextTokensAfter(response)).toBe(140);
  });

  it.each([
    ["no metadata", undefined],
    ["other metadata", { toolChoiceNotMet: "required" }],
    ["an empty mark", { discardedReply: null }],
    ["counts that cannot be right", { discardedReply: { inputTokens: 900, outputTokens: -1 } }],
  ])("is the reported usage with %s", (_name, metadata) => {
    expect(requestTokens({ usage, metadata })).toBe(200);
    expect(contextTokensAfter({ usage, metadata })).toBe(250);
  });

  it("is unknown when the provider reported nothing", () => {
    expect(requestTokens(undefined)).toBeUndefined();
    expect(requestTokens({})).toBeUndefined();
    expect(contextTokensAfter({})).toBe(0);
  });
});
