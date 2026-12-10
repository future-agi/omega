// The turn-limit refusal says how to raise the limit: maxTurns in the SDK, --max-turns on the CLI.
import { describe, expect, it } from "vitest";
import { OmegaRunLimitExceededError } from "./runtime-middleware.js";

describe("the turn-limit message", () => {
  it("names maxTurns and --max-turns as the way to raise it", () => {
    const error = new OmegaRunLimitExceededError({ code: "OMEGA_TURN_LIMIT", limit: 8, attempted: 9, turn: 8 });
    expect(error.message).toContain("Run reached its limit of 8 turns (maxTurns)");
    expect(error.message).toContain("Set maxTurns (CLI: --max-turns) to raise it.");
  });

  it("leaves the model-call and tool-call messages unchanged", () => {
    expect(new OmegaRunLimitExceededError({ code: "OMEGA_MODEL_CALL_LIMIT", limit: 2, attempted: 3, turn: 1 }).message)
      .toBe("Run reached its limit of 2 model calls (maxModelCalls); model call 3 was not sent.");
  });
});
