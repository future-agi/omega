import type { Message } from "@omega/core";
import { describe, expect, it } from "vitest";
import { withoutSettledSteeringRows } from "./transcript-turns.js";

const steering = (content: string): Message => ({
  role: "user",
  content,
  metadata: { omegaSyntheticTurn: "steering" },
});

describe("withoutSettledSteeringRows", () => {
  it("drops guard rows raised inside earlier turns, answered or failed", () => {
    const history: Message[] = [
      { role: "user", content: "fc1 loop forever" },
      steering("[tool convergence guard]\nStop repeating this exact call."),
      steering("[tool convergence guard]\nStop repeating this exact call."),
      { role: "user", content: "edit the file" },
      { role: "user", content: "[implementation completion gate]\nAudit before finishing." },
      { role: "assistant", content: "edited" },
    ];

    expect(withoutSettledSteeringRows(history).map((message) => message.content)).toEqual([
      "fc1 loop forever",
      "edit the file",
      "edited",
    ]);
  });

  it("keeps turn openers, /compact summaries and ordinary bracketed prompts", () => {
    const history: Message[] = [
      { role: "user", content: "[compacted]", metadata: { omegaSyntheticTurn: "compact-summary" } },
      steering("[automatic continuation context]\nContinue the task."),
      { role: "assistant", content: "continued" },
      { role: "user", content: "[1] fix the parser" },
      { role: "assistant", content: "fixed" },
    ];

    expect(withoutSettledSteeringRows(history)).toEqual(history);
  });
});
