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
