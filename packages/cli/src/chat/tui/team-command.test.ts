import { describe, expect, it } from "vitest";
import { resolveTuiSlash } from "./slash.js";
import { teamHint, teamWordOf } from "./team-command.js";

describe("what stands behind /team", () => {
  it("knows a word about the team that is there from a job for a new one", () => {
    for (const typed of ["", "status", "show", "list", "Status ", "open"])
      expect(teamWordOf(typed), typed).toBe("show");
    for (const typed of ["help", "?", "--help"]) expect(teamWordOf(typed), typed).toBe("help");
    for (const typed of ["close", "off"]) expect(teamWordOf(typed), typed).toBe("close");
    for (const typed of [
      "stop",
      "Stop!",
      "stop all",
      "stop them now",
      "stop the team",
      "cancel it",
    ])
      expect(teamWordOf(typed), typed).toBe("stop");
    for (const typed of [
      "look for mistakes in src",
      "list the TODOs in src",
      "stop the leak in src/mail.ts",
      "show me what is wrong in the login",
      "stop everything in the pipeline from failing",
      "close the open handles in src",
      "statuses",
    ])
      expect(teamWordOf(typed), typed).toBeUndefined();
  });

  it("only a job goes to Omega", () => {
    expect(resolveTuiSlash("/team")).toEqual({ kind: "team" });
    expect(resolveTuiSlash("/team status")).toEqual({ kind: "team" });
    expect(resolveTuiSlash("/team stop")).toEqual({ kind: "team", word: "stop" });
    expect(resolveTuiSlash("/team list the TODOs in src")).toEqual({
      kind: "team",
      job: "list the TODOs in src",
    });
    expect(teamHint({}, " look at src")).toMatchObject({
      enter: "Enter asks Omega for a team",
      effectLabel: "asks the AI",
    });
    expect(teamHint({}, " status")).toEqual({ enter: "Enter opens the board" });
  });
});
