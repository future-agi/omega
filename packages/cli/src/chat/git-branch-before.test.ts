import { afterEach, expect, it, vi } from "vitest";

const started = vi.hoisted(() => ({ sync: 0, behind: 0 }));
vi.mock("../own-programs.js", async (original) => ({
  ...(await original<typeof import("../own-programs.js")>()),
  execFileSync: () => {
    started.sync += 1;
    return "asked-now\n";
  },
  execFile: (...given: unknown[]) => {
    started.behind += 1;
    setImmediate(() =>
      (given.at(-1) as (error: null, stdout: string) => void)(null, "asked-before\n"),
    );
  },
}));
const { branchReadBefore, currentGitBranchAsync, resetGitBranchCacheForTests } = await import(
  "./git-branch.js"
);

afterEach(() => {
  resetGitBranchCacheForTests();
  started.sync = started.behind = 0;
});

it("the branch that the launch has read is there without another git, also when that was a while ago", async () => {
  await currentGitBranchAsync("/nowhere/shop");
  expect(branchReadBefore("/nowhere/shop")).toEqual({ branch: "asked-before", isOld: false });
  expect(branchReadBefore("/nowhere/shop", () => Date.now() + 60_000)).toEqual({
    branch: "asked-before",
    isOld: true,
  });
  expect(started).toEqual({ sync: 0, behind: 1 });
});

it("leaves the first branch lookup to the asynchronous launch work", async () => {
  expect(branchReadBefore("/nowhere/other")).toEqual({ branch: undefined, isOld: true });
  expect(started).toEqual({ sync: 0, behind: 0 });
  await currentGitBranchAsync("/nowhere/other");
  expect(started).toEqual({ sync: 0, behind: 1 });
});
