// "Nothing off": recorded review/merge commands run by default (allowlisted, in the worker's sandbox, bounded), and patch
// capture works outside a git work tree when --patch-base is given (snapshot diff).
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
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

/** `sandbox` null: the session records no sandbox at all (a session from `delegated-work run` before the worker root was recorded). */
async function fixture(sandbox: Record<string, unknown> | null = {}) {
  const tmp = await mkdtemp(path.join(tmpdir(), "omega-dw-review-merge-run-"));
  const store = path.join(tmp, "delegated-work.json");
  const session = createDelegatedWorkSession({
    sessionId: "rm-session", createdAt: "2026-06-06T10:00:00.000Z", updatedAt: "2026-06-06T10:01:00.000Z", status: "succeeded",
    objective: "Review a worker.", worker: { id: "agent:w", kind: "agent", agentId: "w" }, integrator: { id: "agent:i", kind: "agent", agentId: "i" },
    ...(sandbox === null ? {} : { sandbox: { mode: "local", root: tmp, network: "full", ...sandbox } })
  } as never);
  await new FileOmegaDelegatedWorkArtifactStore(store).save({ id: "rm-session-record", artifact: session, source: "test", tags: ["session"] });
  return { tmp, store };
}

describe("delegated-work review and merge commands run by default", { timeout: 60_000 }, () => {
  it.runIf(GIT_CONFINED)("DW-RUN-DEFAULT: an allowlisted command with no status and no run flag runs and its exit code decides the status", async () => {
    const { tmp, store } = await fixture();
    try {
      spawnSync("git", ["init", "-q"], { cwd: tmp });
      const passed = await run(["review", "rm-session-record", "--store", store, "--cwd", tmp, "--review-record-id", "r-pass", "--review-command", "git status", "--json"]);
      expect(passed.record.artifact.commands).toEqual([expect.objectContaining({ cmd: "git status", status: "passed", exitCode: 0, metadata: expect.objectContaining({ executed: true }) })]);
      expect(passed.record.status).toBe("approved");
      const failed = await run(["review", "rm-session-record", "--store", store, "--cwd", tmp, "--review-record-id", "r-fail", "--review-command", "git apply missing.patch", "--json"]);
      expect(failed.record.artifact.commands[0]).toMatchObject({ status: "failed", metadata: { executed: true } });
      expect(failed.record.artifact.commands[0].exitCode).not.toBe(0);
      expect(failed.record.status).toBe("changes_requested");
    } finally { await rm(tmp, { recursive: true, force: true }); }
  });

  it.runIf(GIT_CONFINED)("DW-RUN-MERGE: a merge command runs the same way and a failure blocks the merge", async () => {
    const { tmp, store } = await fixture();
    try {
      spawnSync("git", ["init", "-q"], { cwd: tmp });
      const merged = await run(["merge", "rm-session-record", "--store", store, "--cwd", tmp, "--merge-record-id", "m-ok", "--merge-command", "git diff", "--json"]);
      expect(merged.record.artifact.commands[0]).toMatchObject({ status: "passed", exitCode: 0, metadata: { executed: true } });
      expect(merged.record.status).toBe("merged");
      const blocked = await run(["merge", "rm-session-record", "--store", store, "--cwd", tmp, "--merge-record-id", "m-bad", "--merge-command", "git apply missing.patch", "--json"]);
      expect(blocked.record.status).toBe("blocked");
    } finally { await rm(tmp, { recursive: true, force: true }); }
  });

  it("DW-RUN-OPT-OUT: --no-run-commands records without running; a stated status is recorded as stated and not run", async () => {
    const { tmp, store } = await fixture();
    try {
      const marker = path.join(tmp, "package.json");
      await writeFile(marker, JSON.stringify({ scripts: { test: `node -e "require('fs').writeFileSync('ran.txt','x')"` } }));
      const off = await run(["review", "rm-session-record", "--store", store, "--cwd", tmp, "--review-record-id", "r-off", "--review-command", "npm test", "--no-run-commands", "--json"]);
      expect(off.record.artifact.commands[0]).toMatchObject({ status: "not_run" });
      const stated = await run(["review", "rm-session-record", "--store", store, "--cwd", tmp, "--review-record-id", "r-stated", "--review-command", "npm test", "--review-command-status", "passed", "--json"]);
      expect(stated.record.artifact.commands[0]).toMatchObject({ status: "passed" });
      expect(existsSync(path.join(tmp, "ran.txt"))).toBe(false);
      await run(["review", "rm-session-record", "--store", store, "--cwd", tmp, "--review-record-id", "r-on", "--review-command", "npm test", "--json"]);
      expect(existsSync(path.join(tmp, "ran.txt"))).toBe(true);
    } finally { await rm(tmp, { recursive: true, force: true }); }
  });

  it("DW-RUN-ALLOWLIST: anything off the allowlist is refused with a fixed message that names the class and never the command", async () => {
    const { allowedCommandArgv, refusalMessage } = await import("./delegated-work-command-runner.js" as string) as { allowedCommandArgv: (line: string, root: string) => unknown; refusalMessage: (commandClass: string) => string };
    const { tmp, store } = await fixture();
    try {
      const secret = "sk-live-SECRET123";
      for (const [line, commandClass] of [[`curl https://example.invalid/${secret}`, "program"], [`git status; echo ${secret}`, "shell-syntax"], [`git push origin ${secret}`, "git-subcommand"],
        [`git diff --output=/tmp/${secret}`, "git-option"], [`git apply /etc/${secret}`, "path-outside-sandbox"], ["npm test", "test-command"]] as const) {
        const record = await run(["review", "rm-session-record", "--store", store, "--cwd", tmp, "--review-command", line, "--json"]);
        const command = record.record.artifact.commands[0];
        // A refusal did not run: not_run, which does not block (W-011 keeps it from counting as passed).
        expect(command.status, line).toBe("not_run");
        expect(record.record.status, line).toBe("approved");
        expect(command.metadata).toMatchObject({ executed: false, refused: true, commandClass });
        expect(command.metadata.reason).toBe(refusalMessage(commandClass));
        expect(command.metadata.reason).not.toContain(secret);
      }
      expect(allowedCommandArgv("git merge --no-ff topic", tmp)).toEqual({ argv: ["git", "merge", "--no-ff", "topic"] });
    } finally { await rm(tmp, { recursive: true, force: true }); }
  });

  it("DW-RUN-BOUND: a command that outlives the time bound is stopped and recorded as failed", async () => {
    const { tmp, store } = await fixture();
    try {
      await writeFile(path.join(tmp, "package.json"), JSON.stringify({ scripts: { test: "node -e \"setTimeout(()=>{},60000)\"" } }));
      const record = await run(["review", "rm-session-record", "--store", store, "--cwd", tmp, "--review-command", "npm test", "--command-timeout-ms", "700", "--json"]);
      expect(record.record.artifact.commands[0]).toMatchObject({ status: "failed", metadata: { executed: true, timedOut: true } });
    } finally { await rm(tmp, { recursive: true, force: true }); }
  });

  it("DW-RUN-SANDBOX: a sandbox that cannot run commands refuses them instead of running on the host", async () => {
    const { tmp, store } = await fixture({ mode: "none" });
    try {
      const record = await run(["review", "rm-session-record", "--store", store, "--cwd", tmp, "--review-command", "git status", "--json"]);
      expect(record.record.artifact.commands[0]).toMatchObject({ status: "not_run", metadata: { executed: false, refused: true } });
      expect(record.record.status).toBe("approved");
      const merge = await run(["merge", "rm-session-record", "--store", store, "--cwd", tmp, "--merge-command", "git status", "--json"]);
      expect(merge.record.artifact.commands[0]).toMatchObject({ status: "not_run", metadata: { executed: false, refused: true } });
      expect(merge.record.status).toBe("merged");
    } finally { await rm(tmp, { recursive: true, force: true }); }
  });

  it("DW-RUN-SANDBOX-THROW: a sandbox that throws (network confinement refused) records not_run with the refusal, not failed", async () => {
    const { runRecordedCommands } = await import("./delegated-work-command-runner.js" as string) as { runRecordedCommands: (input: Record<string, unknown>) => Promise<any[]> };
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-dw-run-throw-"));
    try {
      spawnSync("git", ["init", "-q"], { cwd: tmp });
      const sandbox = { mode: "local", run: async () => { throw new Error("Sandbox network confinement refused: no user namespaces"); } };
      const [outcome] = await runRecordedCommands({ cwd: tmp, commands: ["git status"], sandbox, gitConfinement: PASSTHROUGH });
      expect(outcome).toMatchObject({ cmd: "git status", status: "not_run", metadata: { executed: false, refused: true } });
      expect(outcome.metadata.reason).toContain("Sandbox network confinement refused");
      expect(outcome.exitCode).toBeUndefined();
    } finally { await rm(tmp, { recursive: true, force: true }); }
  });

  it("DW-RUN-GIT-HARDENED: allowlisted git runs with the capture's safe config before the subcommand, its safe env, and no external diff or textconv", async () => {
    const { runRecordedCommands } = await import("./delegated-work-command-runner.js" as string) as { runRecordedCommands: (input: Record<string, unknown>) => Promise<any[]> };
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-dw-run-argv-"));
    try {
      spawnSync("git", ["init", "-q"], { cwd: tmp });
      const calls: { command: string; args: string[]; env?: Record<string, string> }[] = [];
      const sandbox = { mode: "local", run: async (command: { command: string; args: string[]; env?: Record<string, string> }) => {
        calls.push(command);
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      } };
      const outcomes = await runRecordedCommands({ cwd: tmp, commands: ["git status", "git diff", "git merge --no-edit topic"], sandbox, gitConfinement: PASSTHROUGH });
      expect(outcomes.map((outcome) => outcome.status)).toEqual(["passed", "passed", "passed"]);
      for (const [index, sub] of ["status", "diff", "merge"].entries()) {
        const { command, args, env } = calls[index]!;
        expect(command).toBe("git");
        const at = args.indexOf(sub);
        const before = args.slice(0, at);
        for (const setting of ["core.fsmonitor=false", "diff.external=", "core.hooksPath=/dev/null", "protocol.ext.allow=never", "protocol.allow=never", "diff.submodule=short", "commit.gpgSign=false"]) {
          expect(before[before.indexOf(setting) - 1], `${sub}: -c ${setting}`).toBe("-c");
        }
        expect(env).toMatchObject({ GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" });
      }
      expect(calls[1]!.args.slice(calls[1]!.args.indexOf("diff"))).toEqual(expect.arrayContaining(["--no-ext-diff", "--no-textconv"]));
      expect(calls[0]!.args.at(-1)).toBe("--ignore-submodules=all");
      expect(calls[2]!.args.slice(calls[2]!.args.indexOf("merge"))).toEqual(expect.arrayContaining(["--no-edit", "topic"]));
    } finally { await rm(tmp, { recursive: true, force: true }); }
  });

  it.runIf(GIT_CONFINED)("DW-RUN-GIT-WORKER-CONFIG: a worker-set core.fsmonitor, diff.external, filter or merge driver and merge hooks do not run when review and merge run git", async () => {
    const { tmp, store } = await fixture();
    try {
      const git = (...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: tmp, encoding: "utf8" });
      git("init", "-q");
      await writeFile(path.join(tmp, "f.txt"), "base\n");
      git("add", "f.txt"); git("commit", "-qm", "base"); git("branch", "topic");
      await writeFile(path.join(tmp, "f.txt"), "base\nmain\n"); git("commit", "-qam", "main");
      git("checkout", "-q", "topic"); await writeFile(path.join(tmp, "g.txt"), "topic\n"); git("add", "g.txt"); git("commit", "-qm", "topic"); git("checkout", "-q", "-");
      const marker = path.join(tmp, "worker-program-ran.log");
      const program = path.join(tmp, "worker-program.sh");
      await writeFile(program, `#!/bin/sh\necho "$0" >> '${marker}'\nexit 0\n`, { mode: 0o755 });
      for (const [key, value] of [["core.fsmonitor", program], ["diff.external", program], ["filter.w.clean", program], ["merge.w.driver", program], ["user.name", "t"], ["user.email", "t@example.invalid"]]) {
        spawnSync("git", ["config", key!, value!], { cwd: tmp });
      }
      await mkdir(path.join(tmp, ".git", "info"), { recursive: true });
      await writeFile(path.join(tmp, ".git", "info", "attributes"), "* filter=w merge=w\n");
      for (const hook of ["post-merge", "pre-merge-commit", "prepare-commit-msg", "commit-msg"]) {
        await mkdir(path.join(tmp, ".git", "hooks"), { recursive: true });
        await writeFile(path.join(tmp, ".git", "hooks", hook), `#!/bin/sh\necho hook >> '${marker}'\nexit 0\n`, { mode: 0o755 });
      }
      // From here on the test runs no git of its own: the worker's settings would run the program.
      const review = await run(["review", "rm-session-record", "--store", store, "--cwd", tmp, "--review-record-id", "r-cfg", "--review-command", "git status", "--review-command", "git diff", "--json"]);
      // Since the r3 config allowlist, a repository config that sets core.fsmonitor refuses every git before it runs.
      for (const command of review.record.artifact.commands) expect(command.metadata.reason, command.cmd).toContain("config sets core.fsmonitor");
      expect(review.record.artifact.commands.map((command: any) => command.metadata.executed)).toEqual([false, false]);
      const merge = await run(["merge", "rm-session-record", "--store", store, "--cwd", tmp, "--merge-record-id", "m-cfg", "--merge-command", "git merge --no-edit topic", "--json"]);
      expect(merge.record.artifact.commands[0]).toMatchObject({ status: "not_run", metadata: { executed: false, refused: true } });
      expect(existsSync(marker) ? await readFile(marker, "utf8") : "").toBe("");
    } finally { await rm(tmp, { recursive: true, force: true }); }
  });

  it("DW-RUN-OPTION-VALUES: option values, unique long-option prefixes and attached short values are checked like paths and forbidden names", async () => {
    const { allowedCommandArgv } = await import("./delegated-work-command-runner.js" as string) as { allowedCommandArgv: (line: string, root: string) => unknown };
    const root = tmpdir();
    for (const [line, refused] of [
      ["git apply --unsafe --dir=/home/u x.patch", "git-option"],
      ["git apply --unsafe-paths x.patch", "git-option"],
      ["git apply --build-fake-ancestor=/abs/outside.idx x.patch", "git-option"],
      ["git apply --build=/abs/outside.idx x.patch", "git-option"],
      ["git merge --file=/home/u/.ssh/id_rsa topic", "git-option"],
      ["git merge --fi=notes topic", "git-option"],
      ["git merge -F/home/u/.ssh/id_rsa topic", "git-option"],
      ["git merge -F msg topic", "git-option"],
      ["git merge -S topic", "git-option"],
      ["git merge --gpg topic", "git-option"],
      ["git diff --out=report.txt", "git-option"],
      ["git diff --ext", "git-option"],
      ["git status --ignore-submodules=none", "git-option"],
      ["git apply --include=../outside x.patch", "path-outside-sandbox"],
      ["git apply --exclude=/etc/passwd x.patch", "path-outside-sandbox"],
      ["git diff -O/tmp/order", "git-option"]
    ] as const) {
      expect(allowedCommandArgv(line, root), line).toEqual({ refused });
    }
    expect(allowedCommandArgv("git diff --text --stat", root)).toEqual({ argv: ["git", "diff", "--text", "--stat"] });
    expect(allowedCommandArgv("git apply --include=src/a.ts x.patch", root)).toEqual({ argv: ["git", "apply", "--include=src/a.ts", "x.patch"] });
  });

  it("DW-RUN-ALLOWED-FORMS: the documented option forms of each subcommand pass the allowlist", async () => {
    const { allowedCommandArgv } = await import("./delegated-work-command-runner.js" as string) as { allowedCommandArgv: (line: string, root: string) => unknown };
    const root = tmpdir();
    for (const line of ["git status", "git status --short --branch", "git status --porcelain=v2 -z", "git status -uno", "git status --untracked-files=all src",
      "git diff", "git diff --cached --stat", "git diff --name-only HEAD", "git diff -U5 --diff-filter=AM -- src/a.ts", "git diff --exit-code --quiet",
      "git apply --check x.patch", "git apply --index --3way x.patch", "git apply -p1 --whitespace=fix x.patch", "git apply -R --include=src/a.ts x.patch",
      "git merge --no-edit topic", "git merge --no-ff topic", "git merge --ff-only topic", "git merge --squash topic", "git merge --no-commit topic", "git merge -m 'merge topic' topic"]) {
      expect(allowedCommandArgv(line, root), line).toHaveProperty("argv");
    }
  });

  it.runIf(GIT_CONFINED)("DW-RUN-LINKED-WORKTREE: a worker in a linked git worktree made elsewhere (its git and common directory outside its root) refuses git commands; git would write that repository", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-dw-run-linked-"));
    const wt = `${tmp}-wt`;
    try {
      const git = (cwd: string, ...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8" });
      git(tmp, "init", "-q");
      await writeFile(path.join(tmp, "f.txt"), "base\n");
      git(tmp, "add", "f.txt"); git(tmp, "commit", "-qm", "base");
      git(tmp, "worktree", "add", "-q", "-b", "wt-branch", wt);
      await writeFile(path.join(wt, "f.txt"), "base\nwt\n");
      const store = path.join(tmp, "dw.json");
      const session = createDelegatedWorkSession({
        sessionId: "lw-session", createdAt: "2026-06-06T10:00:00.000Z", updatedAt: "2026-06-06T10:01:00.000Z", status: "succeeded",
        objective: "Review a worker.", worker: { id: "agent:w", kind: "agent", agentId: "w" }, integrator: { id: "agent:i", kind: "agent", agentId: "i" },
        sandbox: { mode: "local", root: wt, network: "full" }
      } as never);
      await new FileOmegaDelegatedWorkArtifactStore(store).save({ id: "lw-session-record", artifact: session, source: "test", tags: ["session"] });
      const review = await run(["review", "lw-session-record", "--store", store, "--review-command", "git status", "--review-command", "git diff --stat", "--json"]);
      expect(review.record.artifact.commands.map((command: any) => [command.status, command.metadata.executed, command.metadata.refused])).toEqual([["not_run", false, true], ["not_run", false, true]]);
      expect(review.record.artifact.commands[0].metadata.reason).toContain("common directory");
    } finally { await rm(tmp, { recursive: true, force: true }); await rm(wt, { recursive: true, force: true }); }
  });

  it("DW-RUN-NO-ROOT: a session with no sandbox and no --cwd is refused (not_run), never run in the current directory; with --cwd it runs there", async () => {
    const { tmp, store } = await fixture(null);
    try {
      const refused = await run(["review", "rm-session-record", "--store", store, "--review-record-id", "r-noroot", "--review-command", "git status", "--json"]);
      expect(refused.record.artifact.commands[0]).toMatchObject({ status: "not_run", metadata: { executed: false, refused: true } });
      expect(refused.record.artifact.commands[0].metadata.reason).toContain("--cwd");
      await writeFile(path.join(tmp, "package.json"), JSON.stringify({ scripts: { test: `node -e "require('fs').writeFileSync('ran.txt','x')"` } }));
      const atCwd = await run(["review", "rm-session-record", "--store", store, "--cwd", tmp, "--review-record-id", "r-cwd", "--review-command", "npm test", "--json"]);
      const command = atCwd.record.artifact.commands[0];
      // No session sandbox means network "none"; a host that cannot confine the network refuses instead of running.
      if (command.metadata.executed === true) expect(existsSync(path.join(tmp, "ran.txt"))).toBe(true);
      else expect(command).toMatchObject({ status: "not_run", metadata: { refused: true } });
    } finally { await rm(tmp, { recursive: true, force: true }); }
  });

  it("DW-RUN-WORKER-ROOT: a session from delegated-work run records the worker's directory as its sandbox root", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-dw-run-root-"));
    try {
      await run(["run", "--command", process.execPath, "--arg", "-e", "--arg", "0", "--task", "noop", "--cwd", tmp, "--record-id", "root-session",
        "--store", path.join(tmp, "dw.json"), "--subagent-session-store", path.join(tmp, "s.json"), "--json"]);
      const stored = new FileOmegaDelegatedWorkArtifactStore(path.join(tmp, "dw.json"));
      const record = await stored.get("root-session");
      expect((record?.artifact as any).sandbox).toEqual({ mode: "local", root: path.resolve(tmp) });
    } finally { await rm(tmp, { recursive: true, force: true }); }
  }, 30_000);
});

describe("delegated-work run --capture-patch outside a git work tree", () => {
  const worker = (script: string) => ["--command", process.execPath, "--arg", "-e", "--arg", script];

  it("DW-SNAPSHOT-CAPTURE: with --patch-base the patch record is produced by snapshot diff, binaries listed not inlined, snapshot removed", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-dw-snapshot-capture-"));
    try {
      await writeFile(path.join(tmp, "keep.txt"), "a\nb\nc\n");
      await writeFile(path.join(tmp, "gone.txt"), "bye\n");
      const result = await run(["run", ...worker(
        "const fs=require('fs');fs.writeFileSync('keep.txt','a\\nB\\nc\\nd\\n');fs.unlinkSync('gone.txt');fs.writeFileSync('new.txt','hello\\n');fs.writeFileSync('blob.bin',Buffer.from([0,1,2,3]))"),
        "--task", "edit files", "--cwd", tmp, "--capture-patch", "--patch-base", "initial-drop", "--store", path.join(tmp, "dw.json"),
        "--subagent-session-store", path.join(tmp, "s.json"), "--json"]);
      expect(JSON.stringify(result)).not.toContain("Not a git work tree");
      const records = JSON.parse(await readFile(path.join(tmp, "dw.json"), "utf8"));
      const capture = JSON.stringify(records);
      expect(capture).toContain("file-snapshot");
      expect(capture).toContain("snapshot:initial-drop");
      expect(capture).toContain("keep.txt");
      expect(capture).toContain("gone.txt");
      expect(capture).toContain("new.txt");
      expect(capture).toContain("blob.bin");
      expect(capture).toContain("+B");
      expect(capture).not.toContain("\\u0000");
      const left = existsSync(path.join(tmp, ".omega", "patch-snapshots")) ? await readdir(path.join(tmp, ".omega", "patch-snapshots")) : [];
      expect(left).toEqual([]);
    } finally { await rm(tmp, { recursive: true, force: true }); }
  }, 30_000);

  it("DW-SNAPSHOT-OUTSIDE-ROOT: the baseline copy is not under the worker's directory, so a worker that removes .omega or rewrites every file still gets its change captured", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-dw-snapshot-outside-"));
    try {
      await writeFile(path.join(tmp, "keep.txt"), "a\nb\n");
      await run(["run", ...worker(
        "const fs=require('fs');fs.writeFileSync('saw.txt',String(fs.existsSync('.omega/patch-snapshots')));fs.rmSync('.omega',{recursive:true,force:true});fs.writeFileSync('keep.txt','a\\nB\\n')"),
        "--task", "edit files", "--cwd", tmp, "--capture-patch", "--patch-base", "outside", "--store", path.join(tmp, "dw.json"),
        "--subagent-session-store", path.join(tmp, "s.json"), "--json"]);
      const capture = await readFile(path.join(tmp, "dw.json"), "utf8");
      expect(capture).toContain("file-snapshot");
      expect(capture).toContain("+B");
      expect(capture).toContain("+false");
    } finally { await rm(tmp, { recursive: true, force: true }); }
  }, 30_000);

  it("DW-SNAPSHOT-NO-BASE: without --patch-base and without git, capture still refuses clearly", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-dw-snapshot-nobase-"));
    try {
      await mkdir(tmp, { recursive: true });
      const { delegatedWork } = await import("./index.js");
      await expect(delegatedWork(["run", ...worker("0"), "--task", "x", "--cwd", tmp, "--capture-patch", "--store", path.join(tmp, "dw.json"),
        "--subagent-session-store", path.join(tmp, "s.json"), "--json"])).rejects.toThrow(/Not a git work tree/);
    } finally { await rm(tmp, { recursive: true, force: true }); }
  }, 30_000);
});

/**
 * Where no kernel confinement holds (Linux, the rig, until fi-sandbox's Linux mount-namespace confinement lands), the
 * review and merge git each case above records is refused before any git runs: not_run, with the confinement reason,
 * and the repository does not change.
 */
describe.skipIf(GIT_CONFINED)("delegated-work review and merge commands run by default: refused where no kernel confinement holds", { timeout: 120_000 }, () => {
  it("DW-RUN-REFUSED-UNCONFINED: every case's recorded git is refused (not_run) with the kernel-confinement reason, and HEAD does not move", async () => {
    const cases: Record<string, readonly (readonly ["review" | "merge", string])[]> = {
      "DW-RUN-DEFAULT": [["review", "git status"], ["review", "git apply missing.patch"]],
      "DW-RUN-MERGE": [["merge", "git diff"], ["merge", "git apply missing.patch"]],
      "DW-RUN-GIT-WORKER-CONFIG": [["review", "git status"], ["review", "git diff"], ["merge", "git merge --no-edit topic"]],
      "DW-RUN-LINKED-WORKTREE": [["review", "git status"], ["review", "git diff --stat"]]
    };
    const { tmp, store } = await fixture();
    try {
      const sh = (...args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: tmp, encoding: "utf8" });
      sh("init", "-q"); await writeFile(path.join(tmp, "f.txt"), "base\n"); sh("add", "f.txt"); sh("commit", "-qm", "base");
      const head = sh("rev-parse", "HEAD").stdout.trim();
      for (const [name, lines] of Object.entries(cases)) {
        for (const [verb, line] of lines) {
          const label = `${name}: ${line}`;
          const recorded = await run([verb, "rm-session-record", "--store", store, "--cwd", tmp, `--${verb}-command`, line, "--json"]);
          const command = recorded.record.artifact.commands[0];
          expect(command, label).toMatchObject({ cmd: line, status: "not_run", metadata: { executed: false, refused: true } });
          expect(command.metadata.reason, label).toContain("kernel confinement for review and merge git cannot be held on this host");
          if (process.platform === "linux") expect(command.metadata.reason, label).toContain("fi-sandbox's Linux mount-namespace confinement (in progress)");
          expect(command.metadata.confinement, label).toBeUndefined();
        }
      }
      expect(sh("rev-parse", "HEAD").stdout.trim()).toBe(head);
    } finally { await rm(tmp, { recursive: true, force: true }); }
  });
});
