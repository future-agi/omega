import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createArtifactFs, type ArtifactFS } from "../../harness-os-artifact-fs.js";
import {
  SANDBOX_SENSITIVE_VALUE_REDACTION,
  type SandboxExecInput,
  type SandboxExecResult,
  type SandboxOutputObserver,
  type SandboxProvider,
  type SandboxSensitiveEnvironmentExecutor,
  type SandboxSensitiveEnvironmentVariable,
  type SandboxWorkspace
} from "../../harness-os-sandbox.js";
import { createManagedSandbox } from "./lifecycle.js";
import { ManagedSandboxError, type ManagedSandbox } from "./types.js";

interface SensitiveCall {
  readonly input: SandboxExecInput;
  readonly values: readonly SandboxSensitiveEnvironmentVariable[];
  readonly observer: SandboxOutputObserver | undefined;
}

interface FakeSensitiveProvider extends SandboxProvider, SandboxSensitiveEnvironmentExecutor {
  readonly calls: SensitiveCall[];
  readonly failWithValue?: string;
}

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function tempRoot(prefix: string): string {
  const root = mkdtempSync(path.join(os.tmpdir(), prefix));
  roots.push(root);
  return root;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function result(input: SandboxExecInput, workspace: SandboxWorkspace, stdout: string, stderr = ""): SandboxExecResult {
  return {
    exitCode: 0,
    stdout,
    stderr,
    durationMs: 7,
    timedOut: false,
    truncated: false,
    evidence: {
      command: [input.command, ...(input.args ?? [])],
      cwd: workspace.rootDir,
      exitCode: 0,
      durationMs: 7,
      metadata: {
        stdoutBytes: Buffer.byteLength(stdout),
        stderrBytes: Buffer.byteLength(stderr)
      }
    }
  };
}

function sensitiveProvider(options: { readonly failWithValue?: string } = {}): FakeSensitiveProvider {
  const calls: SensitiveCall[] = [];
  const workspace: SandboxWorkspace = {
    id: "fake-sensitive-workspace",
    rootDir: "/fake-sensitive-workspace",
    providerId: "fake-sensitive-provider",
    createdAt: "2026-07-23T00:00:00.000Z"
  };
  return {
    kind: "fake-sensitive",
    supportsSensitiveEnvironment: true,
    calls,
    ...(options.failWithValue !== undefined ? { failWithValue: options.failWithValue } : {}),
    createWorkspace: async () => workspace,
    exec: async () => {
      throw new Error("ordinary exec must not be used for a sensitive invocation");
    },
    execWithSensitiveEnv: async (activeWorkspace, input, sensitiveEnv, onOutput) => {
      calls.push({ input, values: sensitiveEnv.map(({ name, value }) => ({ name, value })), observer: onOutput });
      const value = sensitiveEnv[0]?.value ?? "";
      if (options.failWithValue !== undefined) {
        throw new Error(`provider failure: ${options.failWithValue}`);
      }
      const callNumber = calls.length;
      if (callNumber === 1) {
        // Deliberately hostile provider output proves the managed layer redacts every exposed result field.
        const stdout = `stdout:${value}`;
        const stderr = `stderr:${value}`;
        const unsafe = result(input, activeWorkspace, stdout, stderr);
        return {
          ...unsafe,
          evidence: {
            ...unsafe.evidence,
            metadata: { ...unsafe.evidence.metadata, providerEcho: value, nested: { value } }
          }
        };
      }
      return result(input, activeWorkspace, sha256(value));
    },
    collectArtifacts: async () => [],
    destroyWorkspace: async () => {}
  };
}

function extraFieldSensitiveProvider(secret: string): SandboxProvider & SandboxSensitiveEnvironmentExecutor {
  const provider = sensitiveProvider();
  return {
    ...provider,
    execWithSensitiveEnv: async (workspace, input, sensitiveEnv) => ({
      ...result(input, workspace, "", ""),
      providerPrivate: secret
    } as unknown as SandboxExecResult)
  };
}

function unsupportedProvider(): SandboxProvider {
  return {
    kind: "fake-unsupported",
    createWorkspace: async () => ({
      id: "fake-unsupported-workspace",
      rootDir: "/fake-unsupported-workspace",
      providerId: "fake-unsupported-provider",
      createdAt: "2026-07-23T00:00:00.000Z"
    }),
    exec: async () => {
      throw new Error("must not execute");
    },
    collectArtifacts: async () => [],
    destroyWorkspace: async () => {}
  };
}

function readAllText(root: string): string {
  return readdirSync(root, { recursive: true })
    .map((entry) => path.join(root, entry.toString()))
    .filter((entry) => statSync(entry).isFile())
    .map((entry) => readFileSync(entry, "utf8"))
    .join("\n");
}

function managedRuntime(provider: SandboxProvider, stateRoot: string, artifactRoot: string): ManagedSandbox {
  const artifacts: ArtifactFS = createArtifactFs({ root: artifactRoot });
  return createManagedSandbox({ provider, artifacts, rootDir: stateRoot });
}

function errorProjection(error: unknown): string {
  if (!(error instanceof Error)) return JSON.stringify(error);
  return JSON.stringify({ name: error.name, message: error.message, code: (error as ManagedSandboxError).code });
}

describe("ManagedSandbox sensitive environment execution", () => {
  it("gates on provider capability before execution and preserves active lifecycle state", async () => {
    const runtime = managedRuntime(unsupportedProvider(), tempRoot("omega-managed-sensitive-state-"), tempRoot("omega-managed-sensitive-artifacts-"));
    await runtime.allocate({ id: "unsupported" });

    expect(runtime.supportsSensitiveEnvironment).toBe(false);
    await expect(
      runtime.execWithSensitiveEnv("unsupported", { command: "ignored" }, [{ name: "SERVICE_TOKEN", value: "secret-unsupported" }])
    ).rejects.toMatchObject({ code: "sensitive_environment_unsupported" });
    expect(runtime.get("unsupported")?.state).toBe("active");
    expect(runtime.report("unsupported")).toMatchObject({ execCount: 0, outputBytes: 0 });
  });

  it("keeps fresh values launch-scoped while preserving fenced metering, cancellation, snapshots, and observation", async () => {
    const stateRoot = tempRoot("omega-managed-sensitive-state-");
    const artifactRoot = tempRoot("omega-managed-sensitive-artifacts-");
    const provider = sensitiveProvider();
    const runtime = managedRuntime(provider, stateRoot, artifactRoot);
    const first = "managed-sensitive-first-85e1c";
    const rotated = "managed-sensitive-rotated-73a2f";
    const controller = new AbortController();
    const observed: Array<{ readonly stream: string; readonly data: string }> = [];

    await runtime.allocate({ id: "sensitive" });
    expect(runtime.supportsSensitiveEnvironment).toBe(true);
    const firstResult = await runtime.execWithSensitiveEnv(
      "sensitive",
      { command: "fake-command", signal: controller.signal },
      [{ name: "SERVICE_TOKEN", value: first }],
      (chunk) => observed.push(chunk)
    );
    const rotatedResult = await runtime.execWithSensitiveEnv(
      "sensitive",
      { command: "fake-command" },
      [{ name: "SERVICE_TOKEN", value: rotated }]
    );
    await runtime.snapshot("sensitive");

    expect(provider.calls).toHaveLength(2);
    expect(provider.calls[0]?.input.signal).toBe(controller.signal);
    expect(provider.calls[0]?.observer).toBeUndefined();
    expect(provider.calls.map((call) => call.values[0]?.value)).toEqual([first, rotated]);
    expect(firstResult.stdout).toBe(`stdout:${SANDBOX_SENSITIVE_VALUE_REDACTION}`);
    expect(firstResult.stderr).toBe(`stderr:${SANDBOX_SENSITIVE_VALUE_REDACTION}`);
    expect(JSON.stringify(firstResult)).not.toContain(first);
    expect(observed).toEqual([
      { stream: "stdout", data: firstResult.stdout },
      { stream: "stderr", data: firstResult.stderr }
    ]);
    expect(rotatedResult.stdout).toBe(sha256(rotated));
    expect(rotatedResult.stdout).not.toBe(sha256(first));
    expect(runtime.report("sensitive")).toMatchObject({ execCount: 2, wallMs: 14 });

    const managedProjection = JSON.stringify({
      record: runtime.get("sensitive"),
      list: runtime.list(),
      meter: runtime.report("sensitive"),
      firstResult,
      rotatedResult,
      observed
    });
    const durableProjection = `${readAllText(stateRoot)}\n${readAllText(artifactRoot)}`;
    for (const value of [first, rotated]) {
      expect(managedProjection).not.toContain(value);
      expect(durableProjection).not.toContain(value);
    }
  });

  it("redacts provider failures and does not meter a failed sensitive launch", async () => {
    const secret = "managed-sensitive-error-448c0";
    const runtime = managedRuntime(
      sensitiveProvider({ failWithValue: secret }),
      tempRoot("omega-managed-sensitive-state-"),
      tempRoot("omega-managed-sensitive-artifacts-")
    );
    await runtime.allocate({ id: "failure" });

    let thrown: unknown;
    try {
      await runtime.execWithSensitiveEnv("failure", { command: "fake-command" }, [{ name: "SERVICE_TOKEN", value: secret }]);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toMatchObject({ code: "sensitive_environment_execution_failed" });
    expect(errorProjection(thrown)).not.toContain(secret);
    expect(runtime.report("failure")).toMatchObject({ execCount: 0, outputBytes: 0 });
  });

  it("rejects additional provider result fields before projection or metering", async () => {
    const secret = "managed-sensitive-extra-field-70e9c";
    const runtime = managedRuntime(
      extraFieldSensitiveProvider(secret),
      tempRoot("omega-managed-sensitive-state-"),
      tempRoot("omega-managed-sensitive-artifacts-")
    );
    await runtime.allocate({ id: "extra-field" });

    let thrown: unknown;
    try {
      await runtime.execWithSensitiveEnv(
        "extra-field",
        { command: "fake-command" },
        [{ name: "SERVICE_TOKEN", value: secret }]
      );
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toMatchObject({ code: "provider_invalid" });
    expect(errorProjection(thrown)).not.toContain(secret);
    expect(runtime.report("extra-field")).toMatchObject({ execCount: 0, outputBytes: 0 });
  });
});
