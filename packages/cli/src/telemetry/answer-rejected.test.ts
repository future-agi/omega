import { describe, expect, it } from "vitest";
import { HostRejectedAnswerError } from "../chat/tui/turn-failure-disposition.js";
import { classifyTelemetryErrorClass, sanitizeTelemetryProperties } from "./schema.js";

describe("telemetry of an answer that the chat refused", () => {
  it.each([
    "Omega runtime completed without an accepted final answer.",
    // Words that name another class when a provider says them.
    "The answer quotes a timeout, a 429 rate limit and an unauthorized request.",
  ])("has a class of its own, whatever the reason says: %s", (reason) => {
    const error = new HostRejectedAnswerError(reason);
    const sent = sanitizeTelemetryProperties("tui_provider_error", {
      provider: "openai",
      model: "gpt-5.4",
      error_class: classifyTelemetryErrorClass(error),
      surface: "tui",
    });
    expect(sent).toMatchObject({ error_class: "answer_rejected" });
    expect(JSON.stringify(sent)).not.toContain(reason.slice(0, 20));
  });

  it("is not given to another error with such words", () => {
    expect(classifyTelemetryErrorClass(new Error("HostRejectedAnswerError"))).toBe("other");
    expect(classifyTelemetryErrorClass("HostRejectedAnswerError: refused")).toBe("other");
  });
});
