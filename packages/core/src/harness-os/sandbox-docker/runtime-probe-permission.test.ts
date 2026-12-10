import { describe, expect, it } from "vitest";
import type { RunContainerResult } from "./container-exec.js";
import { mapRuntimeFailure, runtimeFailureError } from "./runtime-probe.js";
import { ContainerSandboxError } from "./types.js";

const hint = 'For workspace or mount permissions, set container.user: "UID:GID" in the harness config (user: "UID:GID" for createContainerSandboxProvider) to a user with write access. 0:0 runs as ROOT and is not recommended.';

function outcome(stderr: string, overrides: Partial<RunContainerResult> = {}): RunContainerResult {
  return Object.freeze({
    exitCode: 125, stdout: "", stderr, timedOut: false, truncated: false,
    stdoutBytes: 0, stderrBytes: Buffer.byteLength(stderr), spawnFailed: false,
    runtimeInvoked: true, ...overrides
  });
}

describe("container startup permission diagnostic", () => {
  it.each([
    'chdir to cwd ("/workspace") failed: Permission denied',
    'EACCES: mounting /private/workspace to /workspace',
    'EPERM: mount /private/workspace'
  ])("appends one user override hint for %s, preserving the mapped code and raw detail", (denial) => {
    const detail = `Error response from daemon: ${denial}`;
    const raw = outcome(` ${detail}\n`);
    const code = mapRuntimeFailure(raw);
    expect(code).toBe("container_start_failed");
    const error = runtimeFailureError(code!, raw);
    expect(error).toBeInstanceOf(ContainerSandboxError);
    expect(error.code).toBe("container_start_failed");
    expect(error.detail).toBe(detail);
    expect(error.message).toBe(`Container failed to start. ${detail} ${hint}`);
    expect(error.message.split("container.user")).toHaveLength(2);
    expect(raw).toEqual(outcome(` ${detail}\n`));
  });

  it.each([
    'Error response from daemon: invalid mount config: bind source path does not exist',
    'Error response from daemon: no space left on device',
    'Error response from daemon: NOT_EACCES'
  ])("preserves every byte of an unrelated start failure: %s", (detail) => {
    const raw = outcome(` ${detail}\n`);
    expect(mapRuntimeFailure(raw)).toBe("container_start_failed");
    expect(runtimeFailureError("container_start_failed", raw)).toMatchObject({
      code: "container_start_failed", detail, message: `Container failed to start. ${detail}`
    });
  });

  it.each([
    { detail: 'connect /var/run/docker.sock: Permission denied', code: "daemon_unavailable" as const,
      prefix: "Container runtime is unavailable (daemon not reachable or not serving).", spawnFailed: true },
    { detail: 'pull access denied: EACCES', code: "image_unavailable" as const,
      prefix: "Container image is unavailable (not present and could not be pulled).", spawnFailed: false }
  ])("does not suggest a container user for $code", ({ detail, code, prefix, spawnFailed }) => {
    const raw = outcome(detail, { spawnFailed, ...(spawnFailed ? { spawnErrorMessage: detail } : {}) });
    expect(mapRuntimeFailure(raw)).toBe(code);
    expect(runtimeFailureError(code, raw)).toMatchObject({ code, detail, message: `${prefix} ${detail}` });
  });

  it("keeps detail truncation and timeout classification unchanged", () => {
    const detail = `Error response from daemon: Permission denied /workspace ${"x".repeat(4_000)}`;
    const raw = outcome(detail);
    const truncated = `${detail.slice(0, 4_000)}...[truncated]`;
    expect(runtimeFailureError("container_start_failed", raw)).toMatchObject({
      code: "container_start_failed", detail: truncated,
      message: `Container failed to start. ${truncated} ${hint}`
    });
    expect(mapRuntimeFailure(outcome(detail, { timedOut: true }))).toBeUndefined();
  });
});
