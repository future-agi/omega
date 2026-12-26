// Run settings offer a reasoning effort only when every agent of the run takes one: a model choice leaves an inline agent
// on its own model, so that agent's model decides too.
import { describe, expect, it } from "vitest";
import { sendsReasoningEffort } from "./run-options.js";

describe("Run settings: Reasoning effort with inline agents", () => {
  it("is offered when the inline agents are on models that take one too", () => {
    expect(sendsReasoningEffort("openai:o4-mini", ["anthropic:claude-x"], ["openai:gpt-5"])).toBe(true);
    expect(sendsReasoningEffort(undefined, ["openai:o4-mini"], [])).toBe(true);
  });

  it("is not offered when an inline agent is on another model", () => {
    expect(sendsReasoningEffort("openai:o4-mini", ["openai:o4-mini"], ["anthropic:claude-x"])).toBe(false);
    expect(sendsReasoningEffort(undefined, ["openai:o4-mini"], ["google:gemini-x"])).toBe(false);
  });
});
