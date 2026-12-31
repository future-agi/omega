import { describe, expect, it } from "vitest";
import { parseServeArgs, serveHelp } from "./serve-command.js";

describe("omega serve --swarm-approvers", () => {
  it("takes user ids separated by commas, more than once", () => {
    const args = ["--swarm-approvers", "ada, grace", "--swarm-approvers=ada,lin"];
    expect(parseServeArgs(args).swarmApprovers).toEqual(["ada", "grace", "lin"]);
    expect(parseServeArgs([])).not.toHaveProperty("swarmApprovers");
    expect(serveHelp()).toContain("--swarm-approvers <id,…>");
  });

  it("refuses an empty id", () => {
    for (const value of ["", "ada,", " , "])
      expect(() => parseServeArgs(["--swarm-approvers", value])).toThrow("--swarm-approvers");
  });
});
