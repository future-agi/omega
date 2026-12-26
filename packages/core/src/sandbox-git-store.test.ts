import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { storeOf } from "./git-store.js";
import { LocalSandbox } from "./sandbox.js";

// A git command in a folder whose `.git` is a file is looked at, asked about and held back as in any other folder.
const top = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-git-store-")));
const home = path.join(top, "home");
mkdirSync(home);
writeFileSync(
  path.join(home, ".gitconfig"),
  '[user]\nname = Ada\nemail = ada@example.com\n[init]\ndefaultBranch = main\n[protocol "file"]\nallow = always\n',
);
afterAll(() => rmSync(top, { recursive: true, force: true }));
const env = { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1" };
let base: string;
beforeEach(() => {
  base = path.join(top, "one");
  mkdirSync(base);
});
afterEach(() => rmSync(base, { recursive: true, force: true }));
const git = (dir: string, ...args: string[]): string =>
  spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", env }).stdout.trim();
const write = (dir: string, file: string, text: string): void => {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), text);
};

const KINDS = [
  "a linked worktree",
  "a submodule",
  "a store of its own",
  "a worktree of a submodule",
];
/** A project with two branches, in one of these ways; `.git` is a folder in "an ordinary one". */
function project(kind: string, name: string): string {
  const first = path.join(base, name, "first");
  mkdirSync(first, { recursive: true });
  const apart = kind === "a store of its own" ? [`--separate-git-dir=${base}/${name}/store`] : [];
  git(first, "init", "-q", ...apart);
  write(first, "a.txt", "one\n");
  write(first, ".env", "A=1\n");
  git(first, "add", "-A");
  git(first, "commit", "-qm", "one");
  git(first, "switch", "-qc", "other");
  write(first, "o.txt", "o\n");
  git(first, "add", "-A");
  git(first, "commit", "-qm", "of the other branch");
  git(first, "switch", "-q", "main");
  let root = first;
  if (kind.includes("submodule")) {
    const whole = path.join(base, name, "whole");
    git(base, "init", "-q", whole);
    git(whole, "submodule", "add", "-q", first, "lib");
    root = path.join(whole, "lib");
    git(root, "branch", "other", "origin/other");
  }
  if (kind.includes("worktree")) {
    const tree = path.join(base, name, "tree");
    git(root, "worktree", "add", "-q", "-b", "mine", tree, "main");
    root = tree;
  }
  write(root, "a.txt", "mine\n");
  write(root, ".env", "A=mine\n");
  write(root, "new.txt", "new\n");
  write(root, "secrets/k", "k\n");
  return root;
}
const sandbox = (root: string, handsOn = true): LocalSandbox =>
  new LocalSandbox({
    mode: "local",
    root,
    confineShell: "off",
    env: { HOME: home, GIT_CONFIG_NOSYSTEM: "1" },
    antiLeak: {
      forbiddenPaths: [".git", ".env", "secrets"],
      ...(handsOn ? { [Symbol.for("omega.sandbox.git-work")]: true } : {}),
      ...(handsOn ? { [Symbol.for("omega.sandbox.git-reads")]: () => () => undefined } : {}),
    },
  });
const shell = (line: string) => ({ command: "bash", args: ["-lc", line] });
const refusalOf = async (root: string, line: string): Promise<string | undefined> =>
  (await sandbox(root).inspectCommand(shell(line))).refusal;
const isWhere = (text: string): boolean =>
  text.startsWith("git: git keeps the repository of this folder in ");
/** What a person is told about `line`, what comes of it, and how the project looks then. */
async function answerTo(root: string, line: string): Promise<unknown> {
  const { refusal, unresolved } = await sandbox(root).inspectCommand(shell(line));
  // Only for a store that nothing but the file `.git` names: where it lies.
  const details = unresolved.map(({ detail }) => detail).filter((text) => !isWhere(text));
  let ran: unknown;
  if (refusal === undefined) {
    const { exitCode, stderr } = await sandbox(root).run(shell(line));
    ran = [exitCode, stderr.replace(/\b[0-9a-f]{7,40}\b/g, "ID")];
  }
  const read = (file: string): string | undefined =>
    existsSync(path.join(root, file)) ? readFileSync(path.join(root, file), "utf8") : undefined;
  return {
    refusal,
    details,
    ran,
    files: ["a.txt", ".env", "new.txt", "secrets/k", "o.txt"].map(read),
    staged: git(root, "diff", "--cached", "--name-only"),
    last: git(root, "log", "-1", "--format=%s"),
    branch: git(root, "branch", "--show-current").replace("mine", "main"),
    stashes: git(root, "stash", "list", "--format=%gs").replace("mine", "main"),
  };
}

describe("a folder whose .git is a file", () => {
  it.each(KINDS)(
    "%s: every git command is answered as in an ordinary one",
    async (kind) => {
      for (const line of [
        "git status --short",
        "git add -A",
        "git add a.txt && git commit -m x",
        "git commit -am x",
        "git restore .",
        "git checkout -- a.txt",
        "git clean -fdx",
        "git clean -fX",
        "git reset --hard",
        "git restore .env",
        "git stash",
        "git stash -u",
        "git switch other",
        "git checkout -b third",
        "git merge other",
        "git restore a.txt && git merge other",
        "git pull",
        "git rebase other",
        "(git add -A)",
        "for f in a.txt; do git add $f; done",
        "GIT_DIR=../store git add a.txt",
      ]) {
        const ordinary = await answerTo(project("an ordinary one", "o"), line);
        expect(await answerTo(project(kind, "k"), line), line).toEqual(ordinary);
        rmSync(path.join(base, "o"), { recursive: true });
        rmSync(path.join(base, "k"), { recursive: true });
      }
    },
    240_000,
  );

  it("a .git that names no repository of this folder: git may read, and changes nothing", async () => {
    const root = project("a linked worktree", "k");
    const copy = path.join(base, "copy");
    cpSync(root, copy, { recursive: true });
    const other = path.join(base, "other");
    write(other, "a.txt", "x\n");
    write(other, ".git", `gitdir: ${path.join(base, "k", "first", ".git")}\n`);
    const nowhere = path.join(base, "nowhere");
    write(nowhere, "a.txt", "x\n");
    write(nowhere, ".git", "gitdir: ../not there\n");
    for (const folder of [copy, other, nowhere]) {
      expect(storeOf(folder), folder).toMatchObject({ isApart: true, isOurs: false });
      for (const line of ["git add -A", "git commit -am x", "git clean -fd", "git restore ."])
        expect(await refusalOf(folder, line), line).toContain(
          "leads to no repository that belongs to this folder",
        );
      for (const line of ["git status", "git log -1", "git diff"])
        expect(await refusalOf(folder, line), line).toBeUndefined();
    }
  });

  it("believes no hand-made way to the files or the repository of another folder", async () => {
    const victim = project("an ordinary one", "v");
    const head = git(victim, "rev-parse", "HEAD");
    const make = (name: string, commondir: string): [string, string] => {
      const root = path.join(base, name);
      const own = path.join(root, "st", "worktrees", "w");
      write(root, ".git", "gitdir: st/worktrees/w\n");
      write(own, "HEAD", "ref: refs/heads/main\n");
      write(own, "commondir", `${commondir}\n`);
      write(own, "gitdir", `${path.join(root, ".git")}\n`);
      return [root, path.join(root, "st")];
    };
    // The repository of another folder: the way back is there, but the worktree does not lie in that repository.
    const [foreign] = make("foreign", path.join(victim, ".git"));
    expect(storeOf(foreign)).toMatchObject({ isApart: true, isOurs: false });
    // The files of another folder: a shared setting that git follows once worktrees may have settings of their own.
    const [mixed, st] = make("mixed", "../..");
    cpSync(path.join(victim, ".git"), st, { recursive: true });
    for (const [key, value] of [
      ["core.repositoryformatversion", "1"],
      ["extensions.worktreeConfig", "true"],
      ["core.worktree", victim],
    ])
      git(base, "config", "--file", path.join(st, "config"), key!, value!);
    expect(storeOf(mixed)).toMatchObject({ isApart: true, isOurs: true });
    for (const root of [foreign, mixed])
      for (const line of ["git clean -fd", "git reset --hard", "git commit -am x", "git tag v1"])
        expect(await refusalOf(root, line), line).toContain("Sandbox command is refused: ");
    expect([git(victim, "rev-parse", "HEAD"), git(victim, "tag")]).toEqual([head, ""]);
    expect(existsSync(path.join(victim, "new.txt"))).toBe(true);
  });

  it("leaves a folder of worktrees around a bare repository as it was", async () => {
    const first = project("an ordinary one", "o");
    const root = path.join(base, "all");
    mkdirSync(root);
    git(base, "clone", "-q", "--bare", first, path.join(root, ".bare"));
    write(root, ".git", "gitdir: ./.bare\n");
    git(root, "worktree", "add", "-q", "main");
    write(root, "main/a.txt", "mine\n");
    expect(storeOf(root)).toMatchObject({ isApart: true, isBare: true });
    for (const line of [
      "git worktree add -b feat feat",
      "git branch third && git tag v1",
      "git fetch",
      "git -C main add a.txt",
      "cd main && git commit -qm x && git switch -c more",
      "cd main && git restore a.txt && git clean -fd && git reset --hard",
    ]) {
      const asked = await sandbox(root).inspectCommand(shell(line));
      expect(asked, line).toEqual(await sandbox(root, false).inspectCommand(shell(line)));
      expect(asked.refusal, line).toBeUndefined();
    }
    expect(
      (await sandbox(root).run(shell("cd main && git add -A && git commit -qm x"))).exitCode,
    ).toBe(0);
    expect(git(path.join(root, "main"), "log", "-1", "--format=%s")).toBe("x");
  });

  it("does not take a .git folder for its own when that shares the repository of another one", async () => {
    const victim = project("an ordinary one", "v");
    const head = git(victim, "rev-parse", "HEAD");
    const root = project("an ordinary one", "k");
    write(root, ".git/commondir", `${path.join(victim, ".git")}\n`);
    expect(storeOf(root)).toMatchObject({
      own: path.join(root, ".git"),
      common: path.join(victim, ".git"),
      isApart: false,
      isOurs: false,
    });
    for (const line of ["git commit -am x", "git tag v1", "git clean -fd"])
      expect(await refusalOf(root, line), line).toContain("Sandbox command is refused: ");
    expect([git(victim, "rev-parse", "HEAD"), git(victim, "tag")]).toEqual([head, ""]);
    for (const away of [path.join(root, ".git", "commondir"), path.join(victim, ".git")])
      expect(
        storeOf(root, (target) => target !== away),
        away,
      ).toBeUndefined();
  });

  it("counts a repository as bare only when that is the last word of its settings", () => {
    const root = path.join(base, "said");
    write(root, ".git", "gitdir: ./store\n");
    const isBare = (settings: string, more = ""): boolean | undefined => {
      write(root, "store/config", settings);
      write(root, "store/config.worktree", more);
      return storeOf(root)?.isBare;
    };
    for (const settings of [
      "[core]\n\tbare = true\n",
      '[Core]\r\n\tbare\r\n[remote "origin"]\r\n\turl = https://example.com/a.git\r\n',
      "[core]\nbare=false\n[a]\nb=1\n[core]\nbare=yes",
    ])
      expect(isBare(settings), settings).toBe(true);
    for (const settings of [
      "[core]\n\tbare = true\n\tbare = false\n",
      '[other]\nbare = true\n[core "x"]\nbare = true\n',
      "[core]\nbare = true\n[include]\npath = more\n",
      "[core]\nbare = true\n[a] [include] path = more\n",
      "[core]\nbare = true\nworktree = /elsewhere\n",
      '[core]\nbare = true\n[a "]"][core] worktree = /elsewhere\n',
      "[core]\nworktree = /elsewhere\nbare = false\nx = a\\\nbare = true\n",
      "# bare = true\n[core]\n; bare = true\n",
    ])
      expect(isBare(settings), settings).toBe(false);
    // What stands there for its own folder alone counts as well: `git sparse-checkout` moves `bare` into it.
    const settings = "[core]\nbare = true\n[extensions]\nworktreeConfig = true\n";
    expect(isBare(settings, "[core]\nbare = true\nsparseCheckout = true\n")).toBe(true);
    expect(isBare(settings, "[core]\nbare = false\nworktree = /elsewhere\n")).toBe(false);
    expect(isBare(settings, "[core]\nworktree = /elsewhere\n")).toBe(false);
    expect(isBare(settings, `${"# more\n".repeat(200_000)}[core]\nbare = false\n`)).toBe(false);
  });

  it("says where the repository lies when only .git says that it belongs here", async () => {
    const root = project("a store of its own", "k");
    const { unresolved } = await sandbox(root).inspectCommand(shell("git add a.txt"));
    expect(unresolved.filter(({ detail }) => isWhere(detail)).length).toBe(1);
    const tree = project("a linked worktree", "l");
    const other = await sandbox(tree).inspectCommand(shell("git add a.txt"));
    expect(other.unresolved.some(({ detail }) => isWhere(detail))).toBe(false);
  });

  it("asks nothing where commands cannot write to the repository, and git may read there", async () => {
    const root = project("a linked worktree", "k");
    const closed = (line: string, extraWritablePaths: string[] = []) => {
      const box = sandbox(root);
      const report = box.describeConfinement();
      const shut = { ...report, shell: { ...report.shell, writeConfinement: "enforced" } };
      box.describeConfinement = () => shut as typeof report;
      Object.assign((box as unknown as { policy: object }).policy, { extraWritablePaths });
      return box.inspectCommand(shell(line));
    };
    for (const line of ["git add a.txt", "git commit -am x", "git restore a.txt && git clean -f"])
      expect((await closed(line)).refusal, line).toContain("git can only read here");
    for (const line of ["git clean -f", "git status", "git log -1"])
      expect((await closed(line)).refusal, line).toBeUndefined();
    expect((await closed("git add a.txt", [path.join(base, "k", "first")])).refusal).toBe(
      undefined,
    );
  });

  it("asks about a repository of its own that lies in the open folder: commands can write there", async () => {
    const root = path.join(base, "inside");
    mkdirSync(root);
    git(root, "init", "-q", `--separate-git-dir=${root}/kept.git`);
    write(root, "a.txt", "one\n");
    expect(storeOf(root)).toMatchObject({ isApart: true, isOurs: true, isOnlyNamed: true });
    const box = sandbox(root);
    const report = box.describeConfinement();
    const shut = { ...report, shell: { ...report.shell, writeConfinement: "enforced" } };
    box.describeConfinement = () => shut as typeof report;
    expect((await box.inspectCommand(shell("git add a.txt"))).refusal).toBeUndefined();
  });

  it.runIf(process.platform === "win32")(
    "is the same folder on Windows however it is written",
    async () => {
      const root = project("a linked worktree", "k");
      const small = root.replace(/^[A-Z]:/, (drive) => drive.toLowerCase());
      for (const written of [root, small, root.toUpperCase(), root.replaceAll("\\", "/")])
        expect(storeOf(written), written).toMatchObject({ isApart: true, isOurs: true });
      expect(await refusalOf(small, "git add a.txt")).toBeUndefined();
    },
  );

  it("reads nothing of a repository that lies on another computer", () => {
    const root = project("a worktree of a submodule", "k");
    const { own, common } = storeOf(root)!;
    expect(storeOf(root)).toMatchObject({ isApart: true, isOurs: true });
    for (const away of [path.join(root, ".git"), own, path.join(own, "commondir"), common]) {
      const asked: string[] = [];
      const isHere = (target: string): boolean => asked.push(target) > 0 && target !== away;
      expect(storeOf(root, isHere), away).toBeUndefined();
      expect(asked.at(-1), away).toBe(away);
    }
  });

  it("where nobody is asked about git commands they run as before", async () => {
    const root = project("a linked worktree", "k");
    const box = sandbox(root, false);
    expect((await box.inspectCommand(shell("git add a.txt && git commit -qm x"))).refusal).toBe(
      undefined,
    );
    expect((await box.run(shell("git add a.txt && git commit -qm x"))).exitCode).toBe(0);
    expect(git(root, "log", "-1", "--format=%s")).toBe("x");
  });
});
