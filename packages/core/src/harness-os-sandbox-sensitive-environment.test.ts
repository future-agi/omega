import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync
} from "node:fs";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  SANDBOX_SENSITIVE_VALUE_REDACTION,
  createLocalSandboxProvider,
  execWithSensitiveEnv,
  redactSensitiveExecResult,
  supportsSensitiveEnvironment,
  validateSensitiveEnvironment,
  type SandboxExecInput,
  type SandboxProvider,
  type SandboxWorkspace
} from "./harness-os-sandbox.js";
import {
  buildCliEnv,
  createContainerSandboxProvider,
  projectSensitiveEnvArgs
} from "./harness-os-sandbox-docker.js";

const NODE = process.execPath;
const WORKSPACE_STUB: SandboxWorkspace = {
  id: "workspace-stub",
  rootDir: "/not-used",
  providerId: "provider-stub",
  createdAt: "2026-01-01T00:00:00.000Z"
};

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function errorProjection(error: unknown): string {
  if (!(error instanceof Error)) return JSON.stringify(error);
  const candidate = error as Error & {
    readonly code?: string;
    readonly detail?: string;
    readonly lifecycle?: unknown;
  };
  return JSON.stringify({
    name: candidate.name,
    message: candidate.message,
    code: candidate.code,
    detail: candidate.detail,
    lifecycle: candidate.lifecycle
  });
}

describe("SandboxProvider sensitive-environment interface", () => {
  it("advertises support explicitly and fails closed when the capability is absent", () => {
    const secret = "unsupported-provider-secret";
    const unsupported: SandboxProvider = {
      kind: secret,
      createWorkspace: async () => WORKSPACE_STUB,
      exec: async () => {
        throw new Error("must not execute");
      },
      collectArtifacts: async () => [],
      destroyWorkspace: async () => {}
    };

    expect(supportsSensitiveEnvironment(unsupported)).toBe(false);
    let error: unknown;
    try {
      execWithSensitiveEnv(
        unsupported,
        WORKSPACE_STUB,
        { command: "true" },
        [{ name: "SERVICE_TOKEN", value: secret }]
      );
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({ code: "sensitive_environment_unsupported" });
    expect(errorProjection(error)).not.toContain(secret);
  });

  it.each([
    {
      label: "invalid name",
      input: { command: "true" },
      variables: [{ name: "lowercase", value: "secret-invalid-name" }]
    },
    {
      label: "reserved name",
      input: { command: "true" },
      variables: [{ name: "PATH", value: "PATH" }]
    },
    {
      label: "runtime namespace",
      input: { command: "true" },
      variables: [{ name: "OMEGA_VERTEX_SA", value: "secret-runtime-namespace" }]
    },
    {
      label: "duplicate name",
      input: { command: "true" },
      variables: [
        { name: "SERVICE_TOKEN", value: "secret-duplicate-one" },
        { name: "SERVICE_TOKEN", value: "secret-duplicate-two" }
      ]
    },
    {
      label: "ordinary env name collision",
      input: { command: "true", env: { SERVICE_TOKEN: "public" } },
      variables: [{ name: "SERVICE_TOKEN", value: "secret-name-collision" }]
    },
    {
      label: "passthrough collision",
      input: { command: "true", envPassthrough: ["SERVICE_TOKEN"] },
      variables: [{ name: "SERVICE_TOKEN", value: "secret-passthrough-collision" }]
    },
    {
      label: "ordinary env value collision",
      input: { command: "true", env: { PUBLIC_VALUE: "prefix-secret-value-collision-suffix" } },
      variables: [{ name: "SERVICE_TOKEN", value: "secret-value-collision" }]
    },
    {
      label: "command value collision",
      input: { command: "run-secret-command-collision-now" },
      variables: [{ name: "SERVICE_TOKEN", value: "secret-command-collision" }]
    },
    {
      label: "argument value collision",
      input: { command: "run", args: ["prefix-secret-argument-collision-suffix"] },
      variables: [{ name: "SERVICE_TOKEN", value: "secret-argument-collision" }]
    },
    {
      label: "cwd value collision",
      input: { command: "run", cwd: "/tmp/secret-cwd-collision/work" },
      variables: [{ name: "SERVICE_TOKEN", value: "secret-cwd-collision" }]
    },
    {
      label: "stdin value collision",
      input: { command: "run", stdin: "prefix-secret-stdin-collision-suffix" },
      variables: [{ name: "SERVICE_TOKEN", value: "secret-stdin-collision" }]
    }
  ])("rejects $label before workspace or process access", async ({ input, variables }) => {
    const provider = createLocalSandboxProvider();
    let error: unknown;
    try {
      await execWithSensitiveEnv(provider, WORKSPACE_STUB, input, variables);
    } catch (caught) {
      error = caught;
    }

    expect(error).toMatchObject({ code: "invalid_sensitive_environment" });
    const serialized = errorProjection(error);
    for (const { value } of variables) {
      expect(serialized).not.toContain(value);
    }
  });

  it("drops unknown result fields, redacts object keys, and suppresses split-stream credentials", () => {
    const secret = "split-stream-secret-947fc1";
    const sensitive = validateSensitiveEnvironment(
      { command: "run" },
      [{ name: "SERVICE_TOKEN", value: secret }]
    );
    const split = 11;
    const hostile = {
      exitCode: 0,
      stdout: `before:${secret.slice(0, split)}`,
      stderr: `${secret.slice(split)}:after`,
      durationMs: 3,
      timedOut: false,
      truncated: false,
      evidence: {
        command: ["run"],
        metadata: {
          [secret]: { echoed: secret }
        }
      },
      providerPrivate: secret,
      [secret]: "secret-bearing-key"
    } as unknown as import("./harness-os-sandbox.js").SandboxExecResult;

    const result = redactSensitiveExecResult(hostile, sensitive, 512);
    const serialized = JSON.stringify(result);

    expect(result.stdout).toBe(SANDBOX_SENSITIVE_VALUE_REDACTION);
    expect(result.stderr).toBe(SANDBOX_SENSITIVE_VALUE_REDACTION);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("providerPrivate");
    expect(Object.keys(result)).toEqual([
      "exitCode",
      "stdout",
      "stderr",
      "durationMs",
      "timedOut",
      "truncated",
      "evidence"
    ]);
  });
});

describe("LocalSandboxProvider sensitive environment", () => {
  it("redacts provider failures without exposing the launch value", async () => {
    const provider = createLocalSandboxProvider();
    const secret = "local-secret-error-18ac5f";
    let error: unknown;

    try {
      await execWithSensitiveEnv(
        provider,
        { ...WORKSPACE_STUB, rootDir: path.join(os.tmpdir(), "omega-sensitive-missing-workspace") },
        { command: NODE },
        [{ name: "SERVICE_TOKEN", value: secret }]
      );
    } catch (caught) {
      error = caught;
    }

    expect(error).toMatchObject({ code: "invalid_workspace" });
    expect(errorProjection(error)).toContain(SANDBOX_SENSITIVE_VALUE_REDACTION);
    expect(errorProjection(error)).not.toContain(secret);
  });

  it("injects per call, redacts split output and observer events, and retains no value", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-sensitive-local-"));
    const provider = createLocalSandboxProvider({ baseDir: root, maxOutputBytes: 4_096 });
    const workspace = await provider.createWorkspace();
    const firstSecret = "local-secret-alpha-71ec9e";
    const secondSecret = "local-secret-rotated-28f5ca";
    const input: SandboxExecInput = {
      command: NODE,
      args: [
        "-e",
        [
          "const value = process.env.SERVICE_TOKEN || '';",
          "process.stdout.write('before:' + value.slice(0, 8));",
          "setTimeout(() => {",
          "  process.stdout.write(value.slice(8) + ':after');",
          "  process.stderr.write('stderr:' + value);",
          "}, 5);"
        ].join("\n")
      ],
      maxOutputBytes: 512
    };
    const events: Array<{ readonly stream: string; readonly data: string }> = [];

    try {
      expect(supportsSensitiveEnvironment(provider)).toBe(true);
      expect(JSON.stringify(input)).not.toContain(firstSecret);
      const result = await execWithSensitiveEnv(
        provider,
        workspace,
        input,
        [{ name: "SERVICE_TOKEN", value: firstSecret }],
        (chunk) => events.push(chunk)
      );

      expect(result.stdout).toBe(`before:${SANDBOX_SENSITIVE_VALUE_REDACTION}:after`);
      expect(result.stderr).toBe(`stderr:${SANDBOX_SENSITIVE_VALUE_REDACTION}`);
      expect(events).toEqual([
        { stream: "stdout", data: result.stdout },
        { stream: "stderr", data: result.stderr }
      ]);
      expect(JSON.stringify({ input, result, events })).not.toContain(firstSecret);

      const rotated = await execWithSensitiveEnv(
        provider,
        workspace,
        {
          command: NODE,
          args: [
            "-e",
            "process.stdout.write(require('crypto').createHash('sha256').update(process.env.SERVICE_TOKEN || '').digest('hex'))"
          ]
        },
        [{ name: "SERVICE_TOKEN", value: secondSecret }]
      );
      expect(rotated.stdout).toBe(sha256(secondSecret));
      expect(rotated.stdout).not.toBe(sha256(firstSecret));

      const ordinary = await provider.exec(workspace, {
        command: NODE,
        args: ["-e", "process.stdout.write(process.env.SERVICE_TOKEN || 'ABSENT')"]
      });
      expect(ordinary.stdout).toBe("ABSENT");
      expect(JSON.stringify(provider)).not.toContain(firstSecret);
      expect(JSON.stringify(provider)).not.toContain(secondSecret);
    } finally {
      await provider.destroyWorkspace(workspace).catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });

  it("suppresses truncated raw output instead of exposing a partial credential", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-sensitive-local-truncated-"));
    const provider = createLocalSandboxProvider({ baseDir: root });
    const workspace = await provider.createWorkspace();
    const secret = "local-secret-that-crosses-the-public-output-boundary";
    const events: Array<{ readonly stream: string; readonly data: string }> = [];

    try {
      const result = await execWithSensitiveEnv(
        provider,
        workspace,
        {
          command: NODE,
          args: ["-e", "process.stdout.write((process.env.SERVICE_TOKEN || '').repeat(100))"],
          maxOutputBytes: 32
        },
        [{ name: "SERVICE_TOKEN", value: secret }],
        (chunk) => events.push(chunk)
      );

      expect(result.truncated).toBe(true);
      expect(result.stdout).toBe(SANDBOX_SENSITIVE_VALUE_REDACTION);
      expect(JSON.stringify({ result, events })).not.toContain(secret);
    } finally {
      await provider.destroyWorkspace(workspace).catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe.skipIf(process.platform === "win32")("ContainerSandboxProvider sensitive environment without a daemon", () => {
  it("keeps values out of argv and projections while supplying them through the scrubbed CLI environment", async () => {
    const fixture = createFakeContainerRuntime("success");
    const provider = createContainerSandboxProvider({
      baseDir: fixture.baseDir,
      binaryPath: fixture.runtime,
      maxOutputBytes: 4_096
    });
    const workspace = await provider.createWorkspace();
    const secret = "container-secret-alpha-0f6938";
    const input: SandboxExecInput = {
      command: "print-sensitive-env",
      env: { PUBLIC_MODE: "test" },
      maxOutputBytes: 512
    };
    const events: Array<{ readonly stream: string; readonly data: string }> = [];

    try {
      expect(supportsSensitiveEnvironment(provider)).toBe(true);
      const validated = validateSensitiveEnvironment(input, [{ name: "SERVICE_TOKEN", value: secret }]);
      const argvProjection = projectSensitiveEnvArgs(validated);
      expect(argvProjection).toEqual(["--env", "SERVICE_TOKEN"]);
      expect(JSON.stringify(argvProjection)).not.toContain(secret);
      expect(buildCliEnv([], validated).SERVICE_TOKEN).toBe(secret);

      const result = await execWithSensitiveEnv(
        provider,
        workspace,
        input,
        [{ name: "SERVICE_TOKEN", value: secret }],
        (chunk) => events.push(chunk)
      );
      const calls = readFakeRuntimeCalls(fixture.calls);
      const run = calls.find((call) => call.operation === "run");

      expect(run).toBeDefined();
      expect(run?.sensitiveValueSha256).toBe(sha256(secret));
      expect(run?.hasSensitiveValue).toBe(true);
      expect(run?.args).toContain("--env");
      expect(run?.args).toContain("SERVICE_TOKEN");
      expect(run?.args).toContain("PUBLIC_MODE=test");
      expect(run?.args).not.toContain(`SERVICE_TOKEN=${secret}`);
      expect(calls.filter((call) => call.operation !== "run").every((call) => call.hasSensitiveValue === false)).toBe(true);
      expect(JSON.stringify(calls)).not.toContain(secret);
      expect(result.stdout).toBe(`stdout:${SANDBOX_SENSITIVE_VALUE_REDACTION}:done`);
      expect(result.stderr).toBe(`stderr:${SANDBOX_SENSITIVE_VALUE_REDACTION}:done`);
      expect(JSON.stringify({ input, result, events })).not.toContain(secret);
      expect(JSON.stringify(provider)).not.toContain(secret);
    } finally {
      await provider.destroyWorkspace(workspace).catch(() => undefined);
      await rm(fixture.parentDir, { recursive: true, force: true });
    }
  });

  it("redacts runtime failures and emits no raw observer event", async () => {
    const fixture = createFakeContainerRuntime("failure");
    const provider = createContainerSandboxProvider({
      baseDir: fixture.baseDir,
      binaryPath: fixture.runtime
    });
    const workspace = await provider.createWorkspace();
    const secret = "container-secret-failure-42e31d";
    const events: Array<{ readonly stream: string; readonly data: string }> = [];
    let error: unknown;

    try {
      try {
        await execWithSensitiveEnv(
          provider,
          workspace,
          { command: "fail-sensitive-env" },
          [{ name: "SERVICE_TOKEN", value: secret }],
          (chunk) => events.push(chunk)
        );
      } catch (caught) {
        error = caught;
      }

      expect(error).toMatchObject({ code: "container_start_failed" });
      expect(errorProjection(error)).toContain(SANDBOX_SENSITIVE_VALUE_REDACTION);
      expect(errorProjection(error)).not.toContain(secret);
      expect(events).toEqual([]);
      expect(JSON.stringify(readFakeRuntimeCalls(fixture.calls))).not.toContain(secret);
    } finally {
      await provider.destroyWorkspace(workspace).catch(() => undefined);
      await rm(fixture.parentDir, { recursive: true, force: true });
    }
  });
});

interface FakeRuntimeCall {
  readonly operation: string;
  readonly args: readonly string[];
  readonly hasSensitiveValue: boolean;
  readonly sensitiveValueSha256?: string;
}

function createFakeContainerRuntime(mode: "success" | "failure"): {
  readonly parentDir: string;
  readonly baseDir: string;
  readonly runtime: string;
  readonly calls: string;
} {
  const parentDir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "omega-sensitive-container-")));
  const baseDir = path.join(parentDir, "workspaces");
  const runtime = path.join(parentDir, "fake-container-runtime.mjs");
  const calls = path.join(parentDir, "calls.jsonl");
  writeFileSync(runtime, [
    "#!/usr/bin/env node",
    "import { createHash } from 'node:crypto';",
    "import { appendFileSync } from 'node:fs';",
    `const callsPath = ${JSON.stringify(calls)};`,
    `const mode = ${JSON.stringify(mode)};`,
    "const args = process.argv.slice(2);",
    "const operation = args[0] || '';",
    "if (operation === 'run') {",
    "  const value = process.env.SERVICE_TOKEN || '';",
    "  const sensitiveValueSha256 = createHash('sha256').update(value).digest('hex');",
    "  appendFileSync(callsPath, JSON.stringify({ operation, args, hasSensitiveValue: true, sensitiveValueSha256 }) + '\\n');",
    "  if (mode === 'failure') {",
    "    process.stderr.write('Error response from daemon: ' + value);",
    "    process.exit(125);",
    "  }",
    "  process.stdout.write('stdout:' + value + ':done');",
    "  process.stderr.write('stderr:' + value + ':done');",
    "  process.exit(0);",
    "}",
    "appendFileSync(callsPath, JSON.stringify({ operation, args, hasSensitiveValue: process.env.SERVICE_TOKEN !== undefined }) + '\\n');",
    "process.exit(0);"
  ].join("\n"), "utf8");
  chmodSync(runtime, 0o755);
  return { parentDir, baseDir, runtime, calls };
}

function readFakeRuntimeCalls(filePath: string): readonly FakeRuntimeCall[] {
  return readFileSync(filePath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as FakeRuntimeCall);
}
