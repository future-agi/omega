import { describe, expect, it } from "vitest";
import type { TraceEvent } from "@omega/core";
import { settingsNotSentLine } from "./settings-not-sent.js";

const requested = (data: object): TraceEvent =>
  ({ kind: "model.requested", data }) as unknown as TraceEvent;

describe("the line about a setting that was not sent", () => {
  it("names the model and the setting once", () => {
    const event = requested({
      model: "claude-opus-5-6",
      appliedDefaults: { notSent: ["toolChoice", "temperature"] },
    });
    expect(settingsNotSentLine([requested({}), event, event])).toBe(
      "omega run: claude-opus-5-6 takes no temperature, so the setting was not sent.",
    );
  });

  it("names several settings, and says what a model does without a budget", () => {
    const event = (...notSent: string[]) =>
      requested({ model: "claude-opus-5-6", appliedDefaults: { notSent } });
    expect(settingsNotSentLine([event("temperature", "topP", "topK")])).toBe(
      "omega run: claude-opus-5-6 takes no temperature, top_p or top_k, so these settings were not sent.",
    );
    expect(settingsNotSentLine([event("thinkingBudget")])).toBe(
      "omega run: claude-opus-5-6 takes no thinking budget, so the setting was not sent. The model decides itself how much to think.",
    );
  });

  it.each([
    ["claude-opus-5-6", "claude-opus-5-5", "claude-opus-5-5"],
    ["claude-opus-5-6", "claude-opus-5-6-20260901", "claude-opus-5-6"],
    ["anthropic:claude-opus-5-6", "claude-opus-5-6", "anthropic:claude-opus-5-6"],
    ["claude-opus-5-6", undefined, "claude-opus-5-6"],
  ])("asked %s, answered %s: names %s", (model, responseModel, named) => {
    const responded = { kind: "model.responded", data: { responseModel } } as unknown as TraceEvent;
    expect(
      settingsNotSentLine([
        requested({ model, appliedDefaults: { notSent: ["temperature"] } }),
        responded,
      ]),
    ).toContain(`omega run: ${named} takes`);
  });

  it("says nothing when every setting was sent", () => {
    expect(
      settingsNotSentLine([
        requested({ appliedDefaults: { notSent: ["toolChoice"] } }),
        requested({ appliedDefaults: {} }),
        requested({}),
      ]),
    ).toBeUndefined();
  });
});
