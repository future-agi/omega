// Docker plumbing for the Terminal-Bench 2.0 adapter.
//
// One concern: run `docker` as a child process with argv ARRAYS ONLY (never a shell string, so no
// interpolation surface), and provide the per-attempt sandbox seam. Every helper returns a captured
// result instead of throwing on non-zero exit, because the adapter decides what a failure means
// (a failed verifier is a scored fail, not an exception).
//
// Sandbox reuse: `tb2SandboxFor` returns @omega/bench's `TerminalBenchDockerExecSandbox` — it is
// exported from that package's root barrel (packages/bench/src/index.ts → docker-workspace.js) and
// already implements @omega/core's `Sandbox` (run = `docker exec`, file ops = docker exec cat/tee),
// preserving cwd across commands. We do NOT re-implement it here; when there is no container the seam
// falls back to a local sandbox rooted at the host scratch dir.

import { execFile } from "node:child_process";
import { TerminalBenchDockerExecSandbox } from "@omega/bench";
import { createSandbox, type Sandbox } from "@omega/core";
import type { AgentTaskInput } from "../../../agent/contract.js";

/** Container workdir TB2 images build to (`/app`); matches instruction paths like `/app/move.txt`. */
export const TB2_CONTAINER_WORKDIR = "/app";

const DOCKER_OUTPUT_MAX_BYTES = 64 * 1024 * 1024;

export interface DockerExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  /** True when the child was killed for exceeding its timeout (reward.txt will typically be absent). */
  readonly timedOut: boolean;
}

/** Run `docker <args>` with an argv array. Never throws; non-zero exit is a captured result. */
export function runDocker(args: readonly string[], timeoutMs: number): Promise<DockerExecResult> {
  return new Promise((resolve) => {
    execFile(
      "docker",
      [...args],
      // SIGKILL, not the default SIGTERM: `docker exec/run` forwards SIGTERM to the container process, which as PID 1
      // may ignore it, so the call would outlive its deadline and report success.
      { timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: DOCKER_OUTPUT_MAX_BYTES, encoding: "utf8" },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ exitCode: 0, stdout: stdout ?? "", stderr: stderr ?? "", timedOut: false });
          return;
        }
        const err = error as NodeJS.ErrnoException & { code?: number | string; killed?: boolean; signal?: string };
        const timedOut = err.killed === true || err.signal === "SIGTERM" || err.signal === "SIGKILL";
        const exitCode = typeof err.code === "number" ? err.code : 1;
        resolve({
          exitCode,
          stdout: stdout ?? "",
          stderr: stderr ?? String(err.message ?? ""),
          timedOut
        });
      }
    );
  });
}

/** `docker run -d --name <name> <image> sleep infinity` — starts a long-lived task container. */
export function dockerRunDetached(name: string, image: string, timeoutMs: number): Promise<DockerExecResult> {
  return runDocker(["run", "-d", "--name", name, image, "sleep", "infinity"], timeoutMs);
}

/** `docker cp <source> <dest>` — copy a host path into (or out of) a container. */
export function dockerCp(source: string, dest: string, timeoutMs: number): Promise<DockerExecResult> {
  return runDocker(["cp", source, dest], timeoutMs);
}

/** `docker exec <name> <argv...>` — run a command inside a running container. */
export function dockerExec(name: string, argv: readonly string[], timeoutMs: number): Promise<DockerExecResult> {
  return runDocker(["exec", name, ...argv], timeoutMs);
}

/** `docker rm -f <name>` — idempotent teardown; swallows every error (a missing container is fine). */
export async function dockerRemove(name: string): Promise<void> {
  try {
    await runDocker(["rm", "-f", name], 60_000);
  } catch {
    // idempotent by contract: cleanup must never throw
  }
}

/**
 * Make a docker-safe name fragment: lowercase, only `[a-z0-9_.-]`, no leading punctuation. Docker
 * requires container names to match `[a-zA-Z0-9][a-zA-Z0-9_.-]*`; we lowercase for stability.
 */
export function sanitizeDockerName(value: string): string {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[^a-z0-9]+$/, "");
  return cleaned || "task";
}

/**
 * The `CreateHarnessAgentOptions.sandboxFor` seam for TB2. When the attempt carries a
 * `tb2Container` in its metadata (set by the adapter's `prepare`), the whole toolkit operates
 * INSIDE that container via docker exec; otherwise the agent gets a local sandbox rooted at its
 * host scratch dir (used for trace/scratch files, never for grading).
 */
export function tb2SandboxFor(task: AgentTaskInput, workdir: string): Sandbox {
  const container = task.metadata?.["tb2Container"];
  if (typeof container === "string" && container !== "") {
    return new TerminalBenchDockerExecSandbox({
      containerName: container,
      initialCwd: TB2_CONTAINER_WORKDIR
    });
  }
  return createSandbox({ mode: "local", root: workdir, inheritEnv: true }); // benchmark runs keep the host environment
}
