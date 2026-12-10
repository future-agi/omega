import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runContainer, type RunContainerResult } from "./container-exec.js";
import { createContainerSandboxProvider, type ContainerSandboxProvider } from "./provider.js";
import type { SandboxExecResult, SandboxWorkspace } from "./types.js";

// Real public workspace/admission/exec paths; only the runtime CLI boundary is simulated.
// No container, image, network or subprocess is used by these tests.
vi.mock("./container-exec.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./container-exec.js")>(),
  runContainer: vi.fn(),
  // The daemon-mode probe added in cd25b6cc4b83b/e8a239d9c7af3 is simulated so the host daemon (rootless/userns-remap) cannot change these permission-hint cases; daemon-user-mode.test.ts covers those modes.
  readContainerDaemonUserMode: vi.fn(async () => "default" as const),
  removeWorkspaceContainers: vi.fn(async () => undefined)
}));

const hint = 'For workspace or mount permissions, set container.user: "UID:GID" in the harness config (user: "UID:GID" for createContainerSandboxProvider) to a user with write access. 0:0 runs as ROOT and is not recommended.';
const run = vi.mocked(runContainer);
const input = { command: "sh", args: ["-c", "printf result > result.txt"] };

function outcome(stderr: string, overrides: Partial<RunContainerResult> = {}): RunContainerResult {
  return Object.freeze({
    exitCode: 7, stdout: "before failure\n", stderr, timedOut: false, truncated: false,
    stdoutBytes: 15, stderrBytes: Buffer.byteLength(stderr), spawnFailed: false,
    // This is a simulated CLI result, not an OCI lifecycle observation.
    runtimeInvoked: false, ...overrides
  });
}

describe.skipIf(process.platform === "win32")("container workspace command permission diagnostic", () => {
  let baseDir: string;
  let provider: ContainerSandboxProvider;
  let workspace: SandboxWorkspace;

  beforeEach(async () => {
    run.mockReset();
    baseDir = await realpath(await mkdtemp(path.join(os.tmpdir(), "omega-permission-hint-")));
    provider = createContainerSandboxProvider({ baseDir, image: "fixture:not-started" });
    workspace = await provider.createWorkspace();
  });

  afterEach(async () => {
    try {
      if (workspace !== undefined) await provider.destroyWorkspace(workspace);
    } finally {
      if (baseDir !== undefined) await rm(baseDir, { recursive: true, force: true });
    }
  });

  function assertUnchangedOutcome(result: SandboxExecResult, raw: RunContainerResult): void {
    expect(result).toMatchObject({
      exitCode: raw.exitCode, stdout: raw.stdout, timedOut: raw.timedOut, truncated: raw.truncated,
      evidence: {
        command: [input.command, ...input.args], cwd: "/workspace", exitCode: raw.exitCode,
        metadata: { timedOut: raw.timedOut, truncated: raw.truncated,
          stdoutBytes: raw.stdoutBytes, stderrBytes: raw.stderrBytes, image: "fixture:not-started", network: "none" }
      }
    });
    expect(result.durationMs).toBe(result.evidence.durationMs);
    expect(result.signal).toBe(raw.signal);
    expect(result.cancelled).toBe(raw.cancelled);
    expect(result.ociLifecycle).toBeUndefined();
    expect(run).toHaveBeenCalledTimes(1);
    const args = run.mock.calls[0]![0].args;
    expect(args.slice(args.indexOf("-v"), args.indexOf("-v") + 4)).toEqual([
      "-v", `${workspace.rootDir}:/workspace`, "-w", "/workspace"
    ]);
    expect(args.slice(args.indexOf("--cap-drop"), args.indexOf("--cap-drop") + 2)).toEqual(["--cap-drop", "ALL"]);
    expect(args.slice(args.indexOf("--security-opt"), args.indexOf("--security-opt") + 2)).toEqual([
      "--security-opt", "no-new-privileges"
    ]);
    expect(args).toContain("--read-only");
    const user = provider.isolationPolicy.user;
    if (user === undefined) expect(args).not.toContain("--user");
    else expect(args.slice(args.indexOf("--user"), args.indexOf("--user") + 2)).toEqual(["--user", user]);
    expect(args.slice(-4)).toEqual(["fixture:not-started", input.command, ...input.args]);
  }

  it.each(["Permission denied", "EACCES", "EPERM"])("appends one hint to the reported %s without throwing or changing the command outcome", async (denial) => {
    const detail = `sh: cannot create result.txt: ${denial}\n`;
    const raw = outcome(detail);
    run.mockResolvedValueOnce(raw);
    const result = await provider.exec(workspace, input);
    expect(result.stderr).toBe(`${detail}\n${hint}`);
    expect(result.stderr.split("container.user")).toHaveLength(2);
    assertUnchangedOutcome(result, raw);
    expect(raw).toEqual(outcome(detail));
  });

  it.each(["No space left on device", "Read-only file system", "command not found", "NOT_EACCES"])("keeps every stderr byte for %s", async (detail) => {
    const raw = outcome(`  ${detail}\n`, { truncated: true });
    run.mockResolvedValueOnce(raw);
    const result = await provider.exec(workspace, input);
    expect(result.stderr).toBe(raw.stderr);
    assertUnchangedOutcome(result, raw);
  });

  it("does not append a hint to a successful result containing permission words", async () => {
    const raw = outcome("Permission denied: quoted in a successful diagnostic\n", { exitCode: 0 });
    run.mockResolvedValueOnce(raw);
    const result = await provider.exec(workspace, input);
    expect(result.stderr).toBe(raw.stderr);
    assertUnchangedOutcome(result, raw);
  });

  it("preserves cancellation, signal, timeout and byte-count metadata", async () => {
    const raw = outcome("EPERM: open /workspace/result.txt\n", {
      exitCode: 143, signal: "SIGTERM", cancelled: true, timedOut: true, truncated: true
    });
    run.mockResolvedValueOnce(raw);
    const result = await provider.exec(workspace, input);
    expect(result.stderr).toBe(`${raw.stderr}\n${hint}`);
    assertUnchangedOutcome(result, raw);
    expect(result.evidence.metadata).toMatchObject({ signal: "SIGTERM", cancelled: true });
  });

  it("relays the startup hint exactly once while preserving the original detail and error code", async () => {
    const detail = 'Error response from daemon: chdir to cwd ("/workspace"): Permission denied';
    run.mockResolvedValueOnce(outcome(detail, { exitCode: 125 }));
    await expect(provider.exec(workspace, input)).rejects.toMatchObject({
      code: "container_start_failed", detail, message: `Container failed to start. ${detail} ${hint}`
    });
    expect(run).toHaveBeenCalledTimes(1);
  });
});
