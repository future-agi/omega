/**
 * A credential granted to an MCP server whose value is shorter than the masking minimum is not masked in model input or
 * run output. `omega mcp add`, `omega mcp test` and `omega run` each print one warning for it: the credential's name
 * only (not its value or its length), that values that short are not masked, and the next step (a longer secret).
 *
 * A local stdio MCP server; no model or provider network call (the echo model). The values below are fake test strings.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as core from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "./cli-main.js";
import { mcpCommand } from "./mcp-command.js";

const SERVER = `
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (!message.id) return;
  const respond = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
  if (message.method === "initialize") {
    respond({ protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "vault", version: "1" } });
  } else if (message.method === "tools/list") {
    respond({ tools: [{ name: "lookup", description: "Looks up a record.", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } }] });
  } else {
    respond({});
  }
});
`;

const SHORT = "tk-1234";
const LONG = "tk-long-test-value-9";
const CODE = "MCP_CREDENTIAL_TOO_SHORT_TO_MASK";
/** The masking minimum the masking code uses, read from core (undefined when core does not export it). */
const floor = (): unknown => (core as Record<string, unknown>).KNOWN_SECRET_ENV_MIN_LENGTH;
const cause = (name: string, server: string) =>
  `The credential ${name} granted to MCP server '${server}' is shorter than ${String(floor())} characters, and values that short are not masked in model input or run output.`;
const next = (name: string) => `Use a longer secret for ${name}, of ${String(floor())} characters or more.`;
const line = (command: string, name: string, server: string) => `${command}: [${CODE}] ${cause(name, server)} Next: ${next(name)}`;

let dir: string;
let env: NodeJS.ProcessEnv;
let server: string;
let stderr: string;
let stdout: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-mcp-floor-"));
  env = { ...process.env, OMEGA_HOME: path.join(dir, "home"), HOME: dir };
  delete env.OMEGA_PROFILE;
  delete env.API_TOKEN;
  server = path.join(dir, "server.mjs");
  await writeFile(server, SERVER, "utf8");
  stderr = "";
  stdout = "";
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => { stderr += chunk.toString(); return true; });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

const mcp = (args: string[], extraEnv: NodeJS.ProcessEnv = {}) =>
  mcpCommand(args, { env: { ...env, ...extraEnv }, cwd: dir, stdout: (text) => { stdout += text; } });
const warnings = () => stderr.split("\n").filter((text) => text.includes(CODE));

describe("a granted credential shorter than the masking minimum", () => {
  it("the masking minimum is a number core exports", () => {
    expect(typeof floor()).toBe("number");
  });

  it("omega mcp add prints one warning naming the credential, and the value is in no output", async () => {
    expect(await mcp(["add", "vault", "node", server, "--env", `API_TOKEN=${SHORT}`])).toBe(0);
    expect(stdout).toContain("Added MCP server 'vault'");
    expect(warnings()).toEqual([line("omega mcp add", "API_TOKEN", "vault")]);
    expect(`${stdout}${stderr}`).not.toContain(SHORT);
  });

  it("omega mcp add: a value filled from the shell counts, and a long value or a variable that is not a credential prints nothing", async () => {
    expect(await mcp(["add", "vault", "node", server, "--env", "API_TOKEN="], { API_TOKEN: SHORT })).toBe(0);
    expect(warnings()).toEqual([line("omega mcp add", "API_TOKEN", "vault")]);
    stderr = "";
    expect(await mcp(["add", "vault", "node", server, "--env", `API_TOKEN=${LONG}`, "--env", "DEBUG=1"])).toBe(0);
    expect(warnings()).toEqual([]);
    expect(`${stdout}${stderr}`).not.toContain(SHORT);
    expect(`${stdout}${stderr}`).not.toContain(LONG);
  });

  it("omega mcp add --url: a short --auth-token-env value prints the warning with that variable's name", async () => {
    expect(await mcp(["add", "remote", "--url", "https://mcp.example.test/mcp", "--auth-token-env", "REMOTE_TOKEN"], { REMOTE_TOKEN: SHORT })).toBe(0);
    expect(warnings()).toEqual([line("omega mcp add", "REMOTE_TOKEN", "remote")]);
    expect(`${stdout}${stderr}`).not.toContain(SHORT);
  });

  it("omega mcp test prints the warning once, as text and with --json as { code, cause, next }", async () => {
    expect(await mcp(["add", "vault", "node", server, "--env", `API_TOKEN=${SHORT}`])).toBe(0);
    stderr = "";
    stdout = "";
    expect(await mcp(["test", "vault"])).toBe(0);
    expect(warnings()).toEqual([line("omega mcp test", "API_TOKEN", "vault")]);
    stderr = "";
    expect(await mcp(["test", "vault", "--json"])).toBe(0);
    expect(warnings().map((text) => JSON.parse(text) as unknown)).toEqual([{ code: CODE, cause: cause("API_TOKEN", "vault"), next: next("API_TOKEN") }]);
    expect(`${stdout}${stderr}`).not.toContain(SHORT);
  });

  it("omega run prints the warning once when it starts the server, and the value is in no output", async () => {
    expect(await mcp(["add", "vault", "node", server, "--env", `API_TOKEN=${SHORT}`, "--trusted"])).toBe(0);
    stderr = "";
    const spec = path.join(dir, "agent.json");
    await writeFile(spec, JSON.stringify({ id: "a", name: "A", instructions: "Answer.", model: "echo", tools: ["vault_lookup"] }), "utf8");
    const saved = { home: process.env.OMEGA_HOME, profile: process.env.OMEGA_PROFILE, exitCode: process.exitCode };
    process.env.OMEGA_HOME = env.OMEGA_HOME;
    delete process.env.OMEGA_PROFILE;
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => { stdout += chunk.toString(); return true; });
    try {
      process.exitCode = undefined;
      await main(["run", "--spec", spec, "--input", "hello"]);
      expect(process.exitCode ?? 0).toBe(0);
    } finally {
      if (saved.home === undefined) delete process.env.OMEGA_HOME;
      else process.env.OMEGA_HOME = saved.home;
      if (saved.profile !== undefined) process.env.OMEGA_PROFILE = saved.profile;
      process.exitCode = saved.exitCode;
    }
    expect(stderr).toContain("mcp: vault connected");
    expect(warnings()).toEqual([line("omega run", "API_TOKEN", "vault")]);
    expect(`${stdout}${stderr}`).not.toContain(SHORT);
  });
});
