import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { gitWorkOf } from "./sandbox-git-work.js";
import { LocalSandbox } from "./sandbox.js";

// Real git in a repository made for each test. Nothing reaches a network.
let root: string;
let home: string;
const env = (): NodeJS.ProcessEnv => ({ ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1" });
const git = (...args: string[]): string =>
  spawnSync("git", args, { cwd: root, encoding: "utf8", env: env() }).stdout.trim();
const write = (file: string, text: string): void => {
  mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  writeFileSync(path.join(root, file), text);
};
const subject = (): string => git("log", "-1", "--format=%s");
const readme = (): string => readFileSync(path.join(root, "README.md"), "utf8");
const staged = (): string[] => git("diff", "--cached", "--name-only").split("\n");

beforeAll(() => {
  const top = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-git-work-")));
  home = path.join(top, "home");
  root = path.join(top, "my app");
  mkdirSync(home);
  writeFileSync(path.join(home, ".gitconfig"), "[user]\nname = Ada\nemail = ada@example.com\n");
});
afterAll(() => rmSync(path.dirname(root), { recursive: true, force: true }));
afterEach(() => vi.unstubAllEnvs());

beforeEach(() => {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root);
  git("init", "-q", "-b", "main");
  write("README.md", "one\n");
  write("sub/note.txt", "note\n");
  write(".gitignore", ".env\n");
  write(".env", "A=1\n");
  git("add", ".");
  git("commit", "-qm", "first");
  git("switch", "-qc", "other");
  write("other.txt", "other\n");
  git("add", ".");
  git("commit", "-qm", "of the other branch");
  git("switch", "-q", "main");
  write("README.md", "one\ntwo\n");
  write("new.txt", "new\n");
}, 30_000);

const sandbox = (handsOn: boolean | ((file: string) => boolean) = true): LocalSandbox =>
  new LocalSandbox({
    mode: "local",
    root,
    confineShell: "off",
    env: { HOME: home, GIT_CONFIG_NOSYSTEM: "1" },
    antiLeak: {
      forbiddenPaths: [".git", ".env", "secrets", ".config/gcloud"],
      forbiddenNames: [".ssh"],
      ...(handsOn === false ? {} : { [Symbol.for("omega.sandbox.git-work")]: handsOn }),
    },
  });
const shell = (line: string) => ({ command: "bash", args: ["-lc", line] });
const detailsOf = async (line: string): Promise<string[]> =>
  (await sandbox().inspectCommand(shell(line))).unresolved.map(({ detail }) => detail);
const saysOf = async (line: string): Promise<string[]> =>
  (await detailsOf(line)).flatMap((text) => (text.startsWith("git: ") ? [text.slice(5)] : []));
const refusalOf = async (line: string): Promise<string | undefined> =>
  (await sandbox().inspectCommand(shell(line))).refusal;

describe("git commands of an ordinary day", () => {
  const branch = (): string => git("branch", "--show-current");
  it.each<[string, () => unknown, unknown]>([
    ["git add -A && git commit -m 'a change'", subject, "a change"],
    ["git add *.txt && git commit -m texts", subject, "texts"],
    [
      "cd sub && git add -A .. && git commit -q -m 'from below' && git log --oneline | head -3",
      subject,
      "from below",
    ],
    [
      "git commit -am \"$(cat <<'EOF'\nA long message\n\nwith `code`, $HOME and it's\nEOF\n)\"",
      () => git("log", "-1", "--format=%B"),
      "A long message\n\nwith `code`, $HOME and it's",
    ],
    ["git commit -a -q -F - <<'EOF'\nFrom a text\n\nmore\nEOF", subject, "From a text"],
    ["git switch -c feature/x", branch, "feature/x"],
    ["git checkout -b feature/y 2>&1 | tail -1", branch, "feature/y"],
    ["git remote add a https://example.com/a && git remote rename a b", () => git("remote"), "b"],
    ["git tag v1", () => git("tag"), "v1"],
    [
      "git add -A && git restore --staged new.txt && git reset -q README.md",
      () => git("diff", "--cached", "--name-only"),
      "",
    ],
    [
      "git add -A && git reset -q HEAD -- new.txt README.md",
      () => git("diff", "--cached", "--name-only"),
      "",
    ],
    ["git add new.txt && git reset", () => git("diff", "--cached", "--name-only"), ""],
    ["git checkout -q -b next HEAD", branch, "next"],
    ["git switch -c next main", branch, "next"],
    ["git checkout -b next main", branch, "next"],
    ["git restore README.md", readme, "one\n"],
    ["git config user.name Bea", () => git("config", "--local", "user.name"), "Bea"],
    ["git remote add origin https://example.com/a/b.git", () => git("remote"), "origin"],
  ])("runs once somebody was asked: %s", async (line, now, wanted) => {
    const [first] = await detailsOf(line);
    expect(first).toMatch(/^git changes this repository: git \w/);
    expect((await sandbox().run(shell(line))).exitCode).toBe(0);
    expect(now()).toBe(wanted);
  });

  it.each([["git"], ["git", "frob"], ["git", "frob", "x"], ["git", "--version"]])(
    "leaves a call it does not know as it was: %s %s %s",
    (...argv) => {
      expect(gitWorkOf(argv, root, root)).toBeUndefined();
    },
  );

  it("runs a program between them as before, and stops where the line stops", async () => {
    const line =
      "echo tested && git commit -qam 'after the test'; false && git tag never; git tag last";
    expect(await detailsOf(line)).toContain("git changes this repository: git commit, git tag");
    const result = await sandbox().run(shell(line));
    expect(result).toMatchObject({ exitCode: 0, stdout: "tested\n" });
    expect([subject(), git("tag")]).toEqual(["after the test", "last"]);
  });

  it.each<[string, readonly string[]]>([
    ["git add packages/api/x.ts", ["packages/api/x.ts"]],
    ["cd packages/api && git add x.ts", ["packages/api/x.ts"]],
    ["git add packages/api/x.ts packages/api/y.js", ["packages/api/x.ts", "packages/api/y.js"]],
    ["git add packages/api/*.ts", ["packages/api/x.ts"]],
    ["git add 'packages/api/*.ts' README.md", ["README.md", "packages/api/x.ts"]],
    ["git add packages/api/x.ts packages/api/deep", ["packages/api/deep/z", "packages/api/x.ts"]],
    ["git add packages/api", ["packages/api/deep/z", "packages/api/x.ts", "packages/api/y.js"]],
    ["cd packages && git add .", ["packages/api/deep/z", "packages/api/x.ts", "packages/api/y.js"]],
    ["npm --version && git add packages/api/x.ts", ["packages/api/x.ts"]],
  ])("takes new files in a folder that is new as a whole: %s", async (line, files) => {
    write(".gitignore", "");
    for (const file of ["x.ts", "y.js", "deep/z"]) write(`packages/api/${file}`, "new\n");
    expect((await sandbox().run(shell(line))).exitCode).toBe(0);
    expect(staged()).toEqual(files);
  });

  it.each([
    "git add 'app/[id]/page.tsx'",
    "git add app/[id]/page.tsx",
    "git add 'app/[id]'",
    "cd app && git add ./[id]/page.tsx",
  ])("takes a file with brackets in its name: %s", async (line) => {
    write(".gitignore", "");
    write("app/[id]/page.tsx", "new\n");
    expect((await sandbox().run(shell(line))).exitCode).toBe(0);
    expect(staged()).toEqual(["app/[id]/page.tsx"]);
  });

  it.each([
    "cd sub && git add :/",
    "cd sub && git add ':/*'",
    "git -C sub add ':(top)'",
    "cd sub && git add ':!x'",
    "cd sub && git add ':(top,glob)**'",
    "git add '[.]env'",
    "git add '?env' ':!x'",
    "git add ':!x'",
    "git add ':(top)*'",
    "git add '[s]ecrets/key'",
    "cd .config && git add '*'",
    "git add '.config/*'",
    "git add .config/nvim '.config/*'",
  ])("leaves the protected files out, whatever a word means to git: %s", async (line) => {
    write(".gitignore", "");
    // Windows has no files with these two names.
    const odd = process.platform === "win32" ? [] : ["?env", ":!x"];
    for (const file of [...odd, "[.]env", "secrets/key", "sub/.ssh/id", "sub/new.txt"])
      write(file, "made up\n");
    for (const file of ["gcloud/creds", "nvim/init.lua"]) write(`.config/${file}`, "made up\n");
    await sandbox()
      .run(shell(line))
      .catch(() => undefined);
    const taken = staged().filter((file) =>
      /^(?:\.env|secrets\/|\.config\/gcloud)|\.ssh/.test(file),
    );
    expect(taken).toEqual([]);
  });

  it("asks for the names where a pattern or a folder beside them would take a protected file", async () => {
    write("packages/api/x.ts", "new\n");
    write("packages/api/.ssh/id", "made up\n");
    for (const line of ["git add packages/api/*", "git add packages/api/x.ts packages/api/.ssh/.."])
      expect(await refusalOf(line)).toMatch(/Name the files one by one|protected path/);
    expect((await sandbox().run(shell("git add packages"))).exitCode).toBe(0);
    expect(staged()).toEqual(["packages/api/x.ts"]);
  });

  it("hands the exit code of git on to the next part", async () => {
    const line = 'git add nothing-here 2>/dev/null; echo "exit=$?"';
    expect((await sandbox().run(shell(line))).stdout).toBe("exit=128\n");
  });

  it("does not take a line break behind && for the end of a command", async () => {
    const line = "false &&\ngit commit -qam never\necho done |\n  cat";
    expect((await sandbox().run(shell(line))).stdout).toBe("done\n");
    expect(subject()).toBe("first");
  });

  it("makes a repository where there is none", async () => {
    rmSync(path.join(root, ".git"), { recursive: true });
    const line = "git init -q -b main && git add README.md && git commit -qm start";
    expect((await sandbox().run(shell(line))).exitCode).toBe(0);
    expect(subject()).toBe("start");
  });
});

describe("a protected file", () => {
  it.each([
    "git add -A",
    "git add .",
    "cd sub && git add --all",
    "git add './*' .",
    "git add -f .",
  ])("stays out of git, and the result says so: %s", async (line) => {
    write(".gitignore", "");
    write("sub/.ssh/id", "made up\n");
    const { exitCode, stderr } = await sandbox().run(shell(line));
    expect(exitCode).toBe(0);
    expect(stderr).toContain("omega: .env stays out of git here, because it is protected.");
    expect(staged()).toContain("new.txt");
    expect(staged().filter((file) => /\.env|\.ssh/.test(file))).toEqual([]);
  });

  it.each(["git add new.txt", "git add sub README.md", "git add nothere", "git commit -am x"])(
    "is no word of the result where nothing would have taken it: %s",
    async (line) => {
      write(".gitignore", "");
      expect((await sandbox().run(shell(line))).stderr).not.toContain("omega:");
    },
  );

  it("stays where it is when the folder is cleaned", async () => {
    const line = "git clean -fdx -e sub";
    expect(await saysOf(line)).toEqual(["this can lose files that are in no commit"]);
    expect((await sandbox().run(shell(line))).exitCode).toBe(0);
    expect(existsSync(path.join(root, "new.txt"))).toBe(false);
    expect(existsSync(path.join(root, ".env"))).toBe(true);
  });

  it("is named when one further down goes along: only that at the top is protected", async () => {
    write("packages/api/.env", "made up\n");
    const added = ["this takes packages/api/.env into git"];
    expect(await saysOf("git add -A")).toEqual([]);
    expect(await saysOf("git add -f packages")).toEqual(added);
    write(".gitignore", "");
    for (const line of [
      "git add -A",
      "git add packages/",
      "cd packages && git add .",
      "git add '*'",
    ])
      expect(await saysOf(line)).toEqual(added);
    expect(await saysOf("git add sub new.txt")).toEqual([]);
    expect(await saysOf("git add 'sub/*' 'pack*.json'")).toEqual([]);
    expect(await saysOf("git add 'packages/*'")).toEqual(added);
    expect(await saysOf("git commit -am x")).toEqual([]);
    const along = ["this takes your changes of packages/api/.env along"];
    git("add", "-A", "--", "packages");
    git("commit", "-qm", "with settings");
    expect(await saysOf("git commit -am x")).toEqual([]);
    write("packages/api/.env", "other\n");
    expect(await saysOf("git commit -am x")).toEqual(along);
  });

  it.each([
    "git restore .",
    "git restore :/",
    "git restore '*'",
    "cd sub && git restore ..",
    "git checkout -- .",
    "git checkout .",
    "git checkout -- README.md .",
    "git reset -q && git checkout -- .",
    "git rm -rfq .",
    "git rm -rfq '*'",
    "cd sub && git rm -rfq ':/*'",
  ])("keeps what was filled in, when git has an older one: %s", async (line) => {
    git("add", "-f", ".env");
    git("commit", "-qam", "a template");
    write(".env", "A=mine\n");
    write("README.md", "changed\n");
    const { stderr } = await sandbox().run(shell(line));
    expect(readFileSync(path.join(root, ".env"), "utf8")).toBe("A=mine\n");
    if (!line.includes("git rm")) {
      expect(readme()).toBe("one\ntwo\n");
      expect(stderr).toContain("omega: .env was left as it is, because it is protected.");
    }
  });

  it("is named when git keeps it already and takes its changes along", async () => {
    git("add", "-f", ".env");
    git("commit", "-qm", "with settings");
    expect(await saysOf("git commit -am more")).toEqual([]);
    write(".env", "A=2\n");
    expect(await saysOf("git commit -am more")).toEqual(["this takes your changes of .env along"]);
    expect(await saysOf("git commit -m more")).toEqual([]);
    expect(await saysOf("git commit -m more README.md")).toEqual([]);
  });

  it("names every other file that holds secrets by the rule of whoever asks the person", async () => {
    const holds = (file: string): boolean => /(?:\.key|prod\.env)$/.test(file);
    const says = async (line: string): Promise<string[]> =>
      (await sandbox(holds).inspectCommand(shell(line))).unresolved.flatMap(({ detail }) =>
        detail.startsWith("git: ") ? [detail.slice(5)] : [],
      );
    write("prod.env", "made up\n");
    write("certs/server.key", "made up\n");
    write("certs/readme.txt", "x\n");
    const both = ["this takes certs/server.key, prod.env into git"];
    for (const line of ["git add -A", "git add .", "git add certs prod.env", "git add '*'"])
      expect(await says(line)).toEqual(both);
    expect(await says("git add certs/server.key")).toEqual([
      "this takes certs/server.key into git",
    ]);
    expect(await says("cd certs && git add readme.txt")).toEqual([]);
    expect(await says("git add -u")).toEqual([]);
    git("add", "prod.env");
    git("commit", "-qm", "with settings");
    write("prod.env", "other\n");
    expect(await says("git commit -am x")).toEqual(["this takes your changes of prod.env along"]);
    expect(await says("git commit -m x README.md")).toEqual([]);
  });

  it.each([
    "git add -f .env",
    "git commit -F.env",
    "git commit -qF.env",
    "git tag -aF .env v1",
    "git commit -qF.env --allow-empty && git log -1",
  ])("is not read as a message or added by its name: %s", async (line) => {
    expect(await refusalOf(line)).toContain("protected path: .env");
  });

  it("is not read back from a message by another part of the line", async () => {
    const line = "git commit --allow-empty -qm .env; git log -1 --format=%B | xargs cat";
    expect(await refusalOf(line)).toContain("protected path: .env");
  });
});

describe("commands that put another version of files into the folder", () => {
  it.each([
    "git switch other",
    "git switch -c next other",
    "git switch -C main other",
    "git switch --detach",
    "git switch --orphan empty",
    "git switch -",
    "git checkout other",
    "git checkout main~0",
    "git checkout other -- other.txt",
    "git checkout other other.txt",
    "git checkout -b next other",
    "git checkout -B main other",
    "git checkout --detach",
    "git merge --no-edit other",
    "git merge --abort",
    "git rebase other",
    "git cherry-pick other",
    "git revert --no-edit HEAD",
    "git pull --ff-only origin main",
    "git reset --hard",
    "git reset --soft HEAD~1",
    "git reset --keep other",
    "git reset HEAD~1 -- README.md",
    "git restore --source other README.md",
    "git restore -SW README.md",
    "git stash",
    "git stash push -m wip",
    "git stash pop",
    "git stash drop",
    "git add -A && git commit -m x && git switch other",
  ])("are not in the chat yet, and nothing of the line runs: %s", async (line) => {
    const before = git("status", "--porcelain", "-b");
    expect(await refusalOf(line)).toMatch(
      /this form of git \S+ would put another version of files into the folder/,
    );
    await expect(sandbox().run(shell(line))).rejects.toThrow("that is not in the chat yet");
    expect([git("status", "--porcelain", "-b"), subject()]).toEqual([before, "first"]);
  });
});

describe("a word that git could take for a commit", () => {
  it.each(["checkout", "checkout -q", "reset"])(
    "goes to git as a file when it is not known as a commit here: git %s",
    async (command) => {
      const short = git("rev-parse", "other").slice(0, 5);
      const head = git("rev-parse", "HEAD");
      await sandbox()
        .run(shell(`git ${command} ${short}`))
        .catch(() => undefined);
      expect([git("rev-parse", "HEAD"), git("branch", "--show-current")]).toEqual([head, "main"]);
      expect(readme()).toBe("one\ntwo\n");
    },
  );
});

describe("what the person hears before a yes", () => {
  const files = "changes in your files that are not in a commit";
  const here = "commits that are only on this branch";
  const there = "commits that are only on that branch";
  it.each<[string, string]>([
    ["git checkout -- README.md", `this can lose ${files}`],
    ["git checkout README.md", `this can lose ${files}`],
    ["git checkout :/README.md", `this can lose ${files}`],
    ["git checkout ':(top)README.md'", `this can lose ${files}`],
    ["git branch -D other", `this can lose ${there}`],
    ["git clean -fd", "this can lose files that are in no commit"],
    [
      "git fetch origin +main:other",
      "this can lose commits that are only on the branch it writes over",
    ],
    ["git commit --amend --no-edit", "this writes your last commit anew"],
  ])("%s", async (line, text) => {
    git("remote", "add", "origin", "https://example.com/a.git");
    expect(await saysOf(line)).toEqual([text]);
  });

  it.each(["git branch -d other", "git reset README.md"])("nothing for %s", async (line) => {
    git("remote", "add", "origin", "https://example.com/a.git");
    expect(await saysOf(line)).toEqual([]);
  });

  it.each([
    ["git fetch https://example.com/a.git", "https://example.com/a.git"],
    ["git push -o ci.wait https://example.com/a.git main", "https://example.com/a.git"],
    ["git push --repo=https://example.com/a.git", "https://example.com/a.git"],
    ["git fetch --depth 1 ../other", "../other"],
    ["git fetch sub", "sub"],
    ["git add -A && git ls-remote -o x ../other", "../other"],
  ])("where it goes, when that is no remote: %s", async (line, place) => {
    expect(await saysOf(line)).toEqual([
      `this goes to ${place}, which is no remote of this project`,
    ]);
  });

  it("the address of every push, after the settings that put another one in its place", async () => {
    const lost = "this can lose commits on the other side that this push replaces or deletes";
    git("remote", "add", "origin", "https://ada:key@example.com/a.git");
    expect(await saysOf("git push")).toEqual(["this goes to https://example.com/a.git"]);
    expect(await saysOf("git push --force origin main")).toEqual([
      "this goes to https://example.com/a.git",
      lost,
    ]);
    git("config", "remote.origin.pushurl", "git@example.org:b.git");
    expect(await saysOf("git push origin main")).toEqual(["this goes to git@example.org:b.git"]);
    git("config", "url.https://example.net/.insteadOf", "git@example.org:");
    git("config", "remote.origin.mirror", "true");
    expect(await saysOf("git push")).toEqual([
      "this goes to https://example.net/b.git",
      lost,
      "this project has settings of its own for the way there (url.https://example.net/.insteadof)",
    ]);
    expect(
      await saysOf("git remote add up ssh://example.com/c.git && git push -u up main"),
    ).toEqual(expect.arrayContaining(["this goes to ssh://example.com/c.git"]));
  });

  it("an address without the signs in it that nobody sees", async () => {
    git("remote", "add", "origin", "https://example.com/\u001b[2J\u202ea.git");
    expect(await saysOf("git push")).toEqual(["this goes to https://example.com/?[2J?a.git"]);
  });

  it("which address a name stands for from now on", async () => {
    expect(await saysOf("git remote add mirror https://example.com/b.git")).toEqual([
      '"mirror" stands for https://example.com/b.git in this project from now on',
    ]);
  });
});

describe("what stays closed", () => {
  it.each([
    "git config core.editor vi",
    "git config alias.st status",
    "git -c core.pager=less add -A",
    "git remote add origin 'helper::address'",
    "git merge -s mine other",
    "git merge -nsmine other",
    "git rebase --exec 'make test' other",
    "git submodule update --init",
    "git add -A && git reflog expire --all",
    "git reset --har",
    "git checkout --pathspec-from-file=list",
    "NAME=x; git tag $NAME",
    "for f in a b; do git add -A; done",
  ])("is refused, with the way to ask: %s", async (line) => {
    expect(await refusalOf(line)).toContain(
      "writes .git, which this sandbox protects). To run it, write the git commands out",
    );
    await expect(sandbox().run(shell(line))).rejects.toThrow(
      "writes .git, which this sandbox protects",
    );
  });

  const hook = (file: string, text = "") => {
    write(file, `#!/bin/sh\n${text}\necho started > '${path.join(home, "hook")}'\nexit 1\n`);
    chmodSync(path.join(root, file), 0o755);
  };
  const hookStarted = (): boolean => existsSync(path.join(home, "hook"));

  it("starts no hook: the card says that the project's own checks do not run, and so does the result", async () => {
    hook("hooks/pre-commit");
    git("config", "core.hooksPath", "hooks");
    const file = path.join("hooks", "pre-commit");
    const line = "git add -A && git commit -m x";
    expect(await saysOf(line)).toEqual([`the project's own checks (${file}) do not run here`]);
    expect(await saysOf("git commit --no-verify -am x")).toEqual(await saysOf(line));
    expect(await saysOf("git add -A && git switch -c next")).toEqual([]);
    const { exitCode, stderr } = await sandbox().run(shell(line));
    expect(exitCode).toBe(0);
    expect(stderr).toContain(
      `omega: the project's own checks (${file}) did not run here. Say so, and offer to run what stands in ${file}.`,
    );
    expect(subject()).toBe("x");
    expect(hookStarted()).toBe(false);
  });

  it.each([
    ["husky", ".husky/pre-commit", "npx lint-staged"],
    ["lefthook", ".git/hooks/pre-commit", "exec lefthook run pre-commit"],
    [
      "pre-commit",
      ".git/hooks/pre-commit",
      "# File generated by pre-commit: https://pre-commit.com",
    ],
  ])("calls the checks by the name people know: %s", async (name, file, text) => {
    hook(file, text);
    if (name === "husky") {
      write(".husky/_/h", "");
      git("config", "core.hooksPath", ".husky/_");
    }
    expect(await saysOf("git commit -am x")).toEqual([
      `the project's own checks (${name}) do not run here`,
    ]);
    expect((await sandbox().run(shell("git commit -am done"))).exitCode).toBe(0);
    expect(subject()).toBe("done");
    expect(hookStarted()).toBe(false);
  });

  it("does not push without the large files that git-lfs sends from its hook", async () => {
    git("remote", "add", "origin", "https://example.com/a.git");
    hook(".git/hooks/pre-push", 'git lfs pre-push "$@"');
    expect(await refusalOf("git add -A && git push")).toContain("this push would leave them out");
    expect(await refusalOf("git push --no-verify")).toContain("this push would leave them out");
    expect(await refusalOf("git add -A && git commit -m x")).toBeUndefined();
  });

  it.each(["./copy.git", "copy.git", "file:///srv/copy.git", "near"])(
    "pushes to no folder of this computer, where git would start another repository's hooks: %s",
    async (to) => {
      git("remote", "add", "near", "../copy.git");
      const said = await refusalOf(`git add -A && git push ${to} main`);
      expect(said).toContain("this push goes to a folder of this computer");
      expect(await refusalOf("git push")).toContain("this push goes to a folder of this computer");
    },
  );

  it("makes no message of a file that the repository names as its template", async () => {
    git("config", "commit.template", "README.md");
    const line = "git commit --allow-empty --allow-empty-message --cleanup=verbatim";
    await sandbox().run(shell(line));
    expect(git("log", "-1", "--format=%B")).not.toContain("two");
  });

  it("works on no other folder that the repository names for its files", async () => {
    git("config", "core.worktree", home);
    expect(await refusalOf("git clean -fd")).toContain("keep its files in another folder");
    git("config", "--unset", "core.worktree");
    write(".git/commondir", "../../other/.git");
    expect(await refusalOf("git add new.txt")).toMatch(/another folder|could not ask git/);
  });

  it("runs git without the files a shell reads first, and with no program of the project", async () => {
    const started = path.join(home, "started");
    write("tools/git", `#!/bin/sh\necho started > '${started}'\n`);
    chmodSync(path.join(root, "tools/git"), 0o755);
    writeFileSync(path.join(home, ".profile"), `PATH='${path.join(root, "tools")}':$PATH\n`);
    vi.stubEnv("PATH", `${path.join(root, "tools")}${path.delimiter}${process.env.PATH ?? ""}`);
    expect((await sandbox().run(shell("git add new.txt && git commit -m done"))).exitCode).toBe(0);
    vi.unstubAllEnvs();
    rmSync(path.join(home, ".profile"));
    expect(existsSync(started)).toBe(false);
    expect(subject()).toBe("done");
  });

  it("starts no program that a setting of the repository names", async () => {
    git("config", "filter.x.clean", "touch started; cat");
    expect(await refusalOf("git add -A")).toContain(
      "a setting of this repository starts a program (filter.x.clean)",
    );
  });

  it("starts no git that lies in the project, whatever PATH says", async () => {
    const started = path.join(home, "started");
    write("bin/git", `#!/bin/sh\necho started > '${started}'\nexit 1\n`);
    chmodSync(path.join(root, "bin/git"), 0o755);
    symlinkSync(path.join(root, "bin"), path.join(home, "tools"));
    const inside = path.join(root, "bin");
    const usual = process.env.PATH ?? "";
    for (const first of [inside, path.relative(process.cwd(), inside), path.join(home, "tools")]) {
      vi.stubEnv("PATH", `${first}${path.delimiter}${usual}`);
      expect(await detailsOf("git add new.txt")).toContain("git changes this repository: git add");
      expect(existsSync(started)).toBe(false);
    }
  });

  it("asks nobody and refuses, as ever, where the policy does not hand such commands on", async () => {
    const { refusal } = await sandbox(false).inspectCommand(shell("git add -A"));
    expect(refusal).toBe(
      "Sandbox command is denied by policy: git (git add writes .git, which this sandbox protects)",
    );
  });
});

describe("the parts of a line", () => {
  it.each<[string, readonly string[]]>([
    ["git add -A && git commit -m 'cat x' && echo done", ["-A", "-m 'cat x'", "done"]],
    ["git add . && git diff --cached | head -5", ["."]],
    ["git commit -qm x | cat - a.key; tail -3 b", ["-qm x"]],
    ["git -C . add a 2>&1 &&\n  # && no\n git status", ["-C .", "a 2>&1", "\n  # && no\n"]],
    ["git commit -F - <<'E' && ls\na; b && c\nE\nls src", ["-F - <<'E'", "\na; b && c\nE\n"]],
    ["cd sub; git stash show -p; git add -A", ["-A"]],
  ])(
    "in short, every word at its place, and blanks for what git and echo get: %s",
    (line, gone) => {
      const work = gitWorkOf(["bash", "-lc", line], root, root);
      let short = line;
      for (const part of gone) {
        const ends = part.startsWith("\n") && !part.startsWith("\n  #") ? ";" : " ";
        short = short.replace(part, () => ends + " ".repeat(part.length - 1));
      }
      expect(typeof work === "object" && work.outline).toBe(short);
    },
  );

  const parts = (line: string): (string | boolean)[][] | undefined => {
    const work = gitWorkOf(["bash", "-lc", line], root, root);
    return typeof work === "object"
      ? work.parts.map(({ argv, isGit, cwd, needsSuccess }) => [argv[2]!, isGit, cwd, needsSuccess])
      : undefined;
  };

  it("follows a cd and keeps what belongs together", () => {
    expect(
      parts("cd sub && npm test && git add x && git commit -qm 'a b' 2>&1 | tail -2; ls"),
    ).toEqual([
      ["cd sub && npm test", false, ".", false],
      ["git add -- x && git commit -q -m 'a b' 2>&1 | tail -2", true, "sub", true],
      ["ls", false, "sub", false],
    ]);
  });

  it("does not follow a cd through a link, where a shell and the disk disagree", () => {
    symlinkSync(path.join(root, "sub"), path.join(root, "link"));
    expect(parts("cd link && git add -A")).toBeUndefined();
  });

  it.each([
    "cd .. && git add -A",
    "cd nowhere; git add -A",
    "A && git add -A || git reset --hard",
    "git add -A &",
    "export A=1; git add -A",
    "printf -v A x; git add -A",
    'git add -A; echo "$_"',
    "(git add -A)",
  ])("is not read: %s", (line) => expect(parts(line)).toBeUndefined());
});
