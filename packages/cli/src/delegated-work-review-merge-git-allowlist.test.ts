// Review and merge git runs on an allowlist: each allowlisted git runs with an explicit --git-dir/--work-tree, a fixed
// safe config and a whole safe environment, only after a check that the repository does not redirect outside the
// worker's directory, and with only the options listed for its subcommand. Each case is an escape the r2, r3, r4 or r5 review reproduced.
import { spawnSync } from "node:child_process";
import { link, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { createDelegatedWorkSession, FileOmegaDelegatedWorkArtifactStore } from "@omega/core";

/**
 * Review and merge git runs only under kernel confinement (macOS seatbelt in this version); where none holds (Linux,
 * the rig) every git is refused before it runs (delegated-work-review-merge-git-confinement.test.ts), so the cases that
 * run git through the CLI run where it holds.
 */
const GIT_CONFINED = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
/** For a case that replaces the sandbox to read the argv: a confinement whose launcher leaves the command as it is. */
const PASSTHROUGH = { held: "seatbelt", writableRoots: [], protectedPaths: [], wrap: (command: string, args: readonly string[]) => ({ command, args }) };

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

type Runner = {
  allowedCommandArgv: (line: string, root: string) => unknown;
  runRecordedCommands: (input: Record<string, unknown>) => Promise<any[]>;
};
const runner = async () => await import("./delegated-work-command-runner.js" as string) as Runner;

/** A worker session whose sandbox root is a fresh directory, and a store holding it. */
async function fixture() {
  const tmp = await mkdtemp(path.join(tmpdir(), "omega-dw-git-allowlist-"));
  const store = path.join(tmp, "..", `${path.basename(tmp)}-delegated-work.json`);
  const session = createDelegatedWorkSession({
    sessionId: "ga-session", createdAt: "2026-06-06T10:00:00.000Z", updatedAt: "2026-06-06T10:01:00.000Z", status: "succeeded",
    objective: "Review a worker.", worker: { id: "agent:w", kind: "agent", agentId: "w" }, integrator: { id: "agent:i", kind: "agent", agentId: "i" },
    sandbox: { mode: "local", root: tmp, network: "full" }
  } as never);
  await new FileOmegaDelegatedWorkArtifactStore(store).save({ id: "ga-session-record", artifact: session, source: "test", tags: ["session"] });
  const cleanup = async () => { await rm(tmp, { recursive: true, force: true }); await rm(store, { force: true }); };
  return { tmp, store, cleanup };
}

const git = (cwd: string, ...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8" });

/** A repository with two branches: the checked-out one changed f.txt, `topic` added g.txt. */
async function twoBranchRepo(dir: string): Promise<void> {
  git(dir, "init", "-q");
  await writeFile(path.join(dir, "f.txt"), "base\n");
  git(dir, "add", "f.txt"); git(dir, "commit", "-qm", "base"); git(dir, "branch", "topic");
  await writeFile(path.join(dir, "f.txt"), "base\nmain\n"); git(dir, "commit", "-qam", "main");
  git(dir, "checkout", "-q", "topic"); await writeFile(path.join(dir, "g.txt"), "topic\n"); git(dir, "add", "g.txt"); git(dir, "commit", "-qm", "topic"); git(dir, "checkout", "-q", "-");
  git(dir, "config", "user.name", "t"); git(dir, "config", "user.email", "t@example.invalid");
}

/** A program that appends its name to `marker` when run. */
async function markerProgram(file: string, marker: string): Promise<string> {
  await writeFile(file, `#!/bin/sh\necho "$0 $*" >> '${marker}'\nexit 0\n`, { mode: 0o755 });
  return file;
}

const markerText = async (marker: string) => existsSync(marker) ? await readFile(marker, "utf8") : "";

/** A worker directory `w` that is a linked worktree whose main repository lives inside it (w/main), so its git and common directory are inside the root. */
async function insideLinkedWorktree(w: string): Promise<string> {
  const main = path.join(w, "main");
  await mkdir(main);
  await twoBranchRepo(main);
  const gitDir = path.join(main, ".git", "worktrees", "wt");
  await mkdir(gitDir, { recursive: true });
  await writeFile(path.join(gitDir, "commondir"), "../..\n");
  await writeFile(path.join(gitDir, "gitdir"), `${path.join(w, ".git")}\n`);
  await writeFile(path.join(gitDir, "HEAD"), "ref: refs/heads/topic\n");
  await writeFile(path.join(w, ".git"), `gitdir: ${gitDir}\n`);
  return main;
}

/** A patch that adds d/x. */
const ADD_D_X = "diff --git a/d/x b/d/x\nnew file mode 100644\n--- /dev/null\n+++ b/d/x\n@@ -0,0 +1 @@\n+from-worker\n";

describe("delegated-work review and merge run git on an allowlist", { timeout: 60_000 }, () => {
  it.runIf(GIT_CONFINED)("DW-GIT-SIGNED-TAG: merging a signed tag does not run the worker's gpg.program", async () => {
    const { tmp, store, cleanup } = await fixture();
    try {
      await twoBranchRepo(tmp);
      const topic = git(tmp, "rev-parse", "topic").stdout.trim();
      const tag = spawnSync("git", ["mktag"], { cwd: tmp, encoding: "utf8",
        input: `object ${topic}\ntype commit\ntag v1\ntagger t <t@example.invalid> 0 +0000\n\nv1\n-----BEGIN PGP SIGNATURE-----\n\nZmFrZQ==\n-----END PGP SIGNATURE-----\n` }).stdout.trim();
      git(tmp, "update-ref", "refs/tags/v1", tag);
      const marker = path.join(tmp, "..", `${path.basename(tmp)}-gpg.log`);
      const program = await markerProgram(path.join(tmp, "..", `${path.basename(tmp)}-gpg.sh`), marker);
      // The worker's setting comes last; from here on the test runs no git of its own.
      git(tmp, "config", "gpg.program", program);
      try {
        const merge = await run(["merge", "ga-session-record", "--store", store, "--merge-record-id", "m-tag", "--merge-command", "git merge --no-edit --no-ff v1", "--json"]);
        // Since the r3 config allowlist, a repository config that sets gpg.program refuses the merge before git runs.
        expect(merge.record.artifact.commands[0]).toMatchObject({ status: "not_run", metadata: { executed: false, refused: true } });
        expect(merge.record.artifact.commands[0].metadata.reason).toContain("config sets gpg.program");
        expect(await markerText(marker)).toBe("");
      } finally { await rm(marker, { force: true }); await rm(program, { force: true }); }
    } finally { await cleanup(); }
  });

  it("DW-GIT-EDIT: git merge --edit and -e are refused and never run the worker's core.editor", async () => {
    const { allowedCommandArgv } = await runner();
    const { tmp, store, cleanup } = await fixture();
    try {
      await twoBranchRepo(tmp);
      const marker = path.join(tmp, "..", `${path.basename(tmp)}-editor.log`);
      const program = await markerProgram(path.join(tmp, "..", `${path.basename(tmp)}-editor.sh`), marker);
      git(tmp, "config", "core.editor", program);
      try {
        for (const line of ["git merge --edit --no-ff topic", "git merge -e --no-ff topic"]) {
          expect(allowedCommandArgv(line, tmp), line).toEqual({ refused: "git-option" });
          const merge = await run(["merge", "ga-session-record", "--store", store, "--merge-command", line, "--json"]);
          expect(merge.record.artifact.commands[0], line).toMatchObject({ status: "not_run", metadata: { executed: false, refused: true, commandClass: "git-option" } });
        }
        expect(await markerText(marker)).toBe("");
        expect(existsSync(path.join(tmp, "g.txt"))).toBe(false);
      } finally { await rm(marker, { force: true }); await rm(program, { force: true }); }
    } finally { await cleanup(); }
  });

  it.runIf(GIT_CONFINED)("DW-GIT-CORE-WORKTREE: a repository whose config sets core.worktree is refused, and nothing is written outside the root", async () => {
    const { tmp, store, cleanup } = await fixture();
    const outside = await mkdtemp(path.join(tmpdir(), "omega-dw-git-outside-"));
    try {
      await twoBranchRepo(tmp);
      await writeFile(path.join(outside, "f.txt"), "base\nmain\n");
      git(tmp, "config", "core.worktree", outside);
      const merge = await run(["merge", "ga-session-record", "--store", store, "--merge-command", "git merge --no-edit topic", "--merge-command", "git status", "--json"]);
      for (const command of merge.record.artifact.commands) {
        expect(command, command.cmd).toMatchObject({ status: "not_run", metadata: { executed: false, refused: true } });
        expect(command.metadata.reason, command.cmd).toContain("core.worktree");
      }
      expect(existsSync(path.join(outside, "g.txt"))).toBe(false);
      expect(existsSync(path.join(tmp, "g.txt"))).toBe(false);
    } finally { await cleanup(); await rm(outside, { recursive: true, force: true }); }
  });

  it.runIf(GIT_CONFINED)("DW-GIT-REDIRECTS: core.hooksPath, include.path and includeIf in the repository config, and a gitfile to another repository, are refused", async () => {
    for (const [key, value] of [["core.hooksPath", "hooks-elsewhere"], ["include.path", "/dev/null"], ["includeIf.gitdir:/nowhere/.path", "/dev/null"]] as const) {
      const { tmp, store, cleanup } = await fixture();
      try {
        await twoBranchRepo(tmp);
        git(tmp, "config", key, value);
        const review = await run(["review", "ga-session-record", "--store", store, "--review-command", "git status", "--json"]);
        expect(review.record.artifact.commands[0], key).toMatchObject({ status: "not_run", metadata: { executed: false, refused: true } });
        expect(review.record.artifact.commands[0].metadata.reason.toLowerCase(), key).toContain(key.toLowerCase().split(".")[0]);
      } finally { await cleanup(); }
    }
    // A .git file naming the git directory of another repository's linked worktree, whose back-pointer is not this root.
    const { tmp, store, cleanup } = await fixture();
    const other = await mkdtemp(path.join(tmpdir(), "omega-dw-git-other-"));
    try {
      await twoBranchRepo(other);
      git(other, "worktree", "add", "-q", path.join(other, "..", `${path.basename(other)}-wt`), "topic");
      await writeFile(path.join(tmp, ".git"), `gitdir: ${path.join(other, ".git", "worktrees", `${path.basename(other)}-wt`)}\n`);
      const review = await run(["review", "ga-session-record", "--store", store, "--review-command", "git status", "--json"]);
      expect(review.record.artifact.commands[0]).toMatchObject({ status: "not_run", metadata: { executed: false, refused: true } });
    } finally {
      await cleanup();
      await rm(other, { recursive: true, force: true });
      await rm(path.join(other, "..", `${path.basename(other)}-wt`), { recursive: true, force: true });
    }
  });

  it("DW-GIT-NO-IGNORE-SUBMODULES: --no-ignore-submodules is refused, so it cannot undo the forced --ignore-submodules=all", async () => {
    const { allowedCommandArgv } = await runner();
    const root = tmpdir();
    for (const line of ["git status --no-ignore-submodules", "git diff --no-ignore-submodules", "git status --ignore-submodules=dirty --no-ignore-submodules"]) {
      expect(allowedCommandArgv(line, root), line).toEqual({ refused: "git-option" });
    }
  });

  it("DW-GIT-UNKNOWN-OPTION: an option not on its subcommand's list is refused", async () => {
    const { allowedCommandArgv } = await runner();
    const root = tmpdir();
    for (const line of ["git status --frobnicate", "git merge -s ours topic", "git merge --strategy=ours topic", "git merge -Xtheirs topic", "git merge --log topic",
      "git apply --allow-overlap x.patch", "git diff --color-words", "git diff --relative", "git status -sb", "git merge -m"]) {
      expect(allowedCommandArgv(line, root), line).toEqual({ refused: "git-option" });
    }
  });

  it("DW-GIT-UNIQUE-PREFIX: a unique prefix of an option is refused, forbidden or allowed alike (git would accept it)", async () => {
    const { allowedCommandArgv } = await runner();
    const root = tmpdir();
    for (const line of ["git merge --ed topic", "git merge --strat=ours topic", "git status --no-ignore-sub", "git merge --allow-unrel topic", "git diff --name-o", "git apply --chec x.patch"]) {
      expect(allowedCommandArgv(line, root), line).toEqual({ refused: "git-option" });
    }
  });

  it.runIf(GIT_CONFINED)("DW-GIT-PULL-TWOHEAD: a worker's pull.twohead cannot make git merge run a git-merge-<name> program from PATH", async () => {
    const { tmp, store, cleanup } = await fixture();
    const bin = await mkdtemp(path.join(tmpdir(), "omega-dw-git-bin-"));
    const savedPath = process.env.PATH;
    try {
      await twoBranchRepo(tmp);
      const marker = path.join(bin, "strategy.log");
      await markerProgram(path.join(bin, "git-merge-w"), marker);
      git(tmp, "config", "pull.twohead", "w");
      process.env.PATH = `${bin}${path.delimiter}${savedPath ?? ""}`;
      const merge = await run(["merge", "ga-session-record", "--store", store, "--merge-command", "git merge --no-edit --no-ff topic", "--json"]);
      // Since the r3 config allowlist, a repository config that sets pull.twohead refuses the merge before git runs.
      expect(merge.record.artifact.commands[0]).toMatchObject({ status: "not_run", metadata: { executed: false, refused: true } });
      expect(merge.record.artifact.commands[0].metadata.reason).toContain("config sets pull.twohead");
      expect(await markerText(marker)).toBe("");
    } finally {
      process.env.PATH = savedPath;
      await cleanup(); await rm(bin, { recursive: true, force: true });
    }
  });

  it("DW-GIT-ARGV-ENV: git runs with --git-dir/--work-tree, the full safe config and exactly the safe environment, and the root is recorded", async () => {
    const { runRecordedCommands } = await runner();
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-dw-git-argv-"));
    try {
      git(tmp, "init", "-q");
      const real = await realpath(tmp);
      const calls: { command: string; args: string[]; env?: Record<string, string> }[] = [];
      const sandbox = { mode: "local", run: async (command: { command: string; args: string[]; env?: Record<string, string> }) => {
        calls.push(command);
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      } };
      const outcomes = await runRecordedCommands({ cwd: tmp, commands: ["git status", "git diff --stat", "git merge --no-ff topic", "git apply --check x.patch"], sandbox, gitConfinement: PASSTHROUGH });
      expect(outcomes.map((outcome) => outcome.status)).toEqual(["passed", "passed", "passed", "passed"]);
      for (const outcome of outcomes) expect(outcome.metadata.root).toBe(path.resolve(tmp));
      for (const [index, sub] of ["status", "diff", "merge", "apply"].entries()) {
        const { command, args, env } = calls[index]!;
        expect(command).toBe("git");
        expect(args.slice(0, 3)).toEqual(["--no-pager", `--git-dir=${path.join(real, ".git")}`, `--work-tree=${real}`]);
        const before = args.slice(0, args.indexOf(sub));
        for (const setting of ["gpg.program=false", "gpg.openpgp.program=false", "gpg.x509.program=false", "gpg.ssh.program=false", "commit.gpgSign=false", "tag.gpgSign=false",
          "merge.verifySignatures=false", "core.sshCommand=false", "credential.helper=", "core.pager=cat", "core.editor=:", "sequence.editor=:", "core.askPass=",
          "submodule.recurse=false", "pull.twohead=ort", "pull.octopus=octopus", "gc.auto=0", "maintenance.auto=false", "protocol.file.allow=never",
          "core.fsmonitor=false", "diff.external=", "core.hooksPath=/dev/null", "protocol.allow=never", "diff.submodule=short"]) {
          expect(before[before.indexOf(setting) - 1], `${sub}: -c ${setting}`).toBe("-c");
        }
        expect(env).toEqual({
          HOME: expect.any(String), TMPDIR: env!.HOME, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_EDITOR: ":", GIT_SEQUENCE_EDITOR: ":", GIT_PAGER: "cat", PAGER: "cat",
          GIT_ASKPASS: "", SSH_ASKPASS: "", GIT_SSH_COMMAND: "false", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C"
        });
        expect(path.relative(real, env!.HOME!).startsWith("..")).toBe(true);
      }
      // merge always gets --no-edit; status and diff keep out of submodule work trees; diff never runs an external diff or textconv.
      expect(calls[2]!.args.slice(calls[2]!.args.indexOf("merge"))).toEqual(expect.arrayContaining(["--no-edit", "--no-ff", "topic"]));
      expect(calls[1]!.args.slice(calls[1]!.args.indexOf("diff"))).toEqual(expect.arrayContaining(["--no-ext-diff", "--no-textconv"]));
      expect(calls[2]!.args.slice(calls[2]!.args.indexOf("merge"))).toEqual(expect.arrayContaining(["--no-verify-signatures"]));
      expect(calls[0]!.args.at(-1)).toBe("--ignore-submodules=all");
      expect(calls[1]!.args.at(-1)).toBe("--ignore-submodules=all");
    } finally { await rm(tmp, { recursive: true, force: true }); }
  });

  it.runIf(GIT_CONFINED)("DW-GIT-CONFIG-ALLOWLIST: any repository config key outside the tiny allowlist is refused and starts no program", async () => {
    const keys: [string, string][] = [["core.fsmonitor", "MARK"], ["diff.external", "MARK"], ["filter.x.clean", "MARK"], ["merge.x.driver", "MARK"], ["core.askPass", "MARK"],
      ["sequence.editor", "MARK"], ["core.pager", "MARK"], ["core.editor", "MARK"], ["alias.st", "status"], ["remote.o.url", "/nowhere"]];
    for (const [key, value] of keys) {
      const { tmp, store, cleanup } = await fixture();
      const bin = await mkdtemp(path.join(tmpdir(), "omega-dw-git-cfg-"));
      try {
        await twoBranchRepo(tmp);
        const marker = path.join(bin, "ran.log");
        const program = path.join(bin, "prog.sh");
        await markerProgram(program, marker);
        git(tmp, "config", key, value === "MARK" ? program : value);
        const review = await run(["review", "ga-session-record", "--store", store, "--review-command", "git status", "--review-command", "git diff --stat", "--json"]);
        for (const command of review.record.artifact.commands) {
          expect(command, key).toMatchObject({ status: "not_run", metadata: { executed: false, refused: true } });
          expect(command.metadata.reason.toLowerCase(), key).toContain(key.toLowerCase());
        }
        expect(await markerText(marker), key).toBe("");
      } finally { await cleanup(); await rm(bin, { recursive: true, force: true }); }
    }
  });

  it("DW-GIT-SUBMODULES: --recurse-submodules is refused and --ignore-submodules=all is forced after the last leading option", async () => {
    const { allowedCommandArgv } = await runner();
    const root = tmpdir();
    for (const line of ["git status --recurse-submodules", "git diff --recurse-submodules", "git merge --recurse-submodules topic", "git apply --recurse-submodules x.patch", "git diff --ignore-submodules=none"]) {
      expect(allowedCommandArgv(line, root), line).toEqual({ refused: "git-option" });
    }
  });

  it("DW-GIT-SIGNATURES: merge passes --no-verify-signatures and -c merge.verifySignatures=false", async () => {
    const { runRecordedCommands } = await runner();
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-dw-git-sig-"));
    try {
      git(tmp, "init", "-q");
      const calls: { args: string[] }[] = [];
      const sandbox = { mode: "local", run: async (command: { args: string[] }) => { calls.push(command); return { exitCode: 0, stdout: "", stderr: "", timedOut: false }; } };
      await runRecordedCommands({ cwd: tmp, commands: ["git merge --no-ff topic", "git diff -- a.txt"], sandbox, gitConfinement: PASSTHROUGH });
      expect(calls[0]!.args).toEqual(expect.arrayContaining(["--no-verify-signatures", "merge.verifySignatures=false"]));
      // Before a `--`, so it is still an option.
      expect(calls[1]!.args.slice(-3)).toEqual(["--ignore-submodules=all", "--", "a.txt"]);
    } finally { await rm(tmp, { recursive: true, force: true }); }
  });

  it.runIf(GIT_CONFINED)("DW-GIT-ALTERNATES: a repository whose objects/info/alternates names another repository's objects is refused, so its blobs never reach a diff", async () => {
    const { tmp, store, cleanup } = await fixture();
    const secret = await mkdtemp(path.join(tmpdir(), "omega-dw-git-secret-"));
    try {
      git(secret, "init", "-q");
      await writeFile(path.join(secret, "s.txt"), "TOPSECRET\n");
      git(secret, "add", "s.txt"); git(secret, "commit", "-qm", "s");
      const blob = git(secret, "rev-parse", "HEAD:s.txt").stdout.trim();
      await twoBranchRepo(tmp);
      await writeFile(path.join(tmp, ".git", "objects", "info", "alternates"), `${path.join(secret, ".git", "objects")}\n`);
      expect(git(tmp, "update-index", "--add", "--cacheinfo", `100644,${blob},leak.txt`).status).toBe(0);
      const review = await run(["review", "ga-session-record", "--store", store, "--review-command", "git diff --cached -p", "--review-command", "git status -s", "--json"]);
      for (const command of review.record.artifact.commands) {
        expect(command, command.cmd).toMatchObject({ status: "not_run", metadata: { executed: false, refused: true } });
        expect(command.metadata.reason, command.cmd).toContain("alternates");
      }
    } finally { await cleanup(); await rm(secret, { recursive: true, force: true }); }
  });

  it.runIf(GIT_CONFINED)("DW-GIT-OBJECT-REDIRECTS: objects/info/http-alternates, info/grafts, a symlinked objects, pack or fan-out directory and alternates in a linked worktree's common directory are refused", async () => {
    for (const file of [path.join("objects", "info", "http-alternates"), path.join("info", "grafts")]) {
      const { tmp, store, cleanup } = await fixture();
      try {
        await twoBranchRepo(tmp);
        await mkdir(path.dirname(path.join(tmp, ".git", file)), { recursive: true });
        await writeFile(path.join(tmp, ".git", file), "http://example.invalid/objects\n");
        const review = await run(["review", "ga-session-record", "--store", store, "--review-command", "git status", "--json"]);
        expect(review.record.artifact.commands[0], file).toMatchObject({ status: "not_run", metadata: { executed: false, refused: true } });
        expect(review.record.artifact.commands[0].metadata.reason, file).toContain(path.basename(file));
      } finally { await cleanup(); }
    }
    // .git/objects is a symlink to another repository's objects.
    {
      const { tmp, store, cleanup } = await fixture();
      const other = await mkdtemp(path.join(tmpdir(), "omega-dw-git-objects-"));
      try {
        await twoBranchRepo(other);
        await twoBranchRepo(tmp);
        await rm(path.join(tmp, ".git", "objects"), { recursive: true, force: true });
        spawnSync("ln", ["-s", path.join(other, ".git", "objects"), path.join(tmp, ".git", "objects")]);
        const review = await run(["review", "ga-session-record", "--store", store, "--review-command", "git status", "--json"]);
        expect(review.record.artifact.commands[0]).toMatchObject({ status: "not_run", metadata: { executed: false, refused: true } });
      } finally { await cleanup(); await rm(other, { recursive: true, force: true }); }
    }
    // A symlinked objects/pack directory, or a symlinked loose-object fan-out directory, inside a real objects directory.
    for (const entry of ["pack", "fanout"] as const) {
      const { tmp, store, cleanup } = await fixture();
      const other = await mkdtemp(path.join(tmpdir(), "omega-dw-git-objects-"));
      try {
        await twoBranchRepo(other);
        await twoBranchRepo(tmp);
        const objects = path.join(tmp, ".git", "objects");
        if (entry === "pack") {
          await rm(path.join(objects, "pack"), { recursive: true, force: true });
          spawnSync("ln", ["-s", path.join(other, ".git", "objects", "pack"), path.join(objects, "pack")]);
        } else {
          const name = ["e0", "e1", "e2", "e3"].find((candidate) => !existsSync(path.join(objects, candidate)))!;
          spawnSync("ln", ["-s", path.join(other, ".git", "objects", "info"), path.join(objects, name)]);
        }
        const review = await run(["review", "ga-session-record", "--store", store, "--review-command", "git status", "--json"]);
        expect(review.record.artifact.commands[0], entry).toMatchObject({ status: "not_run", metadata: { executed: false, refused: true } });
      } finally { await cleanup(); await rm(other, { recursive: true, force: true }); }
    }
    // The worker is a linked worktree whose main repository lives inside the root; its common directory carries alternates.
    {
      const { tmp, store, cleanup } = await fixture();
      try {
        const main = await insideLinkedWorktree(tmp);
        await writeFile(path.join(main, ".git", "objects", "info", "alternates"), `${path.join(tmp, "..", "nowhere", "objects")}\n`);
        const review = await run(["review", "ga-session-record", "--store", store, "--review-command", "git status", "--json"]);
        expect(review.record.artifact.commands[0]).toMatchObject({ status: "not_run", metadata: { executed: false, refused: true } });
        expect(review.record.artifact.commands[0].metadata.reason).toContain("alternates");
      } finally { await cleanup(); }
    }
  });

  it.runIf(GIT_CONFINED)("DW-GIT-DIFF-PATH: git diff with a bare path or two revisions runs (--ignore-submodules=all goes before the first non-option word)", async () => {
    const { tmp, store, cleanup } = await fixture();
    try {
      await twoBranchRepo(tmp);
      await writeFile(path.join(tmp, "f.txt"), "base\nmain\nworker\n");
      const lines = ["git diff --stat f.txt", "git diff f.txt", "git diff HEAD f.txt", "git diff topic HEAD", "git diff HEAD --stat", "git diff --stat -- f.txt", "git status -s f.txt"];
      const review = await run(["review", "ga-session-record", "--store", store, ...lines.flatMap((line) => ["--review-command", line]), "--json"]);
      for (const command of review.record.artifact.commands) {
        expect(command, command.cmd).toMatchObject({ status: "passed", metadata: { executed: true } });
      }
    } finally { await cleanup(); }
    const { runRecordedCommands } = await runner();
    const dir = await mkdtemp(path.join(tmpdir(), "omega-dw-git-diffargv-"));
    try {
      git(dir, "init", "-q");
      const calls: { args: string[] }[] = [];
      const sandbox = { mode: "local", run: async (command: { args: string[] }) => { calls.push(command); return { exitCode: 0, stdout: "", stderr: "", timedOut: false }; } };
      await runRecordedCommands({ cwd: dir, commands: ["git diff --stat a", "git diff l1 l2", "git status -s a"], sandbox, gitConfinement: PASSTHROUGH });
      expect(calls[0]!.args.slice(calls[0]!.args.indexOf("diff"))).toEqual(["diff", "--no-ext-diff", "--no-textconv", "--stat", "--ignore-submodules=all", "a"]);
      expect(calls[1]!.args.slice(calls[1]!.args.indexOf("diff"))).toEqual(["diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "l1", "l2"]);
      expect(calls[2]!.args.slice(calls[2]!.args.indexOf("status"))).toEqual(["status", "-s", "--ignore-submodules=all", "a"]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("DW-GIT-RECHECK: the repository is checked again before every git command, so a change made by an earlier command refuses the next", async () => {
    const { runRecordedCommands } = await runner();
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-dw-git-recheck-"));
    try {
      git(tmp, "init", "-q");
      let calls = 0;
      // The first command (standing in for a test run in the same batch) writes alternates into the repository.
      const sandbox = { mode: "local", run: async () => {
        calls += 1;
        if (calls === 1) await writeFile(path.join(tmp, ".git", "objects", "info", "alternates"), "/nowhere/objects\n");
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      } };
      const outcomes = await runRecordedCommands({ cwd: tmp, commands: ["git status", "git diff --stat"], sandbox, gitConfinement: PASSTHROUGH });
      expect(outcomes[0]).toMatchObject({ status: "passed" });
      expect(outcomes[1]).toMatchObject({ status: "not_run", metadata: { executed: false, refused: true } });
      expect(calls).toBe(1);
    } finally { await rm(tmp, { recursive: true, force: true }); }
  });

  it("DW-GIT-NOT-A-REPO-TOP: a worker directory that is not the top of its own git repository refuses git commands", async () => {
    const { runRecordedCommands } = await runner();
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-dw-git-sub-"));
    try {
      git(tmp, "init", "-q");
      await mkdir(path.join(tmp, "pkg"));
      const sandbox = { mode: "local", run: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }) };
      // The worker's directory is inside the repository, not its top: git would run on the parent repository.
      const [outcome] = await runRecordedCommands({ cwd: path.join(tmp, "pkg"), commands: ["git status"], sandbox, gitConfinement: PASSTHROUGH });
      expect(outcome).toMatchObject({ status: "not_run", metadata: { executed: false, refused: true } });
    } finally { await rm(tmp, { recursive: true, force: true }); }
  });

  it.runIf(GIT_CONFINED)("DW-GIT-LOOSE-OBJECT-SYMLINK: a loose object that is a symlink into another repository's fan-out directory is refused, so its blob never reaches a diff", async () => {
    const { tmp, store, cleanup } = await fixture();
    const secret = await mkdtemp(path.join(tmpdir(), "omega-dw-git-secret-"));
    try {
      git(secret, "init", "-q");
      await writeFile(path.join(secret, "s.txt"), "TOPSECRET-LOOSE\n");
      git(secret, "add", "s.txt"); git(secret, "commit", "-qm", "s");
      const blob = git(secret, "rev-parse", "HEAD:s.txt").stdout.trim();
      await twoBranchRepo(tmp);
      const fanout = path.join(tmp, ".git", "objects", blob.slice(0, 2));
      await mkdir(fanout, { recursive: true });
      await symlink(path.join(secret, ".git", "objects", blob.slice(0, 2), blob.slice(2)), path.join(fanout, blob.slice(2)));
      expect(git(tmp, "update-index", "--add", "--cacheinfo", `100644,${blob},leak.txt`).status).toBe(0);
      const review = await run(["review", "ga-session-record", "--store", store, "--review-command", "git diff --cached -p", "--review-command", "git status -s", "--json"]);
      for (const command of review.record.artifact.commands) {
        expect(command, command.cmd).toMatchObject({ status: "not_run", metadata: { executed: false, refused: true } });
        expect(command.metadata.reason, command.cmd).toContain("symlink");
      }
    } finally { await cleanup(); await rm(secret, { recursive: true, force: true }); }
  });

  it.runIf(GIT_CONFINED)("DW-GIT-GITDIR-SYMLINK: a symlink anywhere in the git directory (MERGE_MSG, logs/HEAD, refs/heads, info/exclude, packed-refs, rr-cache) is refused, and git merge writes nothing outside the root", async () => {
    for (const entry of ["MERGE_MSG", "logs/HEAD", "refs/heads", "info/exclude", "packed-refs", "rr-cache"] as const) {
      const { tmp, store, cleanup } = await fixture();
      const outside = await mkdtemp(path.join(tmpdir(), "omega-dw-git-outside-"));
      try {
        await twoBranchRepo(tmp);
        const at = path.join(tmp, ".git", ...entry.split("/"));
        const victim = path.join(outside, "victim");
        if (entry === "refs/heads" || entry === "rr-cache") {
          // A directory symlink: refs/heads moves outside, rr-cache (which turns rerere on by existing) points outside.
          await mkdir(victim);
          if (entry === "refs/heads") for (const name of await readdir(at)) await writeFile(path.join(victim, name), await readFile(path.join(at, name)));
          await rm(at, { recursive: true, force: true });
        } else {
          await writeFile(victim, "VICTIM\n");
          await mkdir(path.dirname(at), { recursive: true });
          await rm(at, { force: true });
        }
        const before = entry === "refs/heads" ? await readdir(victim).then(async (names) => Promise.all(names.map(async (name) => readFile(path.join(victim, name), "utf8")))) : entry === "rr-cache" ? [] : [await readFile(victim, "utf8")];
        await symlink(victim, at);
        const merge = await run(["merge", "ga-session-record", "--store", store, "--merge-command", "git merge --no-ff topic", "--json"]);
        expect(merge.record.artifact.commands[0], entry).toMatchObject({ status: "not_run", metadata: { executed: false, refused: true } });
        expect(merge.record.artifact.commands[0].metadata.reason, entry).toContain("symlink");
        const after = entry === "refs/heads" ? await readdir(victim).then(async (names) => Promise.all(names.map(async (name) => readFile(path.join(victim, name), "utf8")))) : entry === "rr-cache" ? await readdir(victim) : [await readFile(victim, "utf8")];
        expect(after, entry).toEqual(before);
      } finally { await cleanup(); await rm(outside, { recursive: true, force: true }); }
    }
  });

  it.runIf(GIT_CONFINED)("DW-GIT-HARDLINK: a git-directory file hard-linked to a file outside (MERGE_MSG, logs/HEAD), or a FIFO in the git directory, is refused, and the outside file is unchanged", async () => {
    for (const entry of ["MERGE_MSG", "logs/HEAD"] as const) {
      const { tmp, store, cleanup } = await fixture();
      const outside = await mkdtemp(path.join(tmpdir(), "omega-dw-git-outside-"));
      try {
        await twoBranchRepo(tmp);
        const victim = path.join(outside, "victim");
        await writeFile(victim, "VICTIM\n");
        const at = path.join(tmp, ".git", ...entry.split("/"));
        await rm(at, { force: true });
        await link(victim, at);
        const merge = await run(["merge", "ga-session-record", "--store", store, "--merge-command", "git merge --no-ff topic", "--json"]);
        expect(merge.record.artifact.commands[0], entry).toMatchObject({ status: "not_run", metadata: { executed: false, refused: true } });
        expect(merge.record.artifact.commands[0].metadata.reason, entry).toContain("hard link");
        expect(await readFile(victim, "utf8"), entry).toBe("VICTIM\n");
      } finally { await cleanup(); await rm(outside, { recursive: true, force: true }); }
    }
    const { tmp, store, cleanup } = await fixture();
    try {
      await twoBranchRepo(tmp);
      expect(spawnSync("mkfifo", [path.join(tmp, ".git", "MERGE_MSG")]).status).toBe(0);
      const merge = await run(["merge", "ga-session-record", "--store", store, "--merge-command", "git merge --no-ff topic", "--json"]);
      expect(merge.record.artifact.commands[0]).toMatchObject({ status: "not_run", metadata: { executed: false, refused: true } });
      expect(merge.record.artifact.commands[0].metadata.reason).toContain("FIFO");
    } finally { await cleanup(); }
  });

  it.runIf(GIT_CONFINED)("DW-GIT-FORGED-WORKTREE: a .git file naming a git directory inside the root whose commondir is another repository outside is refused; that repository is neither read nor written", async () => {
    const { tmp, store, cleanup } = await fixture();
    const victim = await mkdtemp(path.join(tmpdir(), "omega-dw-git-vrepo-"));
    try {
      git(victim, "init", "-q");
      await writeFile(path.join(victim, "s.txt"), "TOPSECRET-VICTIM\n");
      git(victim, "add", "s.txt"); git(victim, "commit", "-qm", "s");
      const root = await realpath(tmp);
      const gd = path.join(root, "gd");
      await mkdir(gd);
      await writeFile(path.join(root, ".git"), `gitdir: ${gd}\n`);
      await writeFile(path.join(gd, "gitdir"), `${path.join(root, ".git")}\n`);
      await writeFile(path.join(gd, "commondir"), `${path.join(victim, ".git")}\n`);
      await writeFile(path.join(gd, "HEAD"), `${git(victim, "rev-parse", "HEAD").stdout.trim()}\n`);
      await writeFile(path.join(root, "p.patch"), "diff --git a/w.txt b/w.txt\nnew file mode 100644\n--- /dev/null\n+++ b/w.txt\n@@ -0,0 +1 @@\n+from-worker\n");
      const objectsBefore = await readdir(path.join(victim, ".git", "objects"));
      const review = await run(["review", "ga-session-record", "--store", store, "--review-command", "git diff -p HEAD", "--review-command", "git apply --cached p.patch", "--json"]);
      for (const command of review.record.artifact.commands) {
        expect(command, command.cmd).toMatchObject({ status: "not_run", metadata: { executed: false, refused: true } });
      }
      expect(await readdir(path.join(victim, ".git", "objects"))).toEqual(objectsBefore);
    } finally { await cleanup(); await rm(victim, { recursive: true, force: true }); }
  });

  it.runIf(GIT_CONFINED)("DW-GIT-GITDIR-OUTSIDE-ROOT: a worker whose git directory or common directory is outside its root (a git worktree add elsewhere) is refused; a linked worktree whose repository lives inside the root runs", async () => {
    const { tmp, store, cleanup } = await fixture();
    const main = await mkdtemp(path.join(tmpdir(), "omega-dw-git-main-"));
    try {
      await twoBranchRepo(main);
      expect(git(main, "worktree", "add", "-q", tmp, "topic").status).toBe(0);
      const review = await run(["review", "ga-session-record", "--store", store, "--review-command", "git status", "--json"]);
      expect(review.record.artifact.commands[0]).toMatchObject({ status: "not_run", metadata: { executed: false, refused: true } });
      expect(review.record.artifact.commands[0].metadata.reason).toContain("outside the worker's directory");
    } finally { await cleanup(); await rm(main, { recursive: true, force: true }); }
    const inside = await fixture();
    try {
      await insideLinkedWorktree(inside.tmp);
      const review = await run(["review", "ga-session-record", "--store", inside.store, "--review-command", "git status", "--review-command", "git diff --stat", "--json"]);
      for (const command of review.record.artifact.commands) expect(command, command.cmd).toMatchObject({ status: "passed", metadata: { executed: true } });
    } finally { await inside.cleanup(); }
  });

  it.runIf(GIT_CONFINED)("DW-GIT-WORKTREES-GITDIR-OUTSIDE: a repository whose .git/worktrees/<name>/gitdir names a path outside the root is refused", async () => {
    const { tmp, store, cleanup } = await fixture();
    const elsewhere = `${tmp}-elsewhere`;
    try {
      await twoBranchRepo(tmp);
      expect(git(tmp, "worktree", "add", "-q", elsewhere, "topic").status).toBe(0);
      const review = await run(["review", "ga-session-record", "--store", store, "--review-command", "git status", "--json"]);
      expect(review.record.artifact.commands[0]).toMatchObject({ status: "not_run", metadata: { executed: false, refused: true } });
      expect(review.record.artifact.commands[0].metadata.reason).toContain("worktrees");
    } finally { await cleanup(); await rm(elsewhere, { recursive: true, force: true }); }
  });

  it("DW-GIT-DIR-BUDGET: a git directory with more entries than the walk's budget is refused rather than run", async () => {
    const { runRecordedCommands } = await runner();
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-dw-git-budget-"));
    try {
      git(tmp, "init", "-q");
      const sandbox = { mode: "local", run: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }) };
      const [small] = await runRecordedCommands({ cwd: tmp, commands: ["git status"], sandbox, gitConfinement: PASSTHROUGH, gitDirMaxEntries: 3 });
      expect(small).toMatchObject({ status: "not_run", metadata: { executed: false, refused: true } });
      expect(small.metadata.reason).toContain("more than 3 entries");
      const [enough] = await runRecordedCommands({ cwd: tmp, commands: ["git status"], sandbox, gitConfinement: PASSTHROUGH });
      expect(enough).toMatchObject({ status: "passed" });
    } finally { await rm(tmp, { recursive: true, force: true }); }
  });

  it.runIf(GIT_CONFINED)("DW-GIT-APPLY-WORKTREE-SYMLINK: git apply --index and --3way of a patch whose path runs through a work-tree symlink leading outside the root are refused, and nothing is written there; a symlink that stays inside the root is refused too (r6: the patch can retarget it first)", async () => {
    for (const line of ["git apply --index p.patch", "git apply --3way p.patch", "git apply -3 p.patch", "git apply p.patch"]) {
      const { tmp, store, cleanup } = await fixture();
      const outside = await mkdtemp(path.join(tmpdir(), "omega-dw-git-outside-"));
      try {
        await twoBranchRepo(tmp);
        await symlink(outside, path.join(tmp, "d"));
        await writeFile(path.join(tmp, "p.patch"), ADD_D_X);
        const review = await run(["review", "ga-session-record", "--store", store, "--review-command", line, "--json"]);
        expect(review.record.artifact.commands[0], line).toMatchObject({ status: "not_run", metadata: { executed: false, refused: true } });
        expect(review.record.artifact.commands[0].metadata.reason, line).toContain("symlink");
        expect(await readdir(outside), line).toEqual([]);
      } finally { await cleanup(); await rm(outside, { recursive: true, force: true }); }
    }
    // A dangling symlink (its target outside, not yet made) is refused the same way.
    {
      const { tmp, store, cleanup } = await fixture();
      const outside = await mkdtemp(path.join(tmpdir(), "omega-dw-git-outside-"));
      try {
        await twoBranchRepo(tmp);
        await symlink(path.join(outside, "later"), path.join(tmp, "d"));
        await writeFile(path.join(tmp, "p.patch"), ADD_D_X);
        const review = await run(["review", "ga-session-record", "--store", store, "--review-command", "git apply --index p.patch", "--json"]);
        expect(review.record.artifact.commands[0]).toMatchObject({ status: "not_run", metadata: { executed: false, refused: true } });
        expect(await readdir(outside)).toEqual([]);
      } finally { await cleanup(); await rm(outside, { recursive: true, force: true }); }
    }
    // The patch file itself is a symlink to a file outside the root.
    {
      const { tmp, store, cleanup } = await fixture();
      const outside = await mkdtemp(path.join(tmpdir(), "omega-dw-git-outside-"));
      try {
        await twoBranchRepo(tmp);
        await writeFile(path.join(outside, "p.patch"), ADD_D_X);
        await symlink(path.join(outside, "p.patch"), path.join(tmp, "p.patch"));
        const review = await run(["review", "ga-session-record", "--store", store, "--review-command", "git apply --check p.patch", "--json"]);
        expect(review.record.artifact.commands[0]).toMatchObject({ status: "not_run", metadata: { executed: false, refused: true } });
      } finally { await cleanup(); await rm(outside, { recursive: true, force: true }); }
    }
    // A symlink that stays inside the root is refused too, as a leading directory of a patch path: wherever it points
    // now, the patch can retarget it (or a symlink it resolves through) before git apply --index writes below it.
    {
      const { tmp, store, cleanup } = await fixture();
      try {
        await twoBranchRepo(tmp);
        await mkdir(path.join(tmp, "sub"));
        await symlink("sub", path.join(tmp, "d"));
        await writeFile(path.join(tmp, "p.patch"), ADD_D_X);
        const review = await run(["review", "ga-session-record", "--store", store, "--review-command", "git apply --index p.patch", "--json"]);
        expect(review.record.artifact.commands[0]).toMatchObject({ status: "not_run", metadata: { executed: false, refused: true } });
        expect(review.record.artifact.commands[0].metadata.reason).toContain("work-tree symlink");
        expect(await readdir(path.join(tmp, "sub"))).toEqual([]);
      } finally { await cleanup(); }
    }
  });

  it.runIf(GIT_CONFINED)("DW-GIT-APPLY-PARSE-OPTIONS: the patch paths are listed per patch file with the worker's own --recount, --allow-empty and -p<n>, so a later missing patch, an empty patch first or a miscounted hunk cannot hide a path through a work-tree symlink", async () => {
    const miscounted = "diff --git a/d/x b/d/x\nnew file mode 100644\n--- /dev/null\n+++ b/d/x\n@@ -0,0 +1,5 @@\n+from-worker\n";
    for (const line of ["git apply --index p.patch missing.patch", "git apply --allow-empty --index empty.patch p.patch", "git apply --recount --index mis.patch"]) {
      const { tmp, store, cleanup } = await fixture();
      const outside = await mkdtemp(path.join(tmpdir(), "omega-dw-git-outside-"));
      try {
        await twoBranchRepo(tmp);
        await symlink(outside, path.join(tmp, "d"));
        await writeFile(path.join(tmp, "p.patch"), ADD_D_X);
        await writeFile(path.join(tmp, "empty.patch"), "");
        await writeFile(path.join(tmp, "mis.patch"), miscounted);
        const review = await run(["review", "ga-session-record", "--store", store, "--review-command", line, "--json"]);
        expect(review.record.artifact.commands[0], line).toMatchObject({ status: "not_run", metadata: { executed: false, refused: true } });
        expect(await readdir(outside), line).toEqual([]);
      } finally { await cleanup(); await rm(outside, { recursive: true, force: true }); }
    }
  });

  it.runIf(GIT_CONFINED)("DW-GIT-MERGE-WORKTREE-SYMLINK (guard): git merge does not write through a tracked or untracked work-tree symlink to a directory outside the root, nor through one that replaced a tracked directory", async () => {
    for (const tracked of [true, false]) {
      const { tmp, store, cleanup } = await fixture();
      const outside = await mkdtemp(path.join(tmpdir(), "omega-dw-git-outside-"));
      try {
        await twoBranchRepo(tmp);
        git(tmp, "checkout", "-q", "topic");
        await mkdir(path.join(tmp, "d")); await writeFile(path.join(tmp, "d", "x"), "topic\n"); git(tmp, "add", "d"); git(tmp, "commit", "-qm", "d/x");
        git(tmp, "checkout", "-q", "-");
        await symlink(outside, path.join(tmp, "d"));
        if (tracked) { git(tmp, "add", "d"); git(tmp, "commit", "-qm", "d symlink"); }
        await run(["merge", "ga-session-record", "--store", store, "--merge-command", "git merge --no-ff topic", "--json"]);
        expect(await readdir(outside), `tracked: ${tracked}`).toEqual([]);
      } finally { await cleanup(); await rm(outside, { recursive: true, force: true }); }
    }
    // The index tracks d/x in a real directory; on disk d was replaced by a symlink outside; topic changes d/x and adds d/y.
    const { tmp, store, cleanup } = await fixture();
    const outside = await mkdtemp(path.join(tmpdir(), "omega-dw-git-outside-"));
    try {
      await twoBranchRepo(tmp);
      await mkdir(path.join(tmp, "d")); await writeFile(path.join(tmp, "d", "x"), "x\n"); git(tmp, "add", "d"); git(tmp, "commit", "-qm", "d/x");
      git(tmp, "checkout", "-q", "-b", "topic2");
      await writeFile(path.join(tmp, "d", "x"), "x2\n"); await writeFile(path.join(tmp, "d", "y"), "y\n"); git(tmp, "add", "d"); git(tmp, "commit", "-qm", "d");
      git(tmp, "checkout", "-q", "-");
      await writeFile(path.join(outside, "x"), "x\n");
      await rm(path.join(tmp, "d"), { recursive: true, force: true });
      await symlink(outside, path.join(tmp, "d"));
      await run(["merge", "ga-session-record", "--store", store, "--merge-command", "git merge --no-ff topic2", "--json"]);
      expect(await readdir(outside)).toEqual(["x"]);
      expect(await readFile(path.join(outside, "x"), "utf8")).toBe("x\n");
    } finally { await cleanup(); await rm(outside, { recursive: true, force: true }); }
  });
});

/**
 * Where no kernel confinement holds (Linux, the rig, until fi-sandbox's Linux mount-namespace confinement lands), the
 * review and merge git each case above records is refused before any git runs: not_run, with the confinement reason,
 * and the repository does not change.
 */
describe.skipIf(GIT_CONFINED)("delegated-work review and merge run git on an allowlist: refused where no kernel confinement holds", { timeout: 120_000 }, () => {
  it("DW-GIT-REFUSED-UNCONFINED: every case's recorded git is refused (not_run) with the kernel-confinement reason, and HEAD does not move", async () => {
    const cases: Record<string, readonly (readonly ["review" | "merge", string])[]> = {
      "DW-GIT-SIGNED-TAG": [["merge", "git merge --no-edit --no-ff v1"]],
      "DW-GIT-CORE-WORKTREE": [["merge", "git status"], ["merge", "git merge --no-edit topic"]],
      "DW-GIT-REDIRECTS": [["review", "git status"]],
      "DW-GIT-PULL-TWOHEAD": [["merge", "git merge --no-edit --no-ff topic"]],
      "DW-GIT-CONFIG-ALLOWLIST": [["review", "git status"], ["review", "git diff --stat"]],
      "DW-GIT-ALTERNATES": [["review", "git status -s"], ["review", "git diff --cached -p"]],
      "DW-GIT-OBJECT-REDIRECTS": [["review", "git status"]],
      "DW-GIT-DIFF-PATH": [["review", "git diff --stat f.txt"], ["review", "git diff topic HEAD"], ["review", "git status -s f.txt"]],
      "DW-GIT-LOOSE-OBJECT-SYMLINK": [["review", "git status -s"], ["review", "git diff --cached -p"]],
      "DW-GIT-GITDIR-SYMLINK": [["merge", "git merge --no-ff topic"]],
      "DW-GIT-HARDLINK": [["merge", "git merge --no-ff topic"]],
      "DW-GIT-FORGED-WORKTREE": [["review", "git diff -p HEAD"], ["review", "git apply --cached p.patch"]],
      "DW-GIT-GITDIR-OUTSIDE-ROOT": [["review", "git status"], ["review", "git diff --stat"]],
      "DW-GIT-WORKTREES-GITDIR-OUTSIDE": [["review", "git status"]],
      "DW-GIT-APPLY-WORKTREE-SYMLINK": [["review", "git apply --check p.patch"], ["review", "git apply --index p.patch"], ["review", "git apply --3way p.patch"]],
      "DW-GIT-APPLY-PARSE-OPTIONS": [["review", "git apply --index --recount p1.patch p2.patch"]],
      "DW-GIT-MERGE-WORKTREE-SYMLINK": [["merge", "git merge --no-ff topic"], ["merge", "git merge --no-ff topic2"]]
    };
    const { tmp, store, cleanup } = await fixture();
    try {
      const sh = (...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: tmp, encoding: "utf8" });
      sh("init", "-q"); await writeFile(path.join(tmp, "f.txt"), "base\n"); sh("add", "f.txt"); sh("commit", "-qm", "base");
      const head = sh("rev-parse", "HEAD").stdout.trim();
      for (const [name, lines] of Object.entries(cases)) {
        for (const [verb, line] of lines) {
          const label = `${name}: ${line}`;
          const recorded = await run([verb, "ga-session-record", "--store", store, `--${verb}-command`, line, "--json"]);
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
