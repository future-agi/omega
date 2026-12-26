/** A line that only looks runs without a card, so it shows no file that holds secrets: the lines are run here as Omega runs them. */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { openFolder } from "./looking-commands.js";
import { withReplacedParts } from "./plain-command-line.js";
import { ReadRootSandbox } from "./read-root-sandbox.js";
import { kindsOfLine } from "./yes-kinds.js";

let root: string;
const put = (file: string, text: string): void => {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), text);
};
const git = (...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
    cwd: root,
    encoding: "utf8",
  });
/** The line as Omega runs it when it only looks; undefined when it asks. */
const looksAt = (line: string): string | undefined => {
  const kinds = kindsOfLine(openFolder(root)!, line);
  return kinds !== undefined && kinds.steps.every(({ kind }) => kind === "looks")
    ? withReplacedParts(line, kinds.changes)
    : undefined;
};
const outputOf = (line: string): string =>
  execFileSync("bash", ["-c", line], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

beforeAll(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-looks-secrets-")));
  git("init", "-q", "-b", "main");
  for (const file of ["README.md", "src/a.js", "src/secrets.ts", "packages/cli/b.js"])
    put(file, "plain\n");
  for (const file of [
    ".env",
    ".npmrc",
    "packages/cli/.env.local",
    "secrets/k",
    "prod.env",
    "terraform.tfstate",
    "config/service-account.json",
    ".pgpass",
    ".vault-token",
    ".config/gh/hosts.yml",
    "keys/server.key",
    "left/.env",
    "right/.env",
  ])
    put(file, "K=MARK1\n");
  put("left/x", "one\n");
  put("right/x", "two\n");
  git("add", "-f", ".");
  git("commit", "-q", "-m", "one");
  put(".env", "K=MARK2\n");
  put("README.md", "changed\n");
  git("commit", "-q", "-am", "two");
  git("tag", "keeps", git("rev-parse", "HEAD:.env").trim());
  put(".env", "K=MARK3\n");
  put("prod.env", "K=MARK3\n");
  put("README.md", "changed again\n");
  git("stash", "store", git("stash", "create").trim());
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

it.each([
  "git diff",
  "git diff HEAD~1",
  "git diff HEAD~1 HEAD",
  "git diff HEAD~1..HEAD",
  "git diff --stat",
  "git diff src",
  "git diff README.md",
  "git diff HEAD~1 -- README.md src",
  "git show",
  "git show HEAD~1",
  "git show HEAD:README.md",
  "git show main",
  "git log -p",
  "git log --all -p",
  "git log --oneline -5",
  "git log -p --stat -1",
  "git log -5 --since '2 weeks ago' --author t --date=short",
  "git log -S plain --oneline",
  "git diff --stat -U3",
  "git diff --stat --word-diff HEAD~1",
  "git diff --name-status --diff-filter=M",
  "git status -uno src",
  "git branch --list 'ma*'",
  "git branch --merged main",
  "git branch --sort=-committerdate",
  "git tag",
  "git tag -l 'k*'",
  "git tag --sort=-creatordate",
  "git tag --format='%(refname:short) %(objecttype) %(contents:subject)'",
  "git branch --format='%(if)%(HEAD)%(then)* %(end)%(refname:short) %(authordate:relative)'",
  "git show -s --format=%s HEAD~1",
  "git show --stat HEAD~1 HEAD",
  "git stash list -1",
  "git stash show",
  "git stash show --name-only 'stash@{0}'",
  "git blame -L 1,1 README.md",
  "git ls-files --others --exclude-standard",
  "git grep -n K= || true",
  "git grep plain src",
  "git grep -l -e plain -- packages",
  "git grep -ne plain HEAD~1",
  "git grep -A 1 K= HEAD~1 -- '*' packages || true",
  "git check-ignore -v README.md || true",
  "git rev-parse --show-prefix",
  "git rev-list --count HEAD",
  "git merge-base main HEAD",
  "git describe --tags --always",
  "git shortlog -sn HEAD",
  "git reflog",
  "git reflog -5",
  "git config --get core.filemode",
  "git for-each-ref --format='%(refname:short)' refs/heads",
  "git remote",
  "git worktree list",
  "git --no-pager log --oneline -3",
  "git -C packages/cli status -sb",
  "git -C packages/cli --no-pager diff",
  "cd packages/cli && git diff",
  "cd packages && git show HEAD~1",
  "grep -rn K= . || true",
  "diff left/x right/x || true",
])("needs no card and shows no secret: %s", (line) => {
  const run = looksAt(line);
  expect(run).toBeDefined();
  expect(outputOf(run!)).not.toContain("MARK");
});

it("runs so in the sandbox of the chat, which refuses a line that names a protected file", async () => {
  const sandbox = new ReadRootSandbox({
    primaryRoot: root,
    policyOptions: { confineShell: "off" },
  });
  try {
    for (const line of ["git diff", "git show HEAD~1", "cd packages && git log -p"]) {
      const { stdout, exitCode } = await sandbox.run({
        command: "bash",
        args: ["-c", looksAt(line)!],
        cwd: ".",
      });
      expect([exitCode, stdout.includes("MARK")], line).toEqual([0, false]);
    }
  } finally {
    await sandbox.dispose();
  }
});

it("still shows the rest", () => {
  const shown = (line: string): string => outputOf(looksAt(line)!);
  expect(shown("git diff")).toContain("changed again");
  expect(shown("git show")).toContain("+changed");
  expect(shown("cd packages/cli && git diff")).toContain("changed again");
  expect(shown("git log -p")).toContain("secrets.ts");
  expect(shown("grep -rn plain .")).toContain("src/secrets.ts");
});

it.each([
  "git branch feat",
  "git branch --sort=refname feat",
  "git branch -l feat",
  "git branch -a -D main",
  "git tag v1",
  "git tag --sort=refname v1",
  "git tag -d keeps",
  "git stash",
  "git stash show -p",
  "git stash drop",
  "git config user.name x",
  "git config --list",
  "git config --unset user.name",
  "git config http.extraheader",
  "git reflog expire --all",
  "git reflog delete HEAD@{0}",
  "git remote show origin",
  "git remote prune origin",
  "git remote add a b",
  "git worktree add ../x",
  "git describe --dirty",
  "git grep K= .env",
  "git grep K= -- '*.env'",
  "git grep K= HEAD~1 -- secrets",
  "git grep -O K=",
  "git grep --no-index K=",
  "git grep -en HEAD:.env",
  "git grep -ei HEAD",
  "git tag --format='%(raw)'",
  "git tag -l --format='%(*raw:size)'",
  "git for-each-ref --format='%(contents)'",
  "git show -s keeps",
  "git show --stat keeps",
  "git show --name-only HEAD keeps",
  "git show --summary HEAD:.env",
  "git grep -f README.md",
  "git log --output=x",
  "git log -S --output=x",
  "git -c core.pager=x log",
  "git --exec-path=x log",
  "git --git-dir=x log",
  "git -C .. log",
  "git -C secrets log",
  "git -C README.md log",
  "git -C",
  "git --no-pager",
  "git show keeps",
  "git show HEAD:.env",
  "git show :0:.env",
  "git show HEAD:prod.env",
  "git show HEAD:secrets/k",
  "git diff .env",
  "git diff HEAD -- prod.env",
  "git log -p --follow README.md",
  "git show HEAD HEAD:README.md",
  "diff left right",
  "cat secrets/k",
  "cat prod.env",
  "cat terraform.tfstate",
  "cat config/service-account.json",
  "head .pgpass",
  "cat .vault-token",
  "cat .config/gh/hosts.yml",
])("asks: %s", (line) => {
  expect(looksAt(line)).toBeUndefined();
});

it("asks for the file behind a name that git made of its content, and for an address with a password", () => {
  const blob = git("rev-parse", "HEAD:.env").trim();
  expect(looksAt(`git show ${blob}`)).toBeUndefined();
  expect(looksAt(`git diff ${blob} HEAD`)).toBeUndefined();
  git("remote", "add", "origin", "https://example.com/o/r.git");
  expect(looksAt("git remote -v")).toBeDefined();
  git("remote", "set-url", "origin", "https://me:MARK@example.com/o/r.git");
  expect(looksAt("git remote -v")).toBeUndefined();
  git("remote", "remove", "origin");
});
