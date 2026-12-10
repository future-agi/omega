import { execFileSync } from "node:child_process";
import { chmodSync, closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { RunOutput } from "@omega/core";
import {
  captureGitWorkingTreePatchInputs,
  codeWorkerPatchCaptureFromGitInputs,
  runGitCapture,
  type CodeWorkerPatchCaptureFromRunInput,
  type GitCommandCaptureResult,
  type GitWorkingTreePatchInputs
} from "./code-worker-patch-capture-persistence.js";

// Typed loosely so the limits these tests pass are plain values on every arm of the change.
const capture = captureGitWorkingTreePatchInputs as unknown as (
  cwd: string,
  base: string | undefined,
  maxUntracked: number,
  limits?: Readonly<Record<string, number>>
) => Promise<GitWorkingTreePatchInputs>;
const runGit = runGitCapture as unknown as (
  cwd: string,
  gitArgs: readonly string[],
  options?: Readonly<Record<string, number>>
) => Promise<GitCommandCaptureResult & { readonly timedOut?: boolean }>;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" }).trim();

interface Fixture {
  readonly dir: string;
  readonly tools: string;
  /** A shell script that touches `<tools>/<name>.hit` and then runs `then`. */
  script(name: string, then: string): string;
  hit(name: string): boolean;
  cleanup(): void;
}

function fixture(): Fixture {
  const root = mkdtempSync(path.join(tmpdir(), "omega-patch-hardening-"));
  const dir = path.join(root, "repo");
  const tools = path.join(root, "tools");
  mkdirSync(dir);
  mkdirSync(tools);
  git(dir, "init", "-q");
  writeFileSync(path.join(dir, "a.txt"), "one\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "first");
  return {
    dir,
    tools,
    script(name, then) {
      const file = path.join(tools, `${name}.sh`);
      writeFileSync(file, `#!/bin/sh\ntouch "${path.join(tools, `${name}.hit`)}"\n${then}\n`);
      chmodSync(file, 0o755);
      return file;
    },
    hit: (name) => existsSync(path.join(tools, `${name}.hit`)),
    cleanup: () => rmSync(root, { recursive: true, force: true })
  };
}

/** A tracked change of the same size (so git compares content, not just stat) and one untracked file. */
function dirty(dir: string): void {
  writeFileSync(path.join(dir, "a.txt"), "two\n");
  writeFileSync(path.join(dir, "u.txt"), "new\n");
}

const posixOnly = process.platform === "win32";

describe.skipIf(posixOnly)("patch capture runs no program the worker's repository configures", () => {
  it("ignores diff.external in the repository's config", async () => {
    const f = fixture();
    try {
      git(f.dir, "config", "diff.external", f.script("external", "exit 0"));
      dirty(f.dir);
      const inputs = await capture(f.dir, undefined, 10);
      expect(f.hit("external")).toBe(false);
      expect(inputs.diffText).toContain("+two");
      expect(inputs.diffText).toContain("+new");
    } finally { f.cleanup(); }
  });

  it("ignores core.fsmonitor in the repository's config", async () => {
    const f = fixture();
    try {
      git(f.dir, "config", "core.fsmonitor", f.script("fsmonitor", "exit 1"));
      dirty(f.dir);
      await capture(f.dir, undefined, 10);
      expect(f.hit("fsmonitor")).toBe(false);
    } finally { f.cleanup(); }
  });

  it("clears a filter driver's clean command from the repository's config", async () => {
    const f = fixture();
    try {
      git(f.dir, "config", "filter.x.clean", f.script("clean", "exec cat"));
      writeFileSync(path.join(f.dir, ".git", "info", "attributes"), "* filter=x\n");
      dirty(f.dir);
      const inputs = await capture(f.dir, undefined, 10);
      expect(f.hit("clean")).toBe(false);
      expect(inputs.diffText).toContain("+two");
    } finally { f.cleanup(); }
  });

  it("ignores a textconv driver from the repository's config", async () => {
    const f = fixture();
    try {
      git(f.dir, "config", "diff.d.textconv", f.script("textconv", 'cat "$1"'));
      writeFileSync(path.join(f.dir, ".git", "info", "attributes"), "* diff=d\n");
      dirty(f.dir);
      const inputs = await capture(f.dir, undefined, 10);
      expect(f.hit("textconv")).toBe(false);
      expect(inputs.diffText).toContain("+two");
    } finally { f.cleanup(); }
  });

  it("ignores GIT_EXTERNAL_DIFF in the CLI's environment", async () => {
    const f = fixture();
    const before = process.env.GIT_EXTERNAL_DIFF;
    try {
      dirty(f.dir);
      process.env.GIT_EXTERNAL_DIFF = f.script("env-external", "exit 0");
      const inputs = await capture(f.dir, undefined, 10);
      expect(f.hit("env-external")).toBe(false);
      expect(inputs.diffText).toContain("+two");
    } finally {
      if (before === undefined) delete process.env.GIT_EXTERNAL_DIFF;
      else process.env.GIT_EXTERNAL_DIFF = before;
      f.cleanup();
    }
  });

  it("refuses a filter driver whose name holds '=' (git -c cannot switch it off)", async () => {
    const f = fixture();
    try {
      git(f.dir, "config", "filter.a=b.clean", f.script("eq-clean", "exec cat"));
      writeFileSync(path.join(f.dir, ".git", "info", "attributes"), "* filter=a=b\n");
      dirty(f.dir);
      await expect(capture(f.dir, undefined, 10)).rejects.toThrow(/filter driver that patch capture cannot switch off/u);
      expect(f.hit("eq-clean")).toBe(false);
    } finally { f.cleanup(); }
  });

  it("ignores a clean filter that a staged nested repository's own config sets", async () => {
    const f = fixture();
    try {
      const nested = path.join(f.dir, "sub");
      mkdirSync(nested);
      git(nested, "init", "-q");
      writeFileSync(path.join(nested, "z.txt"), "z\n");
      git(nested, "add", ".");
      git(nested, "commit", "-qm", "nested");
      // The worker controls the index: staging the nested repository records it as a gitlink (a submodule).
      git(f.dir, "-c", "advice.addEmbeddedRepo=false", "add", "sub");
      git(nested, "config", "filter.evil.clean", f.script("sub-clean", "exec cat"));
      writeFileSync(path.join(nested, ".git", "info", "attributes"), "* filter=evil\n");
      // Same size, so git compares the nested file's content (through its filter) to tell whether the submodule is dirty.
      writeFileSync(path.join(nested, "z.txt"), "y\n");
      writeFileSync(path.join(f.dir, "a.txt"), "two\n");
      const inputs = await capture(f.dir, undefined, 10);
      expect(f.hit("sub-clean")).toBe(false);
      expect(inputs.statusPorcelain).toContain("A  sub");
      expect(inputs.diffText).toContain("+two");
    } finally { f.cleanup(); }
  });

  it("fetches no missing object from a promisor remote the repository's config names (its uploadpack never runs)", async () => {
    const f = fixture();
    try {
      const blob = git(f.dir, "rev-parse", "HEAD:a.txt");
      promisorRemote(f);
      // Setup is done: from here only the capture can start a lazy fetch of the deleted blob.
      rmSync(path.join(f.dir, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
      writeFileSync(path.join(f.dir, "a.txt"), "two\n");
      expect(f.hit("uploadpack")).toBe(false);
      // The diff needs the deleted blob, so the capture fails instead of fetching it.
      await expect(capture(f.dir, undefined, 10)).rejects.toThrow();
      expect(f.hit("uploadpack")).toBe(false);
    } finally { f.cleanup(); }
  });

  it("fetches no missing commit a --patch-base names from a promisor remote", async () => {
    const f = fixture();
    try {
      promisorRemote(f);
      expect(f.hit("uploadpack")).toBe(false);
      await expect(capture(f.dir, "1".repeat(40), 10)).rejects.toThrow(/does not name a commit/u);
      expect(f.hit("uploadpack")).toBe(false);
    } finally { f.cleanup(); }
  });

  it("runs git with every transport refused, even one the repository's config allows (protocol.file.allow)", async () => {
    const f = fixture();
    try {
      promisorRemote(f);
      git(f.dir, "config", "protocol.file.allow", "always");
      const result = await runGit(f.dir, ["ls-remote", "origin"]);
      expect(result.exitCode).not.toBe(0);
      expect(f.hit("uploadpack")).toBe(false);
    } finally { f.cleanup(); }
  });

  it("runs no diff command a staged nested repository's own config sets when the repository asks for inline submodule diffs", async () => {
    const f = fixture();
    try {
      const nested = stagedNestedRepo(f.dir);
      git(f.dir, "config", "diff.submodule", "diff");
      git(nested, "config", "diff.d.command", f.script("sub-diff", "exit 0"));
      writeFileSync(path.join(nested, ".git", "info", "attributes"), "* diff=d\n");
      writeFileSync(path.join(f.dir, "a.txt"), "two\n");
      const inputs = await capture(f.dir, undefined, 10);
      expect(f.hit("sub-diff")).toBe(false);
      expect(inputs.diffText).toMatch(/^\+Subproject commit [0-9a-f]{40,64}$/mu);
      expect(inputs.diffText).not.toContain("(diff failed)");
    } finally { f.cleanup(); }
  });

  it("records a staged submodule as its Subproject commit line, not '(diff failed)', when the repository asks for inline submodule diffs", async () => {
    const f = fixture();
    try {
      stagedNestedRepo(f.dir);
      git(f.dir, "config", "diff.submodule", "diff");
      writeFileSync(path.join(f.dir, "a.txt"), "two\n");
      const inputs = await capture(f.dir, undefined, 10);
      expect(inputs.diffText).toMatch(/^\+Subproject commit [0-9a-f]{40,64}$/mu);
      expect(inputs.diffText).not.toContain("(diff failed)");
      expect(inputs.diffText).toContain("+two");
    } finally { f.cleanup(); }
  });
});

/** Makes the fixture a partial clone whose promisor remote runs the `uploadpack` script on any fetch from it. */
function promisorRemote(f: Fixture): void {
  git(f.dir, "config", "core.repositoryformatversion", "1");
  git(f.dir, "config", "extensions.partialClone", "origin");
  git(f.dir, "config", "remote.origin.promisor", "true");
  git(f.dir, "config", "remote.origin.url", path.join(f.tools, "nowhere"));
  git(f.dir, "config", "remote.origin.uploadpack", f.script("uploadpack", "exit 1"));
}

/** A committed nested repository at `sub`, staged in the fixture as a gitlink (a new submodule); returns its path. */
function stagedNestedRepo(dir: string): string {
  const nested = path.join(dir, "sub");
  mkdirSync(nested);
  git(nested, "init", "-q");
  writeFileSync(path.join(nested, "z.txt"), "z\n");
  git(nested, "add", ".");
  git(nested, "commit", "-qm", "nested");
  git(dir, "-c", "advice.addEmbeddedRepo=false", "add", "sub");
  return nested;
}

describe.skipIf(posixOnly)("patch capture bounds time and memory across the whole capture", () => {
  it("kills a git command that runs past its time limit (a FIFO read) and settles without waiting for it", async () => {
    const f = fixture();
    const fifo = path.join(f.dir, "pipe");
    execFileSync("mkfifo", [fifo]);
    // Without a time limit git would wait for a writer forever; this late writer ends that wait so no git is left behind.
    const unblock = setTimeout(() => {
      try { closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK)); } catch { /* no reader left: git was killed */ }
    }, 3_000);
    try {
      const started = Date.now();
      const result = await runGit(f.dir, ["hash-object", "pipe"], { timeoutMs: 300 });
      expect(result.timedOut).toBe(true);
      expect(Date.now() - started).toBeLessThan(2_500);
    } finally {
      clearTimeout(unblock);
      f.cleanup();
    }
  }, 15_000);

  it("refuses when the capture's git output passes the byte budget in total, though each command fits", async () => {
    const f = fixture();
    try {
      const body = `${"x".repeat(49)}\n`.repeat(30);
      writeFileSync(path.join(f.dir, "u1.txt"), body);
      writeFileSync(path.join(f.dir, "u2.txt"), body);
      await expect(capture(f.dir, undefined, 10, { maxBytes: 2_500 })).rejects.toThrow(/git output is larger than 2500 bytes/u);
    } finally { f.cleanup(); }
  });

  it("refuses an untracked file whose diff is cut at the budget instead of recording the cut diff as whole", async () => {
    const f = fixture();
    try {
      writeFileSync(path.join(f.dir, "big.txt"), `${"y".repeat(99)}\n`.repeat(40));
      await expect(capture(f.dir, undefined, 10, { maxBytes: 2_500 })).rejects.toThrow(/git output is larger than 2500 bytes/u);
    } finally { f.cleanup(); }
  });

  it("stops the capture once its overall deadline has passed", async () => {
    const f = fixture();
    try {
      dirty(f.dir);
      await expect(capture(f.dir, undefined, 10, { deadlineMs: 0 })).rejects.toThrow(/did not finish in time/u);
    } finally { f.cleanup(); }
  });

  it("reads only regular files and links among untracked paths, and records the rest as omitted (a nested repository)", async () => {
    const f = fixture();
    try {
      const nested = path.join(f.dir, "sub");
      mkdirSync(nested);
      git(nested, "init", "-q");
      writeFileSync(path.join(nested, "z.txt"), "z\n");
      git(nested, "add", ".");
      git(nested, "commit", "-qm", "nested");
      writeFileSync(path.join(f.dir, "u.txt"), "new\n");
      const inputs = await capture(f.dir, undefined, 10);
      expect(inputs).toMatchObject({ omittedUntracked: ["sub/"] });
      expect(inputs.diffText).toContain("+new");
    } finally { f.cleanup(); }
  });
});

describe("the capture lists what it omitted", () => {
  it("puts untracked paths the capture did not read in the capture's metadata", () => {
    const run = {
      output: { id: "run-1", traceId: "trace-1" } as unknown as RunOutput,
      sandboxRoot: "/tmp/omega-workspace",
      task: "task",
      providerId: "provider-1"
    } as unknown as CodeWorkerPatchCaptureFromRunInput;
    const patchInputs = {
      statusPorcelain: "?? sub/\n",
      numstat: "",
      diffText: "",
      omittedUntracked: ["sub/"]
    } as GitWorkingTreePatchInputs;
    const result = codeWorkerPatchCaptureFromGitInputs([], run, patchInputs);
    expect(result.metadata).toMatchObject({ omittedUntracked: ["sub/"] });
  });
});
