import { describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { ManagedTaskExecutionContext } from "../types.js";
import { createContainerSandboxProvider } from "../../../harness-os-sandbox-docker.js";
import { createLocalSandboxProvider } from "../../../harness-os-sandbox.js";
import {
  assertManagedRuntimeSandboxBinding,
  createManagedRuntimeSandbox,
  ManagedRuntimeSandboxFilesystemUnsupportedError
} from "./sandbox-adapter.js";

describe("managed runtime sandbox with a container provider", () => {
  it("accepts an exact container binding", () => {
    const ctx = {
      task: { id: "task-container" },
      spec: { sandboxPolicy: { kind: "container" } },
      sandbox: { kind: "container" }
    } as unknown as ManagedTaskExecutionContext;

    expect(() => assertManagedRuntimeSandboxBinding(ctx)).not.toThrow();
  });

  it("rejects a provider that does not match the requested sandbox kind", () => {
    const ctx = {
      task: { id: "task-mismatch" },
      spec: { sandboxPolicy: { kind: "container" } },
      sandbox: { kind: "local" }
    } as unknown as ManagedTaskExecutionContext;

    expect(() => assertManagedRuntimeSandboxBinding(ctx)).toThrow(
      "requires the bound sandbox provider to match the declared sandbox policy"
    );
  });

  it("rejects an unknown sandbox policy at the executor boundary", () => {
    const ctx = {
      task: { id: "task-unknown" },
      spec: { sandboxPolicy: { kind: "microvm" } },
      sandbox: { kind: "microvm" }
    } as unknown as ManagedTaskExecutionContext;

    expect(() => assertManagedRuntimeSandboxBinding(ctx)).toThrow(
      "requires the bound sandbox provider to match the declared sandbox policy"
    );
  });

  it("uses confined direct filesystem operations when the provider declares a host-visible workspace", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "omega-container-host-workspace-"));
    const exec = vi.fn();
    const ctx = {
      workspace: { id: "container-workspace", rootDir },
      sandbox: { kind: "container", supportsHostWorkspaceFilesystem: true, exec }
    } as unknown as ManagedTaskExecutionContext;
    const sandbox = createManagedRuntimeSandbox(ctx);

    try {
      await writeFile(path.join(rootDir, "proof.txt"), "shared evidence", "utf8");
      await expect(sandbox.readFile("proof.txt")).resolves.toBe("shared evidence");
      await expect(sandbox.listFiles(".")).resolves.toContain("proof.txt");
      await sandbox.writeFile("nested/result.txt", "verified");
      await expect(readFile(path.join(rootDir, "nested/result.txt"), "utf8")).resolves.toBe("verified");
      await sandbox.deleteFile("nested/result.txt");
      await expect(readFile(path.join(rootDir, "nested/result.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      expect(exec).not.toHaveBeenCalled();
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });

  it("routes every host-visible filesystem operation through the provider lifecycle fence", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "omega-container-host-fence-"));
    const workspace = { id: "container-workspace", rootDir };
    const withHostWorkspaceOperation = vi.fn(async (_workspace, operation: () => Promise<unknown>) => operation());
    const ctx = {
      workspace,
      sandbox: {
        kind: "container",
        supportsHostWorkspaceFilesystem: true,
        exec: vi.fn(),
        withHostWorkspaceOperation
      }
    } as unknown as ManagedTaskExecutionContext;
    const sandbox = createManagedRuntimeSandbox(ctx);

    try {
      await writeFile(path.join(rootDir, "proof.txt"), "shared evidence", "utf8");
      await sandbox.readFile("proof.txt");
      await sandbox.writeFile("nested/result.txt", "verified");
      await sandbox.listFiles("nested");
      await sandbox.deleteFile("nested/result.txt");
      expect(withHostWorkspaceOperation).toHaveBeenCalledTimes(4);
      expect(withHostWorkspaceOperation).toHaveBeenNthCalledWith(1, workspace, expect.any(Function));
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });

  it("rejects direct filesystem operations with a stable unsupported error", async () => {
    const exec = vi.fn();
    const ctx = {
      workspace: { id: "container-workspace", rootDir: "/not-host-visible" },
      sandbox: { kind: "container", exec }
    } as unknown as ManagedTaskExecutionContext;
    const sandbox = createManagedRuntimeSandbox(ctx);

    for (const operation of [
      sandbox.readFile("input.txt"),
      sandbox.writeFile("output.txt", "content"),
      sandbox.listFiles("."),
      sandbox.deleteFile("output.txt")
    ]) {
      await expect(operation).rejects.toBeInstanceOf(ManagedRuntimeSandboxFilesystemUnsupportedError);
      await expect(operation).rejects.toMatchObject({
        name: "ManagedRuntimeSandboxFilesystemUnsupportedError",
        code: "filesystem_unsupported",
        providerKind: "container"
      });
      await expect(operation).rejects.toThrow(
        "use sandbox.run until provider-native filesystem primitives exist"
      );
    }

    expect(exec).not.toHaveBeenCalled();
  });

  it("continues to execute through the selected container provider", async () => {
    const exec = vi.fn(async () => ({
      exitCode: 0,
      stdout: "container output",
      stderr: "",
      timedOut: false
    }));
    const workspace = { id: "container-workspace", rootDir: "/not-host-visible" };
    const ctx = {
      workspace,
      sandbox: { kind: "container", exec }
    } as unknown as ManagedTaskExecutionContext;
    const sandbox = createManagedRuntimeSandbox(ctx);

    await expect(sandbox.run({ command: "printf", args: ["ok"] })).resolves.toMatchObject({
      exitCode: 0,
      stdout: "container output"
    });
    expect(exec).toHaveBeenCalledWith(
      workspace,
      { command: "printf", args: ["ok"] },
      undefined
    );
  });

  it.skipIf(process.platform !== "linux")("exposes a disposable container-only verification attempt whose mutations cannot reach the source workspace", async () => {
    const baseDir = await mkdtemp(path.join(os.tmpdir(), "omega-container-verification-attempt-"));
    const provider = createContainerSandboxProvider({ baseDir, binaryPath: "/nonexistent/omega-container-runtime-bogus" });
    const workspace = await provider.createWorkspace({ label: "solver" });
    const destroyWorkspace = vi.spyOn(provider, "destroyWorkspace").mockResolvedValueOnce(undefined);
    const exec = vi.spyOn(provider, "exec");
    try {
      await writeFile(path.join(workspace.rootDir, "solver.txt"), "solver state", "utf8");
      const external = path.join(baseDir, "host-only.txt");
      await writeFile(external, "host-only", "utf8");
      await symlink(external, path.join(workspace.rootDir, "host-only-link"));
      const ctx = { workspace, sandbox: provider } as unknown as ManagedTaskExecutionContext;
      const sandbox = createManagedRuntimeSandbox(ctx);

      expect(sandbox.beginExecutedVerificationAttempt).toBeTypeOf("function");
      const attempt = await sandbox.beginExecutedVerificationAttempt!();
      expect(attempt.workspaceRoot).toBe("/workspace");
      // The bogus runtime proves verifier filesystem calls do not fall back to LocalSandbox against the host clone.
      await expect(attempt.sandbox.readFile("solver.txt")).rejects.toMatchObject({ code: "daemon_unavailable" });
      await expect(attempt.sandbox.readFile("host-only-link")).rejects.toMatchObject({ code: "daemon_unavailable" });
      await expect(attempt.sandbox.writeFile("verifier-only.txt", "checker state")).rejects.toMatchObject({
        code: "daemon_unavailable"
      });
      await expect(readFile(path.join(workspace.rootDir, "verifier-only.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      await expect(readFile(path.join(workspace.rootDir, "solver.txt"), "utf8")).resolves.toBe("solver state");
      await expect(attempt.sandbox.run({ command: "pwd", cwd: workspace.rootDir })).rejects.toThrow("escapes /workspace");

      await expect(attempt.sandbox.run({ command: "pwd", cwd: "/workspace" })).rejects.toMatchObject({
        code: "daemon_unavailable"
      });
      expect(exec).not.toHaveBeenCalled();

      const dispose = attempt.dispose();
      expect(attempt.dispose()).toBe(dispose);
      await dispose;
      expect(destroyWorkspace).toHaveBeenCalledTimes(1);
      await expect(attempt.sandbox.writeFile("after-dispose.txt", "blocked")).rejects.toThrow("disposed");
    } finally {
      await provider.destroyWorkspace(workspace).catch(() => undefined);
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it("binds verifier staging to the invocation cancellation signal", async () => {
    const controller = new AbortController();
    let observedSignal: AbortSignal | undefined;
    const dispose = vi.fn(async () => undefined);
    const ctx = {
      workspace: { id: "solver-workspace", rootDir: process.cwd() },
      sandbox: {
        kind: "container",
        supportsIsolatedVerificationAttempts: true,
        async beginIsolatedVerificationAttempt(_source: unknown, options?: { readonly signal?: AbortSignal }) {
          observedSignal = options?.signal;
          return {
            workspace: { id: "verification-workspace", rootDir: path.join(process.cwd(), "verification-clone") },
            workspaceRoot: "/workspace",
            async exec() {
              throw new Error("not reached");
            },
            async readFile() { throw new Error("not reached"); },
            async writeFile() { throw new Error("not reached"); },
            async listFiles() { return []; },
            async deleteFile() { throw new Error("not reached"); },
            dispose
          };
        }
      }
    } as unknown as ManagedTaskExecutionContext;
    const sandbox = createManagedRuntimeSandbox(ctx);

    const staging = sandbox.beginExecutedVerificationAttempt!({ signal: controller.signal });
    controller.abort(new Error("verifier cancelled"));

    await expect(staging).rejects.toThrow("verifier cancelled");
    expect(observedSignal).toBeDefined();
    expect(observedSignal?.aborted).toBe(true);
    expect(observedSignal?.reason).toBe(controller.signal.reason);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("keeps verifier execution free of solver hooks and waits for active work before disposal", async () => {
    const sourceRoot = await mkdtemp(path.join(os.tmpdir(), "omega-verifier-source-"));
    const cloneRoot = await mkdtemp(path.join(os.tmpdir(), "omega-verifier-clone-"));
    let releaseExec: (() => void) | undefined;
    let markExecStarted: (() => void) | undefined;
    const execReleased = new Promise<void>((resolve) => {
      releaseExec = resolve;
    });
    const execStarted = new Promise<void>((resolve) => {
      markExecStarted = resolve;
    });
    const providerExec = vi.fn(async (_input: unknown) => {
      markExecStarted!();
      await execReleased;
      return { exitCode: 0, stdout: "verified", stderr: "", timedOut: false };
    });
    const providerDispose = vi.fn(async () => undefined);
    const broker = vi.fn(async () => undefined);
    const runtimeOutput = vi.fn();
    const commandOutput = vi.fn();
    const workspace = { id: "solver-workspace", rootDir: sourceRoot };
    const ctx = {
      workspace,
      sandbox: {
        kind: "container",
        supportsHostWorkspaceFilesystem: true,
        supportsIsolatedVerificationAttempts: true,
        async beginIsolatedVerificationAttempt() {
          return {
            workspace: { id: "verification-workspace", rootDir: cloneRoot },
            workspaceRoot: "/workspace",
            exec: providerExec,
            async readFile() { throw new Error("not reached"); },
            async writeFile() { throw new Error("not reached"); },
            async listFiles() { return []; },
            async deleteFile() { throw new Error("not reached"); },
            dispose: providerDispose
          };
        }
      }
    } as unknown as ManagedTaskExecutionContext;
    const sandbox = createManagedRuntimeSandbox(ctx, {
      envPassthrough: ["SOLVER_ONLY_SECRET"],
      broker,
      onExecOutput: runtimeOutput
    });

    try {
      const attempt = await sandbox.beginExecutedVerificationAttempt!();
      await expect(attempt.sandbox.run({ command: "pwd", cwd: sourceRoot })).rejects.toThrow("escapes /workspace");
      expect(providerExec).not.toHaveBeenCalled();

      const execution = attempt.sandbox.run({
        command: "sh",
        args: ["-c", "printf verifier"],
        cwd: "checks",
        env: { CHECKER_FLAG: "1" },
        onStdoutChunk: commandOutput,
        ...({ secretKeys: ["SOLVER_ONLY_SECRET"] } as object)
      });
      await execStarted;
      expect(providerExec).toHaveBeenCalledWith(expect.objectContaining({
        command: "sh",
        args: ["-c", "printf verifier"],
        cwd: "/workspace/checks",
        env: { CHECKER_FLAG: "1" }
      }));
      const verifierInput = providerExec.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(verifierInput).not.toHaveProperty("envPassthrough");
      expect(verifierInput).not.toHaveProperty("secretKeys");
      expect(broker).not.toHaveBeenCalled();
      expect(runtimeOutput).not.toHaveBeenCalled();
      expect(commandOutput).not.toHaveBeenCalled();

      const disposal = attempt.dispose();
      expect(attempt.dispose()).toBe(disposal);
      await expect(attempt.sandbox.writeFile("after-dispose.txt", "blocked")).rejects.toThrow("disposal is in progress");
      expect(providerDispose).not.toHaveBeenCalled();
      releaseExec!();
      await expect(execution).resolves.toMatchObject({ stdout: "verified" });
      await disposal;
      expect(providerDispose).toHaveBeenCalledTimes(1);
      await expect(attempt.sandbox.run({ command: "pwd" })).rejects.toThrow("disposed");
    } finally {
      await rm(sourceRoot, { recursive: true, force: true });
      await rm(cloneRoot, { recursive: true, force: true });
    }
  });

  it("never follows a verifier clone symlink swap through the host filesystem", async () => {
    const sourceRoot = await mkdtemp(path.join(os.tmpdir(), "omega-verifier-source-"));
    const cloneRoot = await mkdtemp(path.join(os.tmpdir(), "omega-verifier-clone-"));
    const outsideRoot = await mkdtemp(path.join(os.tmpdir(), "omega-verifier-outside-"));
    const nativeFiles = new Map<string, string>();
    const providerDispose = vi.fn(async () => undefined);
    const ctx = {
      workspace: { id: "solver-workspace", rootDir: sourceRoot },
      sandbox: {
        kind: "container",
        supportsIsolatedVerificationAttempts: true,
        async beginIsolatedVerificationAttempt() {
          return {
            workspace: { id: "verification-workspace", rootDir: cloneRoot },
            workspaceRoot: "/workspace",
            async exec() {
              throw new Error("not reached");
            },
            async readFile(filePath: string) {
              const value = nativeFiles.get(filePath);
              if (value === undefined) throw new Error("not found in verifier container");
              return value;
            },
            async writeFile(filePath: string, content: string) {
              nativeFiles.set(filePath, content);
            },
            async listFiles() {
              return [];
            },
            async deleteFile(filePath: string) {
              nativeFiles.delete(filePath);
            },
            dispose: providerDispose
          };
        }
      }
    } as unknown as ManagedTaskExecutionContext;

    try {
      const attempt = await createManagedRuntimeSandbox(ctx).beginExecutedVerificationAttempt!();
      // This swap is deterministic: the old LocalSandbox adapter would resolve cloneRoot at write time and
      // create outsideRoot/escaped.txt. The provider-native filesystem receives only /workspace paths.
      await rm(cloneRoot, { recursive: true, force: true });
      await symlink(outsideRoot, cloneRoot);

      await attempt.sandbox.writeFile("escaped.txt", "verifier-only");

      expect(nativeFiles.get("/workspace/escaped.txt")).toBe("verifier-only");
      await expect(readFile(path.join(outsideRoot, "escaped.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      await attempt.dispose();
      expect(providerDispose).toHaveBeenCalledTimes(1);
    } finally {
      await rm(sourceRoot, { recursive: true, force: true });
      await rm(cloneRoot, { recursive: true, force: true });
      await rm(outsideRoot, { recursive: true, force: true });
    }
  });

  it("never enables executed verification attempts for the local host-process provider", async () => {
    const baseDir = await mkdtemp(path.join(os.tmpdir(), "omega-local-verification-attempt-"));
    const provider = createLocalSandboxProvider({ baseDir });
    const workspace = await provider.createWorkspace();
    try {
      const ctx = { workspace, sandbox: provider } as unknown as ManagedTaskExecutionContext;
      expect(createManagedRuntimeSandbox(ctx).beginExecutedVerificationAttempt).toBeUndefined();
    } finally {
      await provider.destroyWorkspace(workspace).catch(() => undefined);
      await rm(baseDir, { recursive: true, force: true });
    }
  });

  it("does not let a local provider opt into a verifier copy boundary", () => {
    const ctx = {
      workspace: { id: "local-workspace", rootDir: process.cwd() },
      sandbox: {
        kind: "local",
        supportsIsolatedVerificationAttempts: true,
        async beginIsolatedVerificationAttempt() {
          throw new Error("must not be called");
        }
      }
    } as unknown as ManagedTaskExecutionContext;

    expect(createManagedRuntimeSandbox(ctx).beginExecutedVerificationAttempt).toBeUndefined();
  });
});
