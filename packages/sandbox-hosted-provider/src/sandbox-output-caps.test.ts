/**
 * J21-003: exercise both public Sandbox factories at the provider boundary, with no network or
 * processes. Lifecycle calls are stubbed; exec returns synthetic ASCII output with the provider's
 * per-stream cap and byte-count metadata. This tests adapter forwarding, not vendor execution.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SandboxExecResult, SandboxWorkspace } from "@omega/core";
import { HostedSandboxProvider } from "./provider.js";
import { createDaytonaSandbox, createE2BSandbox, createHostedSandbox } from "./sandbox.js";
import type { HostedBackend } from "./backend.js";

function cappedResult(stdout: string, stderr: string, cap: number): SandboxExecResult {
  return {
    exitCode: 0,
    stdout: stdout.slice(0, cap),
    stderr: stderr.slice(0, cap),
    durationMs: 1,
    timedOut: false,
    truncated: stdout.length > cap || stderr.length > cap,
    evidence: {
      command: ["synthetic-output"],
      cwd: "/hostedcap/workspace",
      exitCode: 0,
      durationMs: 1,
      metadata: { stdoutBytes: Buffer.byteLength(stdout, "utf8"), stderrBytes: Buffer.byteLength(stderr, "utf8") }
    }
  };
}

describe.each(["daytona", "e2b"] as const)("J21-003 %s Sandbox output caps", (service) => {
  const workspace: SandboxWorkspace = {
    id: "hostedcap-workspace",
    rootDir: "/hostedcap/workspace",
    providerId: `hosted-${service}`,
    createdAt: "2026-01-01T00:00:00.000Z"
  };

  beforeEach(() => {
    vi.spyOn(HostedSandboxProvider.prototype, "createWorkspace").mockResolvedValue(workspace);
    vi.spyOn(HostedSandboxProvider.prototype, "destroyWorkspace").mockResolvedValue(undefined);
    vi.spyOn(HostedSandboxProvider.prototype, "close").mockResolvedValue(undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  async function openSandbox(maxOutputBytes?: number) {
    const options = {
      apiKey: "synthetic-hostedcap-not-a-credential",
      apiUrl: "https://hostedcap.invalid",
      fetch: async (): Promise<never> => { throw new Error("This fixture must not make HTTP requests."); },
      ...(maxOutputBytes === undefined ? {} : { maxOutputBytes })
    };
    return service === "daytona"
      ? createDaytonaSandbox(options)
      : createE2BSandbox({ ...options, domain: "hostedcap.invalid" });
  }

  it("forwards the per-command cap and returns bounded stdout and stderr", async () => {
    const exec = vi.spyOn(HostedSandboxProvider.prototype, "exec").mockImplementation(async (_workspace, input) =>
      cappedResult("x".repeat(1000), "e".repeat(256), input.maxOutputBytes ?? 1_000_000));
    const sandbox = await openSandbox();
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    try {
      const result = await sandbox.run({
        command: "synthetic-output",
        maxOutputBytes: 8,
        onStdoutChunk: (chunk) => { stdoutChunks.push(chunk); },
        onStderrChunk: (chunk) => { stderrChunks.push(chunk); }
      });
      // BASE returns all 1000/256 bytes because exec never receives the requested 8-byte cap.
      expect(result.stdout).toBe("x".repeat(8));
      expect(result.stderr).toBe("e".repeat(8));
      expect(exec).toHaveBeenCalledWith(workspace, { command: "synthetic-output", maxOutputBytes: 8 });
      expect(result).toMatchObject({ truncated: true, stdoutTotalBytes: 1000, stderrTotalBytes: 256 });
      // Hosted callbacks still fire once per nonempty captured stream, not once per original byte.
      expect(stdoutChunks).toEqual([result.stdout]);
      expect(stderrChunks).toEqual([result.stderr]);
    } finally {
      await sandbox.dispose!();
    }
  });

  it.each(["stdout", "stderr"] as const)("preserves provider-default %s truncation and byte counts", async (stream) => {
    const providerResult = cappedResult(stream === "stdout" ? "x".repeat(256) : "ok", stream === "stderr" ? "e".repeat(256) : "", 64);
    const exec = vi.spyOn(HostedSandboxProvider.prototype, "exec").mockResolvedValue(providerResult);
    const sandbox = await openSandbox(64);
    try {
      const result = await sandbox.run({ command: "synthetic-output" });
      expect(result[stream]).toHaveLength(64);
      // BASE keeps the byte count but drops this flag, even without a per-command override.
      expect(result.truncated).toBe(true);
      expect(result.stdoutTotalBytes).toBe(stream === "stdout" ? 256 : undefined);
      expect(result.stderrTotalBytes).toBe(stream === "stderr" ? 256 : undefined);
      expect(result.stdout).toBe(providerResult.stdout);
      expect(result.stderr).toBe(providerResult.stderr);
      expect(exec).toHaveBeenCalledWith(workspace, { command: "synthetic-output" });
    } finally {
      await sandbox.dispose!();
    }
  });

  it("never raises the configured cap for a larger per-command request", async () => {
    const exec = vi.spyOn(HostedSandboxProvider.prototype, "exec").mockImplementation(async (_workspace, input) =>
      cappedResult("x".repeat(1000), "e".repeat(256), input.maxOutputBytes ?? 100));
    const sandbox = await openSandbox(100);
    try {
      const result = await sandbox.run({ command: "synthetic-output", maxOutputBytes: 100_000 });
      // Round one forwards 100000, removing the operator's 100-byte cap and its truncation note.
      expect(result.stdout).toBe("x".repeat(100));
      expect(result.stderr).toBe("e".repeat(100));
      expect(exec).toHaveBeenCalledWith(workspace, { command: "synthetic-output", maxOutputBytes: 100 });
      expect(result).toMatchObject({ truncated: true, stdoutTotalBytes: 1000, stderrTotalBytes: 256 });
    } finally {
      await sandbox.dispose!();
    }
  });

  it("lowers an explicit provider cap for one command without changing later commands", async () => {
    const exec = vi.spyOn(HostedSandboxProvider.prototype, "exec").mockImplementation(async (_workspace, input) =>
      cappedResult("x".repeat(1000), "e".repeat(256), input.maxOutputBytes ?? 100));
    const sandbox = await openSandbox(100);
    try {
      const lower = await sandbox.run({ command: "synthetic-output", maxOutputBytes: 8 });
      expect(lower).toMatchObject({ stdout: "x".repeat(8), stderr: "e".repeat(8), truncated: true, stdoutTotalBytes: 1000, stderrTotalBytes: 256 });
      const larger = await sandbox.run({ command: "synthetic-output", maxOutputBytes: 100_000 });
      expect(larger).toMatchObject({ stdout: "x".repeat(100), stderr: "e".repeat(100), truncated: true, stdoutTotalBytes: 1000, stderrTotalBytes: 256 });
      const omitted = await sandbox.run({ command: "synthetic-output" });
      expect(omitted).toEqual(larger);
      expect(exec).toHaveBeenNthCalledWith(1, workspace, { command: "synthetic-output", maxOutputBytes: 8 });
      expect(exec).toHaveBeenNthCalledWith(2, workspace, { command: "synthetic-output", maxOutputBytes: 100 });
      expect(exec).toHaveBeenNthCalledWith(3, workspace, { command: "synthetic-output" });
    } finally {
      await sandbox.dispose!();
    }
  });

  it("keeps the complete-output shape and leaves an omitted command cap unset", async () => {
    const exec = vi.spyOn(HostedSandboxProvider.prototype, "exec").mockResolvedValue(cappedResult("ok", "", 64));
    const sandbox = await openSandbox(64);
    try {
      const result = await sandbox.run({ command: "synthetic-output" });
      expect(result).toEqual({ exitCode: 0, stdout: "ok", stderr: "", timedOut: false });
      expect(Object.hasOwn(result, "truncated")).toBe(false);
      expect(Object.hasOwn(result, "stdoutTotalBytes")).toBe(false);
      expect(Object.hasOwn(result, "stderrTotalBytes")).toBe(false);
      expect(exec).toHaveBeenCalledWith(workspace, { command: "synthetic-output" });
    } finally {
      await sandbox.dispose!();
    }
  });
});

/**
 * The real provider's script builder, result parser and adapter run against an in-memory backend.
 * Only the shell output is synthetic: the backend reads the generated cap and nonce and returns
 * their framed ASCII output. No script, process or HTTP request is executed by this fixture.
 */
function syntheticOutputBackend(): HostedBackend {
  return {
    service: "synthetic-hostedcap",
    networkBlocked: true,
    async create() { return "synthetic-machine"; },
    async run(_sandboxId, { script }) {
      if (script.startsWith("mkdir -p ")) return { exitCode: 0, output: "/hostedcap/workspace\n" };
      if (script.startsWith("rm -rf -- ")) return { exitCode: 0, output: "" };
      const nonce = /D=\/tmp\/omega-([0-9a-f]+)/.exec(script)?.[1];
      const capText = /head -c (\d+) "\$D\/out"/.exec(script)?.[1];
      if (nonce === undefined || capText === undefined) throw new Error("Expected a framed hosted exec script.");
      const cap = Number(capText);
      const stdout = "x".repeat(1000);
      const stderr = "e".repeat(256);
      return {
        exitCode: 0,
        output: [
          `${nonce}:EXIT:0`,
          `${nonce}:OUTSIZE:${stdout.length}`,
          `${nonce}:ERRSIZE:${stderr.length}`,
          `${nonce}:OUT:${Buffer.from(stdout.slice(0, cap)).toString("base64")}`,
          `${nonce}:ERR:${Buffer.from(stderr.slice(0, cap)).toString("base64")}`
        ].join("\n")
      };
    },
    async writeFile() { throw new Error("This fixture does not write files."); },
    async readFile() { throw new Error("This fixture does not read files."); },
    async remove() {}
  };
}

describe("J21-003 real hosted provider with synthetic output", () => {
  it("applies the lower command cap without raising the configured Sandbox ceiling", async () => {
    const provider = new HostedSandboxProvider({ backend: syntheticOutputBackend(), maxOutputBytes: 100 });
    const sandbox = await createHostedSandbox(provider, { closeProvider: true });
    try {
      for (const [requested, kept] of [[8, 8], [200, 100], [100, 100]] as const) {
        const result = await sandbox.run({ command: "synthetic-output", maxOutputBytes: requested });
        expect(result).toMatchObject({
          stdout: "x".repeat(kept), stderr: "e".repeat(kept),
          truncated: true, stdoutTotalBytes: 1000, stderrTotalBytes: 256
        });
      }
      const omitted = await sandbox.run({ command: "synthetic-output" });
      expect(omitted).toMatchObject({
        stdout: "x".repeat(100), stderr: "e".repeat(100),
        truncated: true, stdoutTotalBytes: 1000, stderrTotalBytes: 256
      });
    } finally {
      await sandbox.dispose!();
    }
  });

  it("preserves direct provider exec overrides without changing its configured default", async () => {
    const provider = new HostedSandboxProvider({ backend: syntheticOutputBackend(), maxOutputBytes: 100 });
    try {
      const workspace = await provider.createWorkspace();
      // A direct provider exec is not a Sandbox.run; its existing cap remains an overridable default.
      const override = await provider.exec(workspace, { command: "synthetic-output", maxOutputBytes: 200 });
      expect(override).toMatchObject({ stdout: "x".repeat(200), stderr: "e".repeat(200), truncated: true });
      expect(override.evidence.metadata).toMatchObject({ stdoutBytes: 1000, stderrBytes: 256 });
      const omitted = await provider.exec(workspace, { command: "synthetic-output" });
      expect(omitted).toMatchObject({ stdout: "x".repeat(100), stderr: "e".repeat(100), truncated: true });
      await provider.destroyWorkspace(workspace);
    } finally {
      await provider.close();
    }
  });
});
