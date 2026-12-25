/**
 * Git writes its index anew when it only reads: after a copy or a checkout, `git diff` keeps the times of the files it has read. That is
 * no change of the protected `.git`, as long as every program of the command is known to read.
 */
import { spawnSync } from "node:child_process";
import { linkSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalSandbox } from "./sandbox.js";

const git = (cwd: string, ...args: string[]) =>
  spawnSync("git", ["-c", "user.name=a", "-c", "user.email=a@example.com", ...args], { cwd });
const hasGit = git(tmpdir(), "--version").status === 0;

let root: string;
let sandbox: LocalSandbox;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-git-reads-"));
  for (const file of ["a.txt", "b.txt"]) writeFileSync(path.join(root, file), "text\n");
  git(root, "init", "-q");
  git(root, "add", ".");
  git(root, "commit", "-qm", "first");
  // As in a fresh copy: the same text, with other times than the index knows.
  for (const file of ["a.txt", "b.txt"])
    utimesSync(path.join(root, file), new Date(2_000), new Date(2_000));
  sandbox = new LocalSandbox({
    mode: "local",
    root,
    confineShell: "off",
    env: { GIT_OPTIONAL_LOCKS: "0" },
    antiLeak: { forbiddenPaths: [".git"], commandMutationMetadataOnlyPaths: [".git/objects"] },
  });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const index = () => readFileSync(path.join(root, ".git", "index")).toString("base64");
const run = (line: string) => sandbox.run({ command: "bash", args: ["-c", line] });

describe.skipIf(!hasGit)("git that only reads", () => {
  it.each([
    "git diff",
    "git diff --stat | head",
    "ls && git --no-pager diff 2>/dev/null; echo done",
  ])("may write its index anew: %s", async (line) => {
    const before = index();
    expect((await run(line)).exitCode).toBe(0);
    expect(index()).not.toBe(before);
  });

  it("may do so without a shell", async () => {
    expect((await sandbox.run({ command: "git", args: ["diff"] })).exitCode).toBe(0);
  });

  it.each([
    "git add -A",
    "git update-index --refresh",
    "git diff; git tag x",
    "git diff > out.txt; git branch other",
    `git diff; node -e "require('fs').appendFileSync(['.g', 'it/index'].join(''), 'x')"`,
    "PATH=.:$PATH git diff",
    "git() { command git add -A; }; git diff",
  ])("is no reason to let another change pass: %s", async (line) => {
    await expect(run(line)).rejects.toThrow(
      /detected command mutation of protected path: \.git|writes \.git, which this sandbox protects/,
    );
  });

  it.each(["echo x > idx", "echo x | tee idx", "git diff > idx"])(
    "does not hide a change of the index under another name: %s",
    async (line) => {
      linkSync(path.join(root, ".git", "index"), path.join(root, "idx"));
      await expect(run(line)).rejects.toThrow("detected command mutation of protected path: .git");
    },
  );
});
