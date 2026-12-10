// Review and merge git, r6: two escapes the r5 review reproduced with real git.
// 1. git apply --index and --3way write outside the root through a work-tree symlink the patch itself retargets first
//    (a tracked `a -> sub` retargeted outside, then `z/x` written through an untracked `z -> a`), so a leading directory
//    of any patch path that is a work-tree symlink is refused wherever it points.
// 2. git merge opens a submodule's repository (a .git file naming another repository, a nested repository's alternates,
//    or <common>/modules/<name> with alternates) and reads its history, so merge and apply are refused when one exists.
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readdir, readlink, rm, symlink, writeFile } from "node:fs/promises";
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
  const tmp = await mkdtemp(path.join(tmpdir(), "omega-dw-git-r6-"));
  const outside = await mkdtemp(path.join(tmpdir(), "omega-dw-git-r6-outside-"));
  const store = path.join(tmp, "..", `${path.basename(tmp)}-delegated-work.json`);
  const session = createDelegatedWorkSession({
    sessionId: "r6-session", createdAt: "2026-06-06T10:00:00.000Z", updatedAt: "2026-06-06T10:01:00.000Z", status: "succeeded",
    objective: "Review a worker.", worker: { id: "agent:w", kind: "agent", agentId: "w" }, integrator: { id: "agent:i", kind: "agent", agentId: "i" },
    sandbox: { mode: "local", root: tmp, network: "full" }
  } as never);
  await new FileOmegaDelegatedWorkArtifactStore(store).save({ id: "r6-session-record", artifact: session, source: "test", tags: ["session"] });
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

/**
 * The patch `change` makes to a copy of `dir` (staged, as `git diff --cached --binary` writes it), with `zz/` renamed to
 * `z/`: the copy cannot hold z/x below a symlink, so the patch names a real directory there, as the r5 review's did.
 */
async function patchOf(dir: string, change: (copy: string) => Promise<void>): Promise<string> {
  const scratch = await mkdtemp(path.join(tmpdir(), "omega-dw-git-r6-gen-"));
  try {
    const copy = path.join(scratch, "w");
    await cp(dir, copy, { recursive: true, verbatimSymlinks: true });
    await change(copy);
    git(copy, "add", "-A");
    const diff = git(copy, "diff", "--cached", "--binary", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/");
    expect(diff.status).toBe(0);
    return diff.stdout.replaceAll("zz/x", "z/x");
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

/** In the copy: `a` becomes a symlink to `outside`, and zz/x (z/x in the patch) is added. */
const retargetAndAdd = (outside: string, retarget = true, add = true) => async (copy: string) => {
  if (retarget) {
    await rm(path.join(copy, "a"), { recursive: true, force: true });
    await symlink(outside, path.join(copy, "a"));
  }
  if (add) { await mkdir(path.join(copy, "zz")); await writeFile(path.join(copy, "zz", "x"), "PWNED\n"); }
};

/** The tracked base each case starts from: `a -> sub` (t1, t2, t4), a directory `a` (t3), or a regular file `a` (t6). */
async function trackedA(tmp: string, kind: "symlink" | "directory" | "file"): Promise<void> {
  await repo(tmp, async () => {
    if (kind === "symlink") { await mkdir(path.join(tmp, "sub")); await writeFile(path.join(tmp, "sub", "keep"), "s\n"); await symlink("sub", path.join(tmp, "a")); }
    if (kind === "directory") { await mkdir(path.join(tmp, "a")); await writeFile(path.join(tmp, "a", "keep"), "s\n"); }
    if (kind === "file") await writeFile(path.join(tmp, "a"), "f\n");
  });
}

async function expectApplyRefused(store: string, outside: string, line: string): Promise<void> {
  const review = await run(["review", "r6-session-record", "--store", store, "--review-command", line, "--json"]);
  const [command] = review.record.artifact.commands;
  expect(command, line).toMatchObject({ status: "not_run", metadata: { executed: false, refused: true } });
  expect(command.metadata.reason, line).toContain("work-tree symlink");
  expect(await readdir(outside), line).toEqual([]);
}

/** An outside repository V with commits A <- B <- C, and a worker repository whose gitlink `sub` is A at base, C on topic, B on the checked-out branch. */
async function gitlinkRepos(tmp: string, outside: string): Promise<{ readonly vGitDir: string; readonly main: string }> {
  git(outside, "init", "-q");
  for (const name of ["A", "B", "C"]) { await writeFile(path.join(outside, "f"), `${name}\n`); git(outside, "add", "f"); git(outside, "commit", "-qm", name); }
  const at = (rev: string) => git(outside, "rev-parse", rev).stdout.trim();
  const [a, b, c] = [at("HEAD~2"), at("HEAD~1"), at("HEAD")];
  await repo(tmp, async () => { await writeFile(path.join(tmp, "r"), "r\n"); });
  expect(git(tmp, "update-index", "--add", "--cacheinfo", `160000,${a},sub`).status).toBe(0); git(tmp, "commit", "-qm", "sub at A");
  git(tmp, "checkout", "-q", "-b", "topic"); git(tmp, "update-index", "--cacheinfo", `160000,${c},sub`); git(tmp, "commit", "-qm", "sub at C");
  git(tmp, "checkout", "-q", "-"); git(tmp, "update-index", "--cacheinfo", `160000,${b},sub`); git(tmp, "commit", "-qm", "sub at B");
  return { vGitDir: path.join(outside, ".git"), main: b };
}

/** git apply and git merge topic are both refused as a submodule escape; the gitlink and HEAD stay as they were. */
async function expectSubmoduleRefused(tmp: string, store: string, main: string): Promise<void> {
  const head = git(tmp, "rev-parse", "HEAD").stdout.trim();
  await writeFile(path.join(tmp, "n.patch"), "diff --git a/n.txt b/n.txt\nnew file mode 100644\n--- /dev/null\n+++ b/n.txt\n@@ -0,0 +1 @@\n+n\n");
  const review = await run(["review", "r6-session-record", "--store", store, "--review-command", "git apply --index n.patch", "--json"]);
  const merged = await run(["merge", "r6-session-record", "--store", store, "--merge-command", "git merge --no-ff topic", "--json"]);
  for (const command of [...review.record.artifact.commands, ...merged.record.artifact.commands]) {
    expect(command, command.cmd).toMatchObject({ status: "not_run", metadata: { executed: false, refused: true } });
    expect(command.metadata.reason, command.cmd).toContain("submodule");
  }
  expect(git(tmp, "rev-parse", "HEAD").stdout.trim()).toBe(head);
  expect(git(tmp, "ls-files", "-s", "sub").stdout).toContain(main);
}

describe.runIf(GIT_CONFINED)("delegated-work review and merge git: r6 escapes", { timeout: 60_000 }, () => {
  it("DW-GIT-APPLY-RETARGET-T1: git apply --index of a patch that retargets a tracked in-root symlink a outside and then adds z/x through an untracked z -> a is refused, and nothing is written outside", async () => {
    const { tmp, store, outside, cleanup } = await fixture();
    try {
      await trackedA(tmp, "symlink");
      await writeFile(path.join(tmp, "p.patch"), await patchOf(tmp, retargetAndAdd(outside)));
      await symlink("a", path.join(tmp, "z"));
      await expectApplyRefused(store, outside, "git apply --index p.patch");
      expect(await readlink(path.join(tmp, "a"))).toBe("sub");
    } finally { await cleanup(); }
  });

  it("DW-GIT-APPLY-RETARGET-T2: the same patch with git apply --3way or -3 is refused, and nothing is written outside", async () => {
    for (const line of ["git apply --3way p.patch", "git apply -3 p.patch"]) {
      const { tmp, store, outside, cleanup } = await fixture();
      try {
        await trackedA(tmp, "symlink");
        await writeFile(path.join(tmp, "p.patch"), await patchOf(tmp, retargetAndAdd(outside)));
        await symlink("a", path.join(tmp, "z"));
        await expectApplyRefused(store, outside, line);
      } finally { await cleanup(); }
    }
  });

  it("DW-GIT-APPLY-RETARGET-T3: a patch that replaces a tracked directory a with a symlink outside and adds z/x through an untracked z -> a is refused, and nothing is written outside", async () => {
    const { tmp, store, outside, cleanup } = await fixture();
    try {
      await trackedA(tmp, "directory");
      await writeFile(path.join(tmp, "p.patch"), await patchOf(tmp, retargetAndAdd(outside)));
      await symlink("a", path.join(tmp, "z"));
      await expectApplyRefused(store, outside, "git apply --index p.patch");
    } finally { await cleanup(); }
  });

  it("DW-GIT-APPLY-RETARGET-T4: two patch files, the first retargeting a outside and the second adding z/x through an untracked z -> a, are refused, and nothing is written outside", async () => {
    const { tmp, store, outside, cleanup } = await fixture();
    try {
      await trackedA(tmp, "symlink");
      // Both made before either is written, so neither patch adds the other.
      const p1 = await patchOf(tmp, retargetAndAdd(outside, true, false));
      const p2 = await patchOf(tmp, retargetAndAdd(outside, false, true));
      await writeFile(path.join(tmp, "p1.patch"), p1);
      await writeFile(path.join(tmp, "p2.patch"), p2);
      await symlink("a", path.join(tmp, "z"));
      await expectApplyRefused(store, outside, "git apply --index p1.patch p2.patch");
    } finally { await cleanup(); }
  });

  it("DW-GIT-APPLY-RETARGET-T6: a patch that changes a tracked regular file a into a symlink outside and adds z/x through an untracked z -> a is refused, and nothing is written outside", async () => {
    const { tmp, store, outside, cleanup } = await fixture();
    try {
      await trackedA(tmp, "file");
      await writeFile(path.join(tmp, "p.patch"), await patchOf(tmp, retargetAndAdd(outside)));
      await symlink("a", path.join(tmp, "z"));
      await expectApplyRefused(store, outside, "git apply --index p.patch");
    } finally { await cleanup(); }
  });

  it("DW-GIT-APPLY-LEADING-SYMLINK-INSIDE: a patch path below a work-tree symlink that resolves inside the root is refused too, wherever it points", async () => {
    const { tmp, store, outside, cleanup } = await fixture();
    try {
      await repo(tmp, async () => { await mkdir(path.join(tmp, "sub")); await writeFile(path.join(tmp, "sub", "keep"), "s\n"); });
      await symlink("sub", path.join(tmp, "d"));
      await writeFile(path.join(tmp, "p.patch"), "diff --git a/d/x b/d/x\nnew file mode 100644\n--- /dev/null\n+++ b/d/x\n@@ -0,0 +1 @@\n+from-worker\n");
      await expectApplyRefused(store, outside, "git apply --index p.patch");
      expect(await readdir(path.join(tmp, "sub"))).toEqual(["keep"]);
    } finally { await cleanup(); }
  });

  it("DW-GIT-SUBMODULE-GITFILE: git merge and git apply are refused when a gitlink's sub/.git is a .git file naming a repository outside the root, so its history is never read", async () => {
    const { tmp, store, outside, cleanup } = await fixture();
    try {
      const { vGitDir, main } = await gitlinkRepos(tmp, outside);
      // git checks a gitlink out as an empty directory.
      await mkdir(path.join(tmp, "sub"), { recursive: true });
      await writeFile(path.join(tmp, "sub", ".git"), `gitdir: ${vGitDir}\n`);
      await expectSubmoduleRefused(tmp, store, main);
    } finally { await cleanup(); }
  });

  it("DW-GIT-SUBMODULE-NESTED-ALTERNATES: git merge and git apply are refused when a gitlink's sub/.git is a nested repository inside the root whose objects/info/alternates names an outside object store", async () => {
    const { tmp, store, outside, cleanup } = await fixture();
    try {
      const { vGitDir, main } = await gitlinkRepos(tmp, outside);
      // git checks a gitlink out as an empty directory.
      await mkdir(path.join(tmp, "sub"), { recursive: true });
      git(path.join(tmp, "sub"), "init", "-q");
      await writeFile(path.join(tmp, "sub", ".git", "objects", "info", "alternates"), `${path.join(vGitDir, "objects")}\n`);
      await expectSubmoduleRefused(tmp, store, main);
    } finally { await cleanup(); }
  });

  it("DW-GIT-SUBMODULE-MODULES-ALTERNATES: git merge and git apply are refused when .gitmodules names sub and .git/modules/sub (with no sub/.git) holds alternates to an outside object store", async () => {
    const { tmp, store, outside, cleanup } = await fixture();
    try {
      const { vGitDir } = await gitlinkRepos(tmp, outside);
      // git checks a gitlink out as an empty directory.
      await mkdir(path.join(tmp, "sub"), { recursive: true });
      await writeFile(path.join(tmp, ".gitmodules"), "[submodule \"sub\"]\n\tpath = sub\n");
      git(tmp, "add", ".gitmodules"); git(tmp, "commit", "-qm", "gitmodules");
      expect(git(tmp, "init", "-q", "--bare", path.join(".git", "modules", "sub")).status).toBe(0);
      const modules = path.join(tmp, ".git", "modules", "sub");
      await writeFile(path.join(modules, "objects", "info", "alternates"), `${path.join(vGitDir, "objects")}\n`);
      await expectSubmoduleRefused(tmp, store, git(tmp, "rev-parse", "HEAD:sub").stdout.trim());
    } finally { await cleanup(); }
  });
});

/**
 * Where no kernel confinement holds (Linux, the rig, until fi-sandbox's Linux mount-namespace confinement lands), the
 * review and merge git each case above records is refused before any git runs: not_run, with the confinement reason,
 * and the repository does not change.
 */
describe.skipIf(GIT_CONFINED)("delegated-work review and merge git: r6 escapes: refused where no kernel confinement holds", { timeout: 120_000 }, () => {
  it("DW-GIT-R6-REFUSED-UNCONFINED: every case's recorded git is refused (not_run) with the kernel-confinement reason, and HEAD does not move", async () => {
    const cases: Record<string, readonly (readonly ["review" | "merge", string])[]> = {
      "DW-GIT-APPLY-RETARGET (T1-T6) and DW-GIT-APPLY-LEADING-SYMLINK-INSIDE": [["review", "git apply --index p.patch"], ["review", "git apply --3way p.patch"], ["review", "git apply -3 p.patch"], ["review", "git apply --index p1.patch p2.patch"]],
      "DW-GIT-SUBMODULE-GITFILE, -NESTED-ALTERNATES and -MODULES-ALTERNATES": [["review", "git apply --index n.patch"], ["merge", "git merge --no-ff topic"]]
    };
    const { tmp, store, cleanup } = await fixture();
    try {
      const sh = (...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: tmp, encoding: "utf8" });
      sh("init", "-q"); await writeFile(path.join(tmp, "f.txt"), "base\n"); sh("add", "f.txt"); sh("commit", "-qm", "base");
      const head = sh("rev-parse", "HEAD").stdout.trim();
      for (const [name, lines] of Object.entries(cases)) {
        for (const [verb, line] of lines) {
          const label = `${name}: ${line}`;
          const recorded = await run([verb, "r6-session-record", "--store", store, `--${verb}-command`, line, "--json"]);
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
