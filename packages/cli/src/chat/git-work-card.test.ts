import { describe, expect, it } from "vitest";
import type { CommandAnswer } from "./command-yes.js";
import {
  answerForGitWork,
  canLoseWork,
  factorOfGitWork,
  GIT_WORK_FACTOR,
  type GitWorkOnCard,
  ratingBesideGit,
  readGitWork,
} from "./git-work-card.js";

const entry = (detail: string) => ({ factor: "unresolvable_path_shape" as const, detail });
const LINE = [
  entry("git changes this repository: git commit, git tag"),
  entry("git commands of the line: git commit && npm test && git tag"),
  entry("beside git the line runs: npm test"),
];
const git: GitWorkOnCard = readGitWork({ unresolved: LINE }).git!;
const covers: CommandAnswer = {
  changes: [],
  card: { place: "shop", again: "x" },
  keep: () => undefined,
  forOnce: false,
  no: { keys: ["family"], label: "family" },
};

describe("a line of git commands on the card", () => {
  it("is taken out of what nobody could read", () => {
    const other = entry("a word whose value is known only when the line runs");
    expect(readGitWork({ unresolved: [...LINE, other] })).toEqual({
      git: {
        commands: ["git commit", "git tag"],
        says: [],
        outline: "git commit && npm test && git tag",
        beside: "npm test",
      },
      others: [other],
    });
    expect(readGitWork({ unresolved: [other] })).toEqual({ others: [other] });
  });

  it("is rated by what stands beside git", () => {
    const rate = (line: string): string => `rated ${line}`;
    const alone = { ...git, beside: "" };
    expect(ratingBesideGit(alone, ["git_network"], GIT_WORK_FACTOR, rate)).toBeUndefined();
    expect(ratingBesideGit(git, [], GIT_WORK_FACTOR, rate)).toBe("rated npm test");
    expect(ratingBesideGit(git, ["package_install"], undefined, rate)).toBe("rated");
    expect(ratingBesideGit(git, [], "outside_workspace_path", rate)).toBe("outside_workspace_path");
  });

  it("offers no answer for the chat when there is something to read, and a no is about this line", () => {
    const says = ["this can lose what is in that stash"];
    const before = { ...covers, covered: "before" };
    expect(answerForGitWork(before, { ...git, says }, "git stash drop", "key")).toEqual({
      changes: [],
      card: { place: "shop", always: "this can lose what is in that stash" },
      forOnce: true,
      no: { keys: ["key"], label: "git stash drop" },
    });
    expect(answerForGitWork(covers, git, "git commit", "key")).toMatchObject({
      card: { again: "x" },
      no: { keys: ["key"] },
    });
  });

  it("knows what can lose work from what only says more", () => {
    const says = (text: string) => ({ unresolved: [...LINE, entry(`git: ${text}`)] });
    expect(canLoseWork(says("this can lose what is in that stash"))).toBe(true);
    expect(canLoseWork(says("this writes your own commits anew"))).toBe(false);
    expect(canLoseWork(undefined)).toBe(false);
    const factor = (text: string) => factorOfGitWork(readGitWork(says(text)).git);
    expect(factor("this can lose what is in that stash")).toBe("git_destructive_local");
    expect(factor("this writes your own commits anew")).toBe("git_changes_repository");
    expect(factorOfGitWork(undefined)).toBeUndefined();
  });
});
