import { describe, expect, it } from "vitest";
import { classifyGitRunFailure, formatReviewDiffFailure } from "./git-diff-failure.js";
import { computeReviewDiff, parseReviewScope, type GitRunner } from "./git-diff.js";
import { onlyInProject } from "../own-programs.js";

/** A runner that fails `git diff` and answers the probes however the test asks. */
function runner(options: {
  readonly hasGit?: boolean;
  readonly insideWorkTree?: boolean;
}): GitRunner {
  return (args) => {
    if (args[0] === "--version") {
      if (options.hasGit === false) { throw new Error("spawn git ENOENT"); }
      return "git version 2.43.0\n";
    }
    if (args[0] === "rev-parse" && args[1] === "--is-inside-work-tree") {
      if (options.insideWorkTree !== true) { throw new Error("fatal: not a git repository"); }
      return "true\n";
    }
    throw new Error("fatal: not a git repository");
  };
}

describe("git diff failure classification (OMEGA-QA-008)", () => {
  it("classifies a non-repository, a missing git, and a genuine git error apart", async () => {
    expect(await classifyGitRunFailure("/tmp/plain", runner({}))).toBe("not-a-repository");
    expect(await classifyGitRunFailure("/tmp/plain", runner({ hasGit: false }))).toBe("git-unavailable");
    expect(await classifyGitRunFailure("/tmp/repo", runner({ insideWorkTree: true }))).toBe("git-failed");
  });

  it("says why git is not used in a folder that is not trusted, and when to try again", async () => {
    const said = async (gitIs: "closed" | "looking") => {
      const cause = await classifyGitRunFailure("/tmp/repo", runner({ insideWorkTree: true }), gitIs);
      return formatReviewDiffFailure({ ok: false, cause } as never, "/tmp/repo");
    };
    expect(await said("closed")).toMatch(/until you trust it[^]*\/trust changes that/);
    expect(await said("looking")).toContain("Try again in a moment");
    expect(`${await said("closed")}${await said("looking")}`).not.toMatch(/install/i);
  });

  it("names /trust where the only git is one of the project's own environment", async () => {
    const said = () => formatReviewDiffFailure({ ok: false, cause: "git-unavailable" } as never, "/tmp/repo");
    expect(said()).toContain("Install git");
    onlyInProject.set("git", { place: "/tmp/repo/env/bin/git", because: "not trusted" });
    expect(said()).toMatch(/once you trust this folder[^]*\/trust changes that/);
    onlyInProject.clear();
  });

  it("surfaces the cause through computeReviewDiff instead of one lumped reason", async () => {
    const result = await computeReviewDiff("/tmp/plain", parseReviewScope("--uncommitted"), runner({}));
    expect(result.ok).toBe(false);
    expect(result.cause).toBe("not-a-repository");
  });

  it("says it needs a git repository, names the folder checked, and never says connection", async () => {
    const result = await computeReviewDiff("/tmp/plain", parseReviewScope("--uncommitted"), runner({}));
    const text = formatReviewDiffFailure(result, "/tmp/plain");

    expect(text).toContain("/diff needs a git repository");
    expect(text).toContain("/tmp/plain");
    expect(text).toContain("git init");
    expect(text).not.toContain("TUI-FILE-002");
    expect(text).not.toMatch(/connection/iu);
  });

  it("tells the operator to name a branch when no default base resolves", async () => {
    const result = await computeReviewDiff("/tmp/repo", parseReviewScope("--base"), (args) => {
      if (args[0] === "rev-parse") { throw new Error("no such ref"); }
      return "";
    });
    expect(result.cause).toBe("unresolved-base");
    expect(formatReviewDiffFailure(result, "/tmp/repo")).toContain("/diff --base <branch>");
  });

  it("reports git being absent as its own cause, not as a missing repository", async () => {
    const result = await computeReviewDiff("/tmp/plain", parseReviewScope("--uncommitted"), runner({ hasGit: false }));
    expect(result.cause).toBe("git-unavailable");
    expect(formatReviewDiffFailure(result, "/tmp/plain")).toContain("needs git");
  });
});
