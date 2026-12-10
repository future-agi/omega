// A SandboxProvider written from scratch: the skeleton for a backend of your own, such as a hosted
// sandbox service. A directory stands in for the remote workspace and a child process for the
// remote command. It passes every core case.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { SandboxError, runSandboxConformance } from "@omega/core";
import type {
  SandboxExecInput,
  SandboxExecResult,
  SandboxOutputObserver,
  SandboxProvider
} from "@omega/core";

const HOST_ENV = ["PATH"]; // (1)

/** A path inside the workspace, or a `path_escape` error. */
function inside(root: string, path: string): string {
  const target = resolve(root, path);
  const rel = relative(root, target);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new SandboxError("path_escape", `Path escapes the workspace: ${path}`);
  }
  return target;
}

export function createDirectorySandboxProvider(baseDir: string): SandboxProvider {
  return {
    kind: "directory",
    async createWorkspace(spec = {}) {
      const rootDir = await mkdtemp(join(baseDir, "ws-")); // (2)
      for (const [path, content] of Object.entries(spec.files ?? {})) {
        const target = inside(rootDir, path);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, content);
      }
      const createdAt = new Date().toISOString();
      return { id: randomUUID(), rootDir, providerId: "directory", createdAt };
    },
    async exec(workspace, input, onOutput) {
      const cwd = inside(workspace.rootDir, input.cwd ?? "."); // (3)
      const env: Record<string, string> = {};
      for (const name of [...HOST_ENV, ...(input.envPassthrough ?? [])]) {
        const value = process.env[name];
        if (value !== undefined) env[name] = value;
      }
      return run(input, cwd, { ...env, ...input.env }, onOutput); // (4)
    },
    async collectArtifacts(workspace, patterns, artifactFs) {
      const refs = [];
      for (const path of patterns) {
        const bytes = await readFile(inside(workspace.rootDir, path)); // (5)
        refs.push(await artifactFs.put(bytes, { kind: "file", label: path }));
      }
      return refs;
    },
    async destroyWorkspace(workspace) {
      await rm(workspace.rootDir, { recursive: true, force: true }); // (6)
    }
  };
}

/** Run one command with a byte cap on each stream and a timeout that kills its process group. */
function run(
  input: SandboxExecInput,
  cwd: string,
  env: Record<string, string>,
  onOutput?: SandboxOutputObserver
): Promise<SandboxExecResult> {
  const started = Date.now();
  const cap = input.maxOutputBytes ?? 1_000_000;
  const child = spawn(input.command, input.args ?? [], { cwd, env, detached: true });
  const kept = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
  const size = { stdout: 0, stderr: 0 };
  let truncated = false;
  let timedOut = false;
  for (const stream of ["stdout", "stderr"] as const) {
    child[stream].on("data", (chunk: Buffer) => {
      const room = cap - size[stream];
      if (chunk.length > room) truncated = true;
      if (room <= 0) return;
      const part = chunk.subarray(0, room);
      kept[stream].push(part);
      size[stream] += part.length;
      try {
        onOutput?.({ stream, data: part.toString("utf8") });
      } catch {
        // An observer never changes the result.
      }
    });
  }
  // A command that exits without reading its input closes the pipe; that is not a failure of the run.
  child.stdin.on("error", () => {});
  child.stdin.end(input.stdin ?? "");
  const timer = setTimeout(() => {
    timedOut = true;
    process.kill(-child.pid!, "SIGKILL"); // (1)
  }, input.timeoutMs ?? 30_000);
  return new Promise((done, fail) => {
    child.on("error", (error) => {
      clearTimeout(timer);
      fail(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      const durationMs = Date.now() - started;
      const exitCode = code ?? -1;
      done({
        exitCode,
        stdout: Buffer.concat(kept.stdout).toString("utf8"),
        stderr: Buffer.concat(kept.stderr).toString("utf8"),
        durationMs,
        timedOut,
        truncated,
        ...(signal ? { signal } : {}),
        evidence: { command: [input.command, ...(input.args ?? [])], cwd, exitCode, durationMs }
      });
    });
  });
}

export async function main() {
  const baseDir = await mkdtemp(join(tmpdir(), "omega-own-provider-"));
  try {
    const report = await runSandboxConformance(createDirectorySandboxProvider(baseDir), {
      label: "from scratch",
      timeoutKillMs: 1_000
    });
    const { provider: label, kind, passed, failed } = report;
    console.log(`${label} (${kind}): ${passed} passed, ${failed} failed`);
    return report;
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
