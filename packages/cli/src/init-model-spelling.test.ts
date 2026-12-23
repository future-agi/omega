import { describe, expect, it } from "vitest";
import { initModelEnvironment } from "./init-command-model.js";

describe("omega init --model without the provider's colon", () => {
  it.each([
    ["gpt-4o-mini", "openai:gpt-4o-mini"],
    ["o3-mini", "openai:o3-mini"],
    ["openai/gpt-4o-mini", "openai:gpt-4o-mini"],
    ["claude-sonnet-4-5", "anthropic:claude-sonnet-4-5"],
    ["gemini-3.5-flash", "google:gemini-3.5-flash"],
    ["openrouter/meta-llama/llama-4", "openrouter:meta-llama/llama-4"],
  ])("%s: refuses it and gives the spelling init reads, which it then takes", (typed, spelled) => {
    expect(() => initModelEnvironment(typed)).toThrow(
      `omega init: unsupported --model ${JSON.stringify(typed)}. Did you mean --model ${spelled}? Use echo or a native vendor:model`,
    );
    expect(initModelEnvironment(spelled).length).toBeGreaterThan(0);
  });

  it.each(["openai", "my-model", "nobody/some-model", "gpt-4o mini", "sk-test/x y"])(
    "%s: no guess, the general words",
    (typed) => {
      expect(() => initModelEnvironment(typed)).toThrow(
        `unsupported --model ${JSON.stringify(typed)}. Use echo or a native vendor:model (for example openai:gpt-4o-mini).`,
      );
    },
  );
});
