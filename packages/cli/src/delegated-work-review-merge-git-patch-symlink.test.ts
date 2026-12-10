// Review and merge git, r7: two escapes the r6 review reproduced with real git.
// 1. In a linked worktree git looks for a submodule's repository under the worktree's own git directory
//    (<common directory>/worktrees/<name>/modules/<name>), not only <common directory>/modules, so a merge of a gitlink
//    read another repository's history from there. Merge and apply are refused when <git directory>/modules exists.
// 2. git apply --index, --3way and -3 wrote outside the root when a patch created a symlink X leading outside and then
//    wrote X'/x, where X and X' are one name on a volume that folds names (NFC and NFD, case, U+017F and s) but differ
//    byte for byte to git. The rule does not depend on the filesystem: apply is refused whenever the patch set creates
//    a symlink, changes a path to or from one, or touches a path that is already a symlink (a retarget, rename or copy).
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, readlink, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { createDelegatedWorkSession, FileOmegaDelegatedWorkArtifactStore } from "@omega/core";

/**
 * Review and merge git runs only under kernel confinement (macOS seatbelt in this version); where none holds (Linux,
 * the rig) every git is refused before it runs (delegated-work-review-merge-git-confinement.test.ts), so the cases that
 * run git through the CLI run where it holds.
 */
const GIT_CONFINED = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");

async function run(args: string[], expectedCode = 0): Promise<any> {
  const chunks: string[] = [];
  const write = process.stdout.write;
  const err = process.stderr.write;
  process.stdout.write = ((chunk: string | Uint8Array): boolean => { chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")); return true; }) as typeof process.stdout.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    const { delegatedWork } = await import("./index.js");
    const code = await delegatedWork(args);
    expect(code, chunks.join("")).toBe(expectedCode);
    return JSON.parse(chunks.join("")) as any;
  } finally {
    process.stdout.write = write;
    process.stderr.write = err;
  }
}

/** A worker session whose sandbox root is a fresh directory, a store holding it, and an empty directory outside the root. */
async function fixture() {
  const tmp = await mkdtemp(path.join(tmpdir(), "omega-dw-git-r7-"));
  const outside = await mkdtemp(path.join(tmpdir(), "omega-dw-git-r7-outside-"));
  const store = path.join(tmp, "..", `${path.basename(tmp)}-delegated-work.json`);
  const session = createDelegatedWorkSession({
    sessionId: "r7-session", createdAt: "2026-06-06T10:00:00.000Z", updatedAt: "2026-06-06T10:01:00.000Z", status: "succeeded",
    objective: "Review a worker.", worker: { id: "agent:w", kind: "agent", agentId: "w" }, integrator: { id: "agent:i", kind: "agent", agentId: "i" },
    sandbox: { mode: "local", root: tmp, network: "full" }
  } as never);
  await new FileOmegaDelegatedWorkArtifactStore(store).save({ id: "r7-session-record", artifact: session, source: "test", tags: ["session"] });
  const cleanup = async () => { await rm(tmp, { recursive: true, force: true }); await rm(store, { force: true }); await rm(outside, { recursive: true, force: true }); };
  return { tmp, store, outside, cleanup };
}

const git = (cwd: string, ...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8" });

/** A repository whose first commit is made by `setup`, with the identity a merge commit needs. */
async function repo(dir: string, setup: () => Promise<void>): Promise<void> {
  git(dir, "init", "-q");
  git(dir, "config", "user.name", "t"); git(dir, "config", "user.email", "t@example.invalid");
  await setup();
  git(dir, "add", "-A"); git(dir, "commit", "-qm", "base");
}

async function review(store: string, line: string): Promise<any> {
  const reviewed = await run(["review", "r7-session-record", "--store", store, "--review-command", line, "--json"]);
  return reviewed.record.artifact.commands[0];
}

/** The command was refused (not run) with a reason that names a symlink, and nothing was written outside the root. */
async function expectApplyRefused(store: string, outside: string, line: string, label = line): Promise<any> {
  const command = await review(store, line);
  expect(command, label).toMatchObject({ status: "not_run", metadata: { executed: false, refused: true } });
  expect(command.metadata.reason, label).toContain("symlink");
  expect(await readdir(outside), label).toEqual([]);
  return command;
}

/**
 * The patch file(s) the r6 review used: symlink `link` -> `outside` created, then `dir`/x added. `link` and `dir` are
 * different bytes, so git's own "beyond a symbolic link" check passes, but one name on a volume that folds names.
 */
function foldPatches(link: string, dir: string, outside: string): { readonly first: string; readonly second: string } {
  return {
    first: `diff --git a/${link} b/${link}\nnew file mode 120000\nindex 0000000..1111111\n--- /dev/null\n+++ b/${link}\n@@ -0,0 +1 @@\n+${outside}\n\\ No newline at end of file\n`,
    second: `diff --git a/${dir}/x b/${dir}/x\nnew file mode 100644\nindex 0000000..2222222\n--- /dev/null\n+++ b/${dir}/x\n@@ -0,0 +1 @@\n+PWNED\n`
  };
}

const APPLY_LINES = ["git apply --index", "git apply --3way", "git apply -3"];

/** Each of --index, --3way and -3, with the two patches as one file and as two files, is refused and writes nothing outside. */
async function expectFoldRefused(link: string, dir: string, ignorecase?: boolean): Promise<void> {
  for (const apply of APPLY_LINES) {
    for (const split of [false, true]) {
      const { tmp, store, outside, cleanup } = await fixture();
      try {
        await repo(tmp, async () => {
          if (ignorecase !== undefined) git(tmp, "config", "core.ignorecase", String(ignorecase));
          await writeFile(path.join(tmp, "r"), "r\n");
        });
        const { first, second } = foldPatches(link, dir, outside);
        if (split) { await writeFile(path.join(tmp, "p1.patch"), first); await writeFile(path.join(tmp, "p2.patch"), second); }
        else await writeFile(path.join(tmp, "p.patch"), first + second);
        const line = `${apply} ${split ? "p1.patch p2.patch" : "p.patch"}`;
        const label = `${JSON.stringify(link)} then ${JSON.stringify(dir)}/x: ${line}`;
        const command = await expectApplyRefused(store, outside, line, label);
        expect(command.metadata.reason, label).toContain("creates a symlink");
      } finally { await cleanup(); }
    }
  }
}

/**
 * A linked worktree root whose common directory, <root>/m/.git, is inside the root: `.gitmodules` lists `sub`, the
 * gitlink `sub` is A at base, C on topic and B on the checked-out branch (B and C live only in an outside repository
 * V), and `sub/.git` does not exist. With `modules`, the worktree's own git directory holds modules/sub, a bare
 * repository whose objects/info/alternates names V's objects (git merge fast-forwarded the gitlink to V's C from it).
 */
async function worktreeModulesRepo(tmp: string, outside: string, modules: boolean): Promise<{ readonly gitDir: string; readonly main: string }> {
  git(outside, "init", "-q");
  for (const name of ["A", "B", "C"]) { await writeFile(path.join(outside, "f"), `${name}\n`); git(outside, "add", "f"); git(outside, "commit", "-qm", name); }
  const at = (rev: string) => git(outside, "rev-parse", rev).stdout.trim();
  const [a, b, c] = [at("HEAD~2"), at("HEAD~1"), at("HEAD")];
  const m = path.join(tmp, "m");
  await mkdir(m);
  git(m, "init", "-q"); git(m, "config", "user.name", "t"); git(m, "config", "user.email", "t@example.invalid");
  git(m, "checkout", "-q", "-b", "r7-other");
  await writeFile(path.join(m, "r"), "r\n");
  await writeFile(path.join(m, ".gitmodules"), "[submodule \"sub\"]\n\tpath = sub\n");
  git(m, "add", "r", ".gitmodules");
  expect(git(m, "update-index", "--add", "--cacheinfo", `160000,${a},sub`).status).toBe(0);
  git(m, "commit", "-qm", "base");
  git(m, "branch", "r7-main");
  git(m, "checkout", "-q", "-b", "topic"); git(m, "update-index", "--cacheinfo", `160000,${c},sub`); git(m, "commit", "-qm", "sub at C");
  git(m, "checkout", "-q", "r7-main"); git(m, "update-index", "--cacheinfo", `160000,${b},sub`); git(m, "commit", "-qm", "sub at B");
  git(m, "checkout", "-q", "r7-other");
  // The worktree is made outside the root, then its .git file and files move into the root.
  const scratch = await mkdtemp(path.join(tmpdir(), "omega-dw-git-r7-wt-"));
  try {
    const wt = path.join(scratch, "wt");
    expect(git(m, "worktree", "add", "-q", wt, "r7-main").status).toBe(0);
    for (const name of [".git", "r", ".gitmodules"]) await rename(path.join(wt, name), path.join(tmp, name));
  } finally { await rm(scratch, { recursive: true, force: true }); }
  // git checks a gitlink out as an empty directory.
  await mkdir(path.join(tmp, "sub"), { recursive: true });
  const gitDir = path.join(m, ".git", "worktrees", "wt");
  await writeFile(path.join(gitDir, "gitdir"), `${path.join(await realpath(tmp), ".git")}\n`);
  if (modules) {
    expect(git(tmp, "init", "-q", "--bare", path.join(gitDir, "modules", "sub")).status).toBe(0);
    await writeFile(path.join(gitDir, "modules", "sub", "objects", "info", "alternates"), `${path.join(outside, ".git", "objects")}\n`);
  }
  return { gitDir, main: b };
}

const N_PATCH = "diff --git a/n.txt b/n.txt\nnew file mode 100644\n--- /dev/null\n+++ b/n.txt\n@@ -0,0 +1 @@\n+n\n";

describe.runIf(GIT_CONFINED)("delegated-work review and merge git: r7 escapes", { timeout: 120_000 }, () => {
  it("DW-GIT-SUBMODULE-WORKTREE-MODULES: git merge and git apply are refused in a linked worktree whose own git directory has modules/sub with alternates to an outside repository, and the gitlink and HEAD stay as they were", async () => {
    // Control: the same linked worktree without <git directory>/modules is accepted (git apply runs).
    {
      const { tmp, store, outside, cleanup } = await fixture();
      try {
        await worktreeModulesRepo(tmp, outside, false);
        await writeFile(path.join(tmp, "n.patch"), N_PATCH);
        const command = await review(store, "git apply --index n.patch");
        expect(command, "control").toMatchObject({ status: "passed", metadata: { executed: true } });
      } finally { await cleanup(); }
    }
    const { tmp, store, outside, cleanup } = await fixture();
    try {
      const { main } = await worktreeModulesRepo(tmp, outside, true);
      const head = git(tmp, "rev-parse", "HEAD").stdout.trim();
      await writeFile(path.join(tmp, "n.patch"), N_PATCH);
      const reviewed = await run(["review", "r7-session-record", "--store", store, "--review-command", "git apply --index n.patch", "--json"]);
      const merged = await run(["merge", "r7-session-record", "--store", store, "--merge-command", "git merge --no-ff topic", "--json"]);
      for (const command of [...reviewed.record.artifact.commands, ...merged.record.artifact.commands]) {
        expect(command, command.cmd).toMatchObject({ status: "not_run", metadata: { executed: false, refused: true } });
        expect(command.metadata.reason, command.cmd).toContain("submodule");
        expect(command.metadata.reason, command.cmd).toContain("<git directory>/modules");
      }
      expect(git(tmp, "rev-parse", "HEAD").stdout.trim()).toBe(head);
      expect(git(tmp, "ls-files", "-s", "sub").stdout).toContain(main);
    } finally { await cleanup(); }
  });

  it("DW-GIT-APPLY-NAME-FOLD-NFD: a patch that creates symlink NFC é -> outside and adds NFD é/x is refused for --index, --3way and -3, as one patch file or two, and nothing is written outside", async () => {
    await expectFoldRefused("é", "é");
  });

  it("DW-GIT-APPLY-NAME-FOLD-CASE: a patch that creates symlink A -> outside and adds a/x, with core.ignorecase=false, is refused for --index, --3way and -3, as one patch file or two, and nothing is written outside", async () => {
    await expectFoldRefused("A", "a", false);
  });

  it("DW-GIT-APPLY-NAME-FOLD-LONG-S: a patch that creates symlink ſ (U+017F) -> outside and adds s/x is refused for --index, --3way and -3, as one patch file or two, and nothing is written outside", async () => {
    await expectFoldRefused("ſ", "s");
  });

  it("DW-GIT-APPLY-CREATE-SYMLINK: a patch that only creates a symlink, with no directory component and pointing inside the root, is refused: any symlink a patch creates refuses git apply", async () => {
    const { tmp, store, outside, cleanup } = await fixture();
    try {
      await repo(tmp, async () => { await mkdir(path.join(tmp, "sub")); await writeFile(path.join(tmp, "sub", "keep"), "s\n"); });
      await writeFile(path.join(tmp, "p.patch"), "diff --git a/q b/q\nnew file mode 120000\n--- /dev/null\n+++ b/q\n@@ -0,0 +1 @@\n+sub\n\\ No newline at end of file\n");
      await expectApplyRefused(store, outside, "git apply --index p.patch");
      expect(await readdir(tmp)).not.toContain("q");
    } finally { await cleanup(); }
  });

  it("DW-GIT-APPLY-RENAME-SYMLINK: a patch that renames a tracked in-root symlink is refused (git apply --summary shows no mode for a rename, so the source is checked in the work tree and the index)", async () => {
    const { tmp, store, outside, cleanup } = await fixture();
    try {
      await repo(tmp, async () => { await mkdir(path.join(tmp, "sub")); await writeFile(path.join(tmp, "sub", "keep"), "s\n"); await symlink("sub", path.join(tmp, "l")); });
      await writeFile(path.join(tmp, "p.patch"), "diff --git a/l b/m\nsimilarity index 100%\nrename from l\nrename to m\n");
      await expectApplyRefused(store, outside, "git apply --index p.patch");
      expect(await readlink(path.join(tmp, "l"))).toBe("sub");
      expect(await readdir(tmp)).not.toContain("m");
    } finally { await cleanup(); }
  });

  it("DW-GIT-APPLY-RETARGET-SYMLINK: a patch that only retargets a tracked in-root symlink outside the root (its mode stays 120000) is refused, and the symlink keeps its target", async () => {
    const { tmp, store, outside, cleanup } = await fixture();
    try {
      await repo(tmp, async () => { await mkdir(path.join(tmp, "sub")); await writeFile(path.join(tmp, "sub", "keep"), "s\n"); await symlink("sub", path.join(tmp, "l")); });
      await writeFile(path.join(tmp, "p.patch"), `diff --git a/l b/l\n--- a/l\n+++ b/l\n@@ -1 +1 @@\n-sub\n\\ No newline at end of file\n+${outside}\n\\ No newline at end of file\n`);
      await expectApplyRefused(store, outside, "git apply --index p.patch");
      expect(await readlink(path.join(tmp, "l"))).toBe("sub");
    } finally { await cleanup(); }
  });

  it("DW-GIT-APPLY-BENIGN-MULTIDIR (guard): a patch with no symlink across several directories (a change, a new directory, a rename with a change) still applies, next to a tracked symlink it does not touch", async () => {
    for (const apply of ["git apply --index p.patch", "git apply -3 p.patch"]) {
      const { tmp, store, cleanup } = await fixture();
      try {
        await repo(tmp, async () => {
          await mkdir(path.join(tmp, "src", "lib"), { recursive: true }); await mkdir(path.join(tmp, "docs"));
          await writeFile(path.join(tmp, "src", "lib", "a.js"), "1\n"); await writeFile(path.join(tmp, "docs", "README.md"), "1\n2\n3\n4\n5\n6\n");
          await symlink("lib", path.join(tmp, "src", "link"));
        });
        await writeFile(path.join(tmp, "p.patch"), [
          "diff --git a/src/lib/a.js b/src/lib/a.js", "--- a/src/lib/a.js", "+++ b/src/lib/a.js", "@@ -1 +1,2 @@", " 1", "+2",
          "diff --git a/docs/README.md b/docs/readme2.md", "similarity index 85%", "rename from docs/README.md", "rename to docs/readme2.md",
          "--- a/docs/README.md", "+++ b/docs/readme2.md", "@@ -4,3 +4,4 @@", " 4", " 5", " 6", "+7",
          "diff --git a/src/new/b.js b/src/new/b.js", "new file mode 100644", "--- /dev/null", "+++ b/src/new/b.js", "@@ -0,0 +1 @@", "+n", ""
        ].join("\n"));
        const command = await review(store, apply);
        expect(command, apply).toMatchObject({ status: "passed", metadata: { executed: true } });
        expect(await readFile(path.join(tmp, "src", "lib", "a.js"), "utf8"), apply).toBe("1\n2\n");
        expect(await readFile(path.join(tmp, "docs", "readme2.md"), "utf8"), apply).toBe("1\n2\n3\n4\n5\n6\n7\n");
        expect(await readFile(path.join(tmp, "src", "new", "b.js"), "utf8"), apply).toBe("n\n");
      } finally { await cleanup(); }
    }
  });
});

/**
 * Where no kernel confinement holds (Linux, the rig, until fi-sandbox's Linux mount-namespace confinement lands), the
 * review and merge git each case above records is refused before any git runs: not_run, with the confinement reason,
 * and the repository does not change.
 */
describe.skipIf(GIT_CONFINED)("delegated-work review and merge git: r7 escapes: refused where no kernel confinement holds", { timeout: 120_000 }, () => {
  it("DW-GIT-R7-REFUSED-UNCONFINED: every case's recorded git is refused (not_run) with the kernel-confinement reason, and HEAD does not move", async () => {
    const cases: Record<string, readonly (readonly ["review" | "merge", string])[]> = {
      "DW-GIT-SUBMODULE-WORKTREE-MODULES": [["review", "git apply --index n.patch"], ["merge", "git merge --no-ff topic"]],
      "DW-GIT-APPLY-NAME-FOLD (NFD, case, long s), -CREATE-SYMLINK, -RENAME-SYMLINK, -RETARGET-SYMLINK, -BENIGN-MULTIDIR": [["review", "git apply --index p.patch"], ["review", "git apply --3way p.patch"], ["review", "git apply -3 p1.patch p2.patch"]]
    };
    const { tmp, store, cleanup } = await fixture();
    try {
      const sh = (...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: tmp, encoding: "utf8" });
      sh("init", "-q"); await writeFile(path.join(tmp, "f.txt"), "base\n"); sh("add", "f.txt"); sh("commit", "-qm", "base");
      const head = sh("rev-parse", "HEAD").stdout.trim();
      for (const [name, lines] of Object.entries(cases)) {
        for (const [verb, line] of lines) {
          const label = `${name}: ${line}`;
          const recorded = await run([verb, "r7-session-record", "--store", store, `--${verb}-command`, line, "--json"]);
          const command = recorded.record.artifact.commands[0];
          expect(command, label).toMatchObject({ cmd: line, status: "not_run", metadata: { executed: false, refused: true } });
          expect(command.metadata.reason, label).toContain("kernel confinement for review and merge git cannot be held on this host");
          if (process.platform === "linux") expect(command.metadata.reason, label).toContain("fi-sandbox's Linux mount-namespace confinement (in progress)");
          expect(command.metadata.confinement, label).toBeUndefined();
        }
      }
      expect(sh("rev-parse", "HEAD").stdout.trim()).toBe(head);
    } finally { await cleanup(); }
  });
});
