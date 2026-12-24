import { describe, expect, it } from "vitest";
import { failedPipedTurnsLine, pipedTurnsFailTheCommand } from "./piped-turn-status.js";

describe("the failed turns of a piped chat", () => {
  it("are named in one line", () => {
    expect(failedPipedTurnsLine([], 3)).toBeUndefined();
    expect(failedPipedTurnsLine([2], 3)).toBe("omega chat: turn 2 of 3 failed.\n");
    expect(failedPipedTurnsLine([1, 4, 9], 10)).toBe(
      "omega chat: turns 1, 4 and 9 of 10 failed.\n",
    );
    const many = failedPipedTurnsLine(
      Array.from({ length: 500 }, (_, index) => index + 1),
      600,
    )!;
    expect(many).toMatch(
      /^omega chat: 500 of 600 turns failed, the first ones are 1, 2, .*, 20\.\n$/u,
    );
  });

  it("fail the command with --json, and in plain text only when nothing was answered", () => {
    expect(pipedTurnsFailTheCommand({ failed: 1, answered: 9, json: false })).toBe(false);
    expect(pipedTurnsFailTheCommand({ failed: 1, answered: 9, json: true })).toBe(true);
    expect(pipedTurnsFailTheCommand({ failed: 2, answered: 0, json: false })).toBe(true);
    expect(pipedTurnsFailTheCommand({ failed: 0, answered: 0, json: false })).toBe(false);
  });
});
