import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileSubagentSessionStore, type SubagentSessionRecord } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { omegaToolCallEnv } from "./chat/tool-call-ancestry.js";
import { subagentCommand } from "./subagent-command.js";
import {
  hostSecretValues,
  redactSecretValues,
  redactSubagentSessionRecord,
  secretEnvNameStrength,
  subagentRedactionSecrets,
  subagentSandboxFromArgs
} from "./subagent-env-policy.js";
import { readStoreFileSync } from "../../../scripts/lib/store-text.mjs";

const SECRET = "sk-test-host-secret-0123456789";
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "omega-subagent-env-"));
  vi.stubEnv("OMEGA_TEST_HOST_API_KEY", SECRET);
  vi.stubEnv("OMEGA_TEST_PLAIN", "plain-value");
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

async function workerSees(extra: string[]): Promise<string> {
  const result = await subagentSandboxFromArgs(extra, dir).run({
    command: process.execPath,
    args: ["-e", "process.stdout.write(JSON.stringify({k: process.env.OMEGA_TEST_HOST_API_KEY ?? null, p: process.env.OMEGA_TEST_PLAIN ?? null, path: Boolean(process.env.PATH)}))"]
  });
  return result.stdout;
}

describe("subagent worker environment", () => {
  it("by default the worker does not see host variables, but keeps PATH", async () => {
    expect(JSON.parse(await workerSees([]))).toEqual({ k: null, p: null, path: true });
  });

  it("a worker and an agent's own shell command keep local-only mode, and see nothing of it when it is unset", async () => {
    const seen = async (): Promise<string> =>
      (await subagentSandboxFromArgs([], process.cwd()).run({ command: process.execPath, args: ["-e", "console.log(process.env.OMEGA_LOCAL_ONLY)"] })).stdout.trim();
    vi.stubEnv("OMEGA_LOCAL_ONLY", "1");
    try {
      expect(await seen()).toBe("1");
      expect(omegaToolCallEnv("omega chat")).toEqual({ OMEGA_TOOL_CALL: "omega chat", OMEGA_LOCAL_ONLY: "1" });
      vi.stubEnv("OMEGA_LOCAL_ONLY", undefined);
      expect(await seen()).toBe("undefined");
      expect(omegaToolCallEnv("omega chat")).toEqual({ OMEGA_TOOL_CALL: "omega chat" });
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("--pass-env copies one named variable; --inherit-env passes everything", async () => {
    expect(JSON.parse(await workerSees(["--pass-env", "OMEGA_TEST_PLAIN"]))).toEqual({ k: null, p: "plain-value", path: true });
    expect(JSON.parse(await workerSees(["--inherit-env"]))).toEqual({ k: SECRET, p: "plain-value", path: true });
  });

  it("refuses a --pass-env value that is not a variable name", () => {
    expect(() => subagentSandboxFromArgs(["--pass-env", "A=B"], dir)).toThrow(/Invalid --pass-env/);
  });

  it("redacts host secret values, and only those", () => {
    expect(hostSecretValues()).toContain(SECRET);
    expect(hostSecretValues()).not.toContain("plain-value");
    expect(redactSecretValues({ out: [`token=${SECRET}`], n: 1 }, [SECRET])).toEqual({ out: ["token=[redacted]"], n: 1 });
  });

  it("reads a secret word as the end of a name part, not anywhere in the name", () => {
    for (const name of ["ANTHROPIC_API_KEY", "APIKEY", "GH_TOKEN", "SECRET_KEY_BASE", "DB_PASSWORD", "PGPASSWD",
      "GOOGLE_APPLICATION_CREDENTIALS", "npm_config__authToken", "HTTP_AUTHORIZATION", "SESSION_COOKIE", "OPENAI_API_KEYS",
      "APP_SECRETS", "SMTP_PASSWORDS"]) {
      expect(secretEnvNameStrength(name), name).toBe("strong");
    }
    for (const name of ["npm_package_keywords_0", "MAX_TOKENS", "TOKENIZERS_PARALLELISM", "GIT_AUTHOR_NAME",
      "NODE_TLS_REJECT_UNAUTHORIZED", "SECURITYSESSIONID", "PATH"]) {
      expect(secretEnvNameStrength(name), name).toBeUndefined();
    }
    expect(secretEnvNameStrength("CLAUDE_CODE_CHILD_SESSION")).toBe("weak");
    expect(secretEnvNameStrength("XDG_SESSION_ID")).toBe("weak");
  });

  it("redacts a short secret only when it reached the worker, and never a short SESSION flag", () => {
    const host = {
      OMEGA_TEST_PASSWORD: "pw7test",
      AUTH_DISABLED: "1",
      CHILD_SESSION: "1",
      TERM_SESSION_ID: "w0t0p0:0123456789",
      LONG_TOKEN: "tok-0123456789",
      PLAIN: "plain-value"
    };
    // Not passed: only long secret-named host values, as before.
    expect(subagentRedactionSecrets([], undefined, host)).toEqual(["w0t0p0:0123456789", "tok-0123456789"]);
    expect(hostSecretValues(host)).toEqual(["w0t0p0:0123456789", "tok-0123456789"]);
    // --pass-env, --env and manifest refs (the worker's own env) add short values of strong names.
    expect(subagentRedactionSecrets(["--pass-env", "OMEGA_TEST_PASSWORD"], undefined, host)).toContain("pw7test");
    expect(subagentRedactionSecrets([], { DEPLOY_KEY: "k9" }, host)).toContain("k9");
    expect(subagentRedactionSecrets(["--pass-env", "PLAIN"], { MODE: "x" }, host)).not.toContain("plain-value");
    // --inherit-env: every strong name, however short; a short SESSION value is a flag, not a secret.
    const inherited = subagentRedactionSecrets(["--inherit-env"], undefined, host);
    expect(inherited).toEqual(expect.arrayContaining(["pw7test", "1"]));
    expect(subagentRedactionSecrets(["--inherit-env"], undefined, { CHILD_SESSION: "1" })).toEqual([]);
  });

  it("never rewrites a session's ids or timestamps, only its text", () => {
    const record = {
      id: "subagent_session_1a1",
      profileId: "cli_1",
      profileName: "shell 1",
      task: "say 1",
      runtime: "shell",
      status: "succeeded",
      createdAt: "2026-10-01T11:11:11.111Z",
      updatedAt: "2026-10-01T11:11:11.111Z",
      budget: { maxDurationMs: 1000 },
      parent: { traceId: "trace_1", runId: "run_1" },
      error: "exit 1",
      result: { id: "subagent_run_1", startedAt: "2026-10-01T11:11:11.111Z", stdout: "token=1", stderr: "", exitCode: 1 }
    } as unknown as SubagentSessionRecord;
    const redacted = redactSubagentSessionRecord(record, ["1"]) as unknown as typeof record & Record<string, any>;
    expect(redacted).toMatchObject({
      id: "subagent_session_1a1",
      profileId: "cli_1",
      createdAt: "2026-10-01T11:11:11.111Z",
      updatedAt: "2026-10-01T11:11:11.111Z",
      parent: { traceId: "trace_1", runId: "run_1" },
      task: "say [redacted]",
      error: "exit [redacted]",
      result: { id: "subagent_run_1", startedAt: "2026-10-01T11:11:11.111Z", stdout: "token=[redacted]", exitCode: 1 }
    });
  });

  it("redacts only free text: metadata ids, paths and short values in the command line stay as they are", () => {
    const id = "subagent_session_1a1b-2c3d";
    const metadata = {
      subagentSessionId: id,
      subagentSupervisorId: "subagent_supervisor_81f1",
      mailboxSessionId: "mailbox_session_1",
      mailboxDeliveryId: "delivery_1",
      mailboxMessageId: "message_1",
      mailboxThreadId: "thread_1",
      planId: "plan-1",
      workItemId: "item-1",
      workspace: "/tmp/ws-1"
    };
    const record = {
      id,
      supervisorId: "subagent_supervisor_81f1",
      profileId: "cli_shell",
      profileName: "shell 1",
      task: "say 1",
      runtime: "shell",
      status: "succeeded",
      createdAt: "2026-10-01T11:11:11.111Z",
      updatedAt: "2026-10-01T11:11:11.111Z",
      budget: { maxDurationMs: 1000 },
      cancelReason: "stop 1",
      error: "exit 1",
      metadata,
      result: {
        id: "subagent_run_1",
        command: "node",
        args: ["-e", "process.exit(1)"],
        cwd: "/tmp/ws-1",
        stdout: "token=1",
        stderr: "err 1",
        summary: "exit 1",
        evidence: { commandLine: ["node", "-e", "process.exit(1)"], sandboxMode: "local", taskPreview: "say 1", stdoutPreview: "token=1", stderrPreview: "err 1", stdoutBytes: 7, stderrBytes: 5 },
        metadata: { subagentSessionId: id }
      }
    } as unknown as SubagentSessionRecord;
    const redacted = redactSubagentSessionRecord(record, ["1"]) as unknown as Record<string, any>;
    expect(redacted.metadata).toEqual(metadata);
    expect(redacted.metadata.subagentSessionId).toBe(redacted.id);
    expect(redacted.supervisorId).toBe("subagent_supervisor_81f1");
    expect(redacted.profileName).toBe("shell 1");
    expect(redacted.result).toMatchObject({
      args: ["-e", "process.exit(1)"],
      cwd: "/tmp/ws-1",
      metadata: { subagentSessionId: id },
      stdout: "token=[redacted]",
      stderr: "err [redacted]",
      summary: "exit [redacted]",
      evidence: { commandLine: ["node", "-e", "process.exit(1)"], taskPreview: "say [redacted]", stdoutPreview: "token=[redacted]", stderrPreview: "err [redacted]" }
    });
    expect(redacted).toMatchObject({ task: "say [redacted]", error: "exit [redacted]", cancelReason: "stop [redacted]" });
  });

  it("redacts a credential-length secret from the worker's command line", () => {
    const record = {
      id: "subagent_session_x",
      task: "call the api",
      status: "succeeded",
      createdAt: "2026-10-01T11:11:11.111Z",
      updatedAt: "2026-10-01T11:11:11.111Z",
      budget: { maxDurationMs: 1000 },
      result: {
        id: "subagent_run_x",
        command: "curl",
        args: ["-H", `Authorization: Bearer ${SECRET}`],
        cwd: "/tmp/ws",
        stdout: "",
        stderr: "",
        summary: "ok",
        evidence: { commandLine: ["curl", "-H", `Authorization: Bearer ${SECRET}`], taskPreview: "", stdoutPreview: "", stderrPreview: "" }
      }
    } as unknown as SubagentSessionRecord;
    const saved = JSON.stringify(redactSubagentSessionRecord(record, [SECRET]));
    expect(saved).not.toContain(SECRET);
    expect(saved).toContain("Authorization: Bearer [redacted]");
  });

  it("omega subagent run --env DEPLOY_KEY=1 keeps the saved session's metadata ids intact", async () => {
    const store = path.join(dir, "short-env-sessions.json");
    const code = await subagentCommand([
      "run",
      "--command", process.execPath,
      "--arg", "-e",
      "--arg", "process.stdout.write('deploy=' + process.env.DEPLOY_KEY)",
      "--task", "print the deploy key",
      "--cwd", dir,
      "--env", "DEPLOY_KEY=1",
      "--store", store,
      "--json"
    ]);
    expect(code).toBe(0);
    const saved = await new FileSubagentSessionStore(store).list();
    expect(saved).toHaveLength(1);
    const session = saved[0]!;
    expect(session.metadata?.subagentSessionId).toBe(session.id);
    expect(session.metadata?.subagentSupervisorId).toBe(session.supervisorId);
    expect(session.result?.cwd).not.toContain("[redacted]");
    expect(session.result?.stdout).toBe("deploy=[redacted]");
  });

  it("omega subagent run --inherit-env keeps the session readable when a host flag is short", async () => {
    vi.stubEnv("OMEGA_TEST_CHILD_SESSION", "1");
    vi.stubEnv("OMEGA_TEST_AUTH_DISABLED", "1");
    const store = path.join(dir, "short-flag-sessions.json");
    const code = await subagentCommand([
      "run",
      "--command", process.execPath,
      "--arg", "-e",
      "--arg", "process.stdout.write('done')",
      "--task", "finish",
      "--cwd", dir,
      "--inherit-env",
      "--store", store,
      "--json"
    ]);
    expect(code).toBe(0);
    const saved = await new FileSubagentSessionStore(store).list();
    expect(saved).toHaveLength(1);
    expect(saved[0]!.id).toMatch(/^subagent_session_[0-9a-f-]{36}$/);
    expect(Number.isNaN(Date.parse(saved[0]!.createdAt))).toBe(false);
    expect(saved[0]!.result?.stdout).toBe("done");
  });

  it.each([
    ["--inherit-env"],
    ["--pass-env", "OMEGA_TEST_PASSWORD"]
  ])("omega subagent run %s redacts a short password from saved stdout and stderr", async (...flags) => {
    const password = "pw7test";
    vi.stubEnv("OMEGA_TEST_PASSWORD", password);
    const store = path.join(dir, "short-password-sessions.json");
    const code = await subagentCommand([
      "run",
      "--command", process.execPath,
      "--arg", "-e",
      "--arg", "process.stdout.write('password=' + process.env.OMEGA_TEST_PASSWORD); process.stderr.write('error-password=' + process.env.OMEGA_TEST_PASSWORD)",
      "--task", "print the synthetic password",
      "--cwd", dir,
      ...flags,
      "--store", store,
      "--json"
    ]);
    expect(code).toBe(0);
    const saved = readStoreFileSync(store);
    expect(saved).not.toContain(password);
    expect(saved).toContain("password=[redacted]");
    expect(saved).toContain("error-password=[redacted]");
  });

  it("omega subagent run's worker does not see a host secret by default", async () => {
    const store = path.join(dir, "default-sessions.json");
    const code = await subagentCommand([
      "run",
      "--command", process.execPath,
      "--arg", "-e",
      "--arg", "process.stdout.write('key=' + (process.env.OMEGA_TEST_HOST_API_KEY ?? 'unset'))",
      "--task", "print the key",
      "--cwd", dir,
      "--store", store,
      "--json"
    ]);
    expect(code).toBe(0);
    expect(readStoreFileSync(store)).toContain("key=unset");
  });

  it("omega subagent run --inherit-env saves no raw host secret in the session store", async () => {
    const store = path.join(dir, "sessions.json");
    const code = await subagentCommand([
      "run",
      "--command", process.execPath,
      "--arg", "-e",
      "--arg", "process.stdout.write('key=' + process.env.OMEGA_TEST_HOST_API_KEY)",
      "--task", "print the key",
      "--cwd", dir,
      "--inherit-env",
      "--store", store,
      "--json"
    ]);
    expect(code).toBe(0);
    const saved = readStoreFileSync(store);
    expect(saved).not.toContain(SECRET);
    expect(saved).toContain("key=[redacted]");
  });
});
