import { beforeEach, describe, expect, it, vi } from "vitest";
import { currentGitBranch, resetGitBranchCacheForTests } from "./git-branch.js";

describe("currentGitBranch", () => {
  beforeEach(() => {
    resetGitBranchCacheForTests();
  });

  it("returns the branch from the injected reader", () => {
    const read = vi.fn().mockReturnValue("main");
    expect(currentGitBranch("/repo", () => 0, read)).toBe("main");
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("memoizes within the TTL window (one read across the four per-turn renders)", () => {
    const read = vi.fn().mockReturnValue("main");
    let clock = 1_000;
    const now = () => clock;
    currentGitBranch("/repo", now, read);
    clock = 1_500; // < 2s TTL
    currentGitBranch("/repo", now, read);
    currentGitBranch("/repo", now, read);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("re-reads after the TTL expires so a mid-session branch switch is reflected", () => {
    const read = vi.fn().mockReturnValueOnce("main").mockReturnValueOnce("feature/x");
    let clock = 1_000;
    const now = () => clock;
    expect(currentGitBranch("/repo", now, read)).toBe("main");
    clock = 4_000; // > 2s TTL
    expect(currentGitBranch("/repo", now, read)).toBe("feature/x");
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("is fail-soft: returns undefined when the reader cannot resolve a branch", () => {
    const read = vi.fn().mockReturnValue(undefined);
    expect(currentGitBranch("/not-a-repo", () => 0, read)).toBeUndefined();
  });

  it("caches per workspace independently", () => {
    const read = vi.fn().mockImplementation((root: string) => (root === "/a" ? "main" : "dev"));
    expect(currentGitBranch("/a", () => 0, read)).toBe("main");
    expect(currentGitBranch("/b", () => 0, read)).toBe("dev");
  });
});
