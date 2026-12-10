import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LocalSandbox } from "@omega/core";
import { loadTerminalBenchTask } from "./terminal-bench.js";
import {
  captureTerminalBenchWorkspaceFingerprint,
  evaluateTerminalBenchWorkspaceFreshness,
  probeTerminalBenchPreSolvedWorkspace,
  summarizeTerminalBenchWorkspaceFreshness,
  type TerminalBenchPreSolveProbe
} from "./workspace-freshness.js";
import type { TerminalBenchWorkspaceSnapshot } from "./types.js";

const snapshot = (fingerprint: string): TerminalBenchWorkspaceSnapshot =>
  ({ fingerprint, fileCount: 3 } as unknown as TerminalBenchWorkspaceSnapshot);

const notSolved: TerminalBenchPreSolveProbe = { status: "not_solved", exitCode: 1, timedOut: false };

async function createAnswerTaskDir(solved: boolean): Promise<string> {
  const taskDir = await mkdtemp(path.join(tmpdir(), "omega-freshness-task-"));
  await writeFile(
    path.join(taskDir, "task.yaml"),
    ["instruction: |-", "  Write omega into answer.txt.", "max_test_timeout_sec: 20"].join("\n"),
    "utf8"
  );
  await writeFile(
    path.join(taskDir, "run-tests.sh"),
    "#!/usr/bin/env bash\nset -euo pipefail\ntest \"$(cat answer.txt)\" = \"omega\"\n",
    { encoding: "utf8", mode: 0o755 }
  );
  if (solved) {
    await writeFile(path.join(taskDir, "answer.txt"), "omega\n", "utf8");
  }
  return taskDir;
}

describe("terminal-bench workspace freshness", () => {
  it("refuses credit when the validator already passed before the agent ran", () => {
    const freshness = evaluateTerminalBenchWorkspaceFreshness({
      preRun: snapshot("aaa"),
      postRun: snapshot("bbb"),
      preSolve: { status: "pre_solved", exitCode: 0, timedOut: false },
      toolCalls: 7,
      validationPassed: true
    });
    expect(freshness.status).toBe("workspace_not_fresh");
    expect(freshness.credited).toBe(false);
    expect(freshness.reasons[0]).toContain("pre-existed");
  });

  it("refuses credit for a pass inherited by an unchanged workspace", () => {
    const freshness = evaluateTerminalBenchWorkspaceFreshness({
      preRun: snapshot("same"),
      postRun: snapshot("same"),
      preSolve: notSolved,
      toolCalls: 0,
      validationPassed: true
    });
    expect(freshness.status).toBe("workspace_not_fresh");
    expect(freshness.credited).toBe(false);
    expect(freshness.workspaceMutated).toBe(false);
  });

  it("credits a pass when the workspace was not pre-solved and the agent changed it", () => {
    const freshness = evaluateTerminalBenchWorkspaceFreshness({
      preRun: snapshot("before"),
      postRun: snapshot("after"),
      preSolve: notSolved,
      toolCalls: 4,
      validationPassed: true
    });
    expect(freshness.status).toBe("fresh");
    expect(freshness.credited).toBe(true);
    expect(freshness.workspaceMutated).toBe(true);
    expect(summarizeTerminalBenchWorkspaceFreshness(freshness)).toMatchObject({
      status: "fresh",
      credited: true,
      preRunFingerprint: "before",
      postRunFingerprint: "after"
    });
  });

  it("does not refuse a failing run: an unchanged workspace that did not pass is still fresh", () => {
    const freshness = evaluateTerminalBenchWorkspaceFreshness({
      preRun: snapshot("same"),
      postRun: snapshot("same"),
      preSolve: notSolved,
      toolCalls: 0,
      validationPassed: false
    });
    expect(freshness.status).toBe("fresh");
    expect(freshness.credited).toBe(true);
  });

  it("reports unverified, and still credits, when nothing could be checked", () => {
    const freshness = evaluateTerminalBenchWorkspaceFreshness({
      preSolve: { status: "skipped", reason: "docker sandbox" },
      toolCalls: 2,
      validationPassed: true
    });
    expect(freshness.status).toBe("unverified");
    expect(freshness.credited).toBe(true);
    expect(freshness.reasons.join(" ")).toContain("unverified");
  });

  it("names a skipped probe when only the fingerprint carried the verdict", () => {
    const freshness = evaluateTerminalBenchWorkspaceFreshness({
      preRun: snapshot("before"),
      postRun: snapshot("after"),
      preSolve: { status: "skipped", reason: "docker sandbox" },
      toolCalls: 2,
      validationPassed: true
    });
    expect(freshness.status).toBe("fresh");
    expect(freshness.reasons.join(" ")).toContain("Pre-solve probe skipped");
  });

  it("detects a pre-solved task directory without touching the real workspace", async () => {
    const taskDir = await createAnswerTaskDir(true);
    try {
      const task = await loadTerminalBenchTask(taskDir);
      const before = await readdir(taskDir);
      const probe = await probeTerminalBenchPreSolvedWorkspace(task);
      expect(probe.status).toBe("pre_solved");
      expect(probe.exitCode).toBe(0);
      // The probe grades a staging copy: the task directory is untouched.
      expect(await readdir(taskDir)).toEqual(before);
    } finally {
      await rm(taskDir, { recursive: true, force: true });
    }
  });

  it("reports not_solved for a task directory that does not hold the answer", async () => {
    const taskDir = await createAnswerTaskDir(false);
    try {
      const probe = await probeTerminalBenchPreSolvedWorkspace(await loadTerminalBenchTask(taskDir));
      expect(probe.status).toBe("not_solved");
      expect(probe.exitCode).not.toBe(0);
    } finally {
      await rm(taskDir, { recursive: true, force: true });
    }
  });

  it("skips rather than guesses when the run does not use the local filesystem", async () => {
    const taskDir = await createAnswerTaskDir(true);
    try {
      const probe = await probeTerminalBenchPreSolvedWorkspace(await loadTerminalBenchTask(taskDir), {
        sandboxMode: "docker"
      });
      expect(probe.status).toBe("skipped");
      expect(probe.reason).toContain("docker");
    } finally {
      await rm(taskDir, { recursive: true, force: true });
    }
  });

  it("fingerprints a workspace and moves the fingerprint when a file changes", async () => {
    const taskDir = await createAnswerTaskDir(false);
    try {
      const task = await loadTerminalBenchTask(taskDir);
      const sandbox = new LocalSandbox({ mode: "local", root: taskDir });
      const before = await captureTerminalBenchWorkspaceFingerprint(task, sandbox);
      await writeFile(path.join(taskDir, "answer.txt"), "omega\n", "utf8");
      const after = await captureTerminalBenchWorkspaceFingerprint(task, sandbox);
      expect(before?.fingerprint).toBeDefined();
      expect(after?.fingerprint).toBeDefined();
      expect(before?.fingerprint).not.toBe(after?.fingerprint);
    } finally {
      await rm(taskDir, { recursive: true, force: true });
    }
  });
});
