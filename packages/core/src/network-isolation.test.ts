import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Sandbox, ToolDefinition, ToolExecutionContext, JsonObject } from "./types.js";
import {
  detectShellNetworkIsolation,
  OMEGA_SHELL_NETWORK_ISOLATION_PROTOCOL,
  SHELL_NETWORK_ISOLATION_SIGNATURES,
} from "./network-isolation.js";
import { createBaselineBashTools } from "./baseline-bash-tools.js";
import { createCorePersonalTools } from "./personal-tools.js";

describe("detectShellNetworkIsolation", () => {
  it("fires on curl's could-not-resolve-host (the measured network-none failure)", () => {
    const notice = detectShellNetworkIsolation({
      exitCode: 6,
      stdout: "",
      stderr: "curl: (6) Could not resolve host: en.wikipedia.org",
    });
    expect(notice?.protocol).toBe(OMEGA_SHELL_NETWORK_ISOLATION_PROTOCOL);
    expect(notice?.status).toBe("network-unavailable");
    expect(notice?.signature).toBe("could not resolve host");
    expect(notice?.message).toContain("no outbound network");
    expect(notice?.requiredStrategyChange).toContain("browser_open");
  });

  it("fires on wget and resolver variants, stdout included", () => {
    for (const [stream, text] of [
      ["stderr", "wget: unable to resolve host address 'example.com'"],
      ["stderr", "ping: example.com: Name or service not known"],
      ["stderr", "Error: getaddrinfo ENOTFOUND api.example.com"],
      ["stdout", "curl: (7) connect: Network is unreachable"],
      ["stderr", "ssh: Could not resolve hostname x: nodename nor servname provided"],
    ] as const) {
      const notice = detectShellNetworkIsolation({
        exitCode: 1,
        stdout: stream === "stdout" ? text : "",
        stderr: stream === "stderr" ? text : "",
      });
      expect(notice, text).toBeDefined();
    }
  });

  it("stays silent on success, on timeouts, and on ordinary application failures", () => {
    // Success: output mentioning a signature is not a failure (e.g. grep found the text in a log).
    expect(detectShellNetworkIsolation({ exitCode: 0, stdout: "Could not resolve host", stderr: "" })).toBeUndefined();
    // Timeout: a hang has many causes; never claim isolation.
    expect(
      detectShellNetworkIsolation({ exitCode: 137, stdout: "", stderr: "", timedOut: true }),
    ).toBeUndefined();
    // Ordinary application errors carry no isolation signature.
    expect(detectShellNetworkIsolation({ exitCode: 1, stdout: "", stderr: "grep: no such file" })).toBeUndefined();
    expect(detectShellNetworkIsolation({ exitCode: 22, stdout: "", stderr: "curl: (22) The requested URL returned error: 404" })).toBeUndefined();
  });

  it("every signature is lowercase (matching is case-insensitive via lowercased haystack)", () => {
    for (const sig of SHELL_NETWORK_ISOLATION_SIGNATURES) expect(sig).toBe(sig.toLowerCase());
  });
});

// Wiring: the notice must reach the MODEL-FACING tool result of the two shell-shaped tools the
// GAIA lane mounts (shell, terminal_exec) plus fetch_url. A scripted sandbox stands in for the
// network-none container — the tool layer is what assembles the result the model reads.
function scriptedSandbox(root: string, runResult: { exitCode: number; stdout: string; stderr: string }): Sandbox {
  return {
    mode: "local",
    async run() {
      return { ...runResult, timedOut: false };
    },
    async readFile() { throw new Error("unused"); },
    async writeFile() { throw new Error("unused"); },
    async listFiles() { return []; },
    async deleteFile() { throw new Error("unused"); },
  } as unknown as Sandbox;
}

describe("network-isolation advisory on tool results", () => {
  let root: string;
  const RESOLVER_FAILURE = { exitCode: 6, stdout: "", stderr: "curl: (6) Could not resolve host: example.com" };

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "omega-net-isolation-"));
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const runTool = async (tool: ToolDefinition, input: JsonObject, runResult: typeof RESOLVER_FAILURE) =>
    (await tool.execute(input, {
      sandbox: scriptedSandbox(root, runResult),
    } as unknown as ToolExecutionContext)) as Record<string, unknown>;

  it("shell: a could-not-resolve-host failure carries the networkIsolation advisory", async () => {
    const shell = createBaselineBashTools().find((t) => t.name === "shell")!;
    const res = await runTool(shell, { command: "curl -fsSL https://example.com" }, RESOLVER_FAILURE);
    const notice = res.networkIsolation as { protocol: string; status: string } | undefined;
    expect(notice?.protocol).toBe(OMEGA_SHELL_NETWORK_ISOLATION_PROTOCOL);
    expect(notice?.status).toBe("network-unavailable");
    // The raw result is untouched — advisory only, nothing blocked or rewritten.
    expect(res.exitCode).toBe(6);
    expect(res.stderr).toContain("Could not resolve host");
  });

  it("shell: a non-network failure carries NO advisory", async () => {
    const shell = createBaselineBashTools().find((t) => t.name === "shell")!;
    const res = await runTool(shell, { command: "false" }, { exitCode: 1, stdout: "", stderr: "" });
    expect(res.networkIsolation).toBeUndefined();
  });

  it("terminal_exec: a resolver failure carries the networkIsolation advisory", async () => {
    const terminalExec = createCorePersonalTools({ permissionEnforcement: false }).find((t) => t.name === "terminal_exec")!;
    const res = await runTool(terminalExec, { command: "curl", args: ["https://example.com"] }, RESOLVER_FAILURE);
    const notice = res.networkIsolation as { protocol: string } | undefined;
    expect(notice?.protocol).toBe(OMEGA_SHELL_NETWORK_ISOLATION_PROTOCOL);
  });

  it("fetch_url: a resolver failure carries the networkIsolation advisory", async () => {
    // fetch_url resolves the host before the sandbox runs curl; this resolver answers without the network (the
    // address is example.com's, and the scripted sandbox never connects to it).
    const fetchUrl = createBaselineBashTools({ fetchUrlResolve: async () => [{ address: "93.184.215.14", family: 4 }] })
      .find((t) => t.name === "fetch_url")!;
    const res = await runTool(fetchUrl, { url: "https://example.com" }, RESOLVER_FAILURE);
    const notice = res.networkIsolation as { protocol: string } | undefined;
    expect(notice?.protocol).toBe(OMEGA_SHELL_NETWORK_ISOLATION_PROTOCOL);
    expect(res.ok).toBe(false);
  });
});
