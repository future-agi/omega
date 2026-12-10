import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// `omega run` with a key set but no network: the run's model call fails inside Node's fetch, and the terminal shows
// which host was not reached, the network code, what to check and the troubleshooting page, the same sentence the
// quickstart example prints. Real `omega` processes against the built CLI with a fresh HOME, OMEGA_HOME and
// OMEGA_BRAIN_DIR; a preload replaces fetch so every request fails the way Node's fetch fails offline, and nothing
// leaves the machine.

const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const LINK = "https://docs.futureagi.com/docs/omega/help/troubleshooting/model-provider-errors#typeerror-fetch-failed";
const KEY_LINK = "https://docs.futureagi.com/docs/omega/help/troubleshooting/models-and-keys#the-model-provider-refused-the-key-401-or-403";
const DEBUG_TAIL = " Run with --debug for the full error.";
const FAKE_KEY = "sk-ant-fake-offline-walk-4c1d9e";
const PRELOAD = `
const code = process.env.OFFLINE_CODE ?? "ENOTFOUND";
globalThis.fetch = async (input) => {
  const host = new URL(input instanceof Request ? input.url : String(input)).hostname;
  if (code === "AGGREGATE") {
    const attempt = (address) => Object.assign(new Error("connect ECONNREFUSED " + address + ":443"), { code: "ECONNREFUSED", address, port: 443 });
    throw new TypeError("fetch failed", { cause: new AggregateError([attempt("::1"), attempt("127.0.0.1")]) });
  }
  if (code === "UND_ERR_SOCKET") {
    const socket = { localAddress: "10.0.0.2", localPort: 50000, remoteAddress: "192.0.2.10", remotePort: 443, remoteFamily: "IPv4" };
    throw new TypeError("fetch failed", { cause: Object.assign(new Error("other side closed"), { name: "SocketError", code, socket }) });
  }
  if (code === "UND_ERR_CONNECT_TIMEOUT") {
    const message = "Connect Timeout Error (attempted address: " + host + ":443, timeout: 10000ms)";
    throw new TypeError("fetch failed", { cause: Object.assign(new Error(message), { name: "ConnectTimeoutError", code }) });
  }
  if (code === "ECONNRESET" || code === "EPIPE") {
    throw new TypeError("fetch failed", { cause: Object.assign(new Error((code === "EPIPE" ? "write " : "read ") + code), { code, syscall: code === "EPIPE" ? "write" : "read" }) });
  }
  const cause = code === "ENOTFOUND" || code === "EAI_AGAIN"
    ? Object.assign(new Error("getaddrinfo " + code + " " + host), { code, syscall: "getaddrinfo", hostname: host })
    : Object.assign(new Error("connect " + code + " 192.0.2.10:443"), { code, syscall: "connect", address: "192.0.2.10", port: 443 });
  throw new TypeError("fetch failed", { cause });
};
`;

interface CliRun {
  readonly code: number | null;
  readonly out: string;
  readonly err: string;
}

let scratch = "";
let preload = "";

beforeAll(() => {
  scratch = mkdtempSync(path.join(tmpdir(), "omega-run-offline-"));
  preload = path.join(scratch, "offline-preload.mjs");
  writeFileSync(preload, PRELOAD);
  writeFileSync(path.join(scratch, "omega.agent.json"), `${JSON.stringify({ id: "walk", name: "Walk", instructions: "Say hello.", model: "echo" })}\n`);
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** What each code reads as in the sentence (the r5 tests pin the full set). */
const MEANING: Record<string, string> = {
  ENOTFOUND: "the name did not resolve (ENOTFOUND), so you look offline or DNS is blocked",
  EAI_AGAIN: "the name did not resolve (EAI_AGAIN), so you look offline or DNS is blocked",
  ECONNREFUSED: "the connection was refused (ECONNREFUSED), so nothing listens there or a firewall refuses it",
  ETIMEDOUT: "the connection timed out (ETIMEDOUT), so the network is down or slow, or a firewall drops it",
  UND_ERR_CONNECT_TIMEOUT: "the connection timed out (UND_ERR_CONNECT_TIMEOUT), so the network is down or slow, or a firewall drops it",
  ECONNRESET: "the connection was closed (ECONNRESET), so a proxy, firewall or VPN may be cutting it",
  EPIPE: "the connection was closed (EPIPE), so a proxy, firewall or VPN may be cutting it",
  UND_ERR_SOCKET: "the connection was closed (UND_ERR_SOCKET), so a proxy, firewall or VPN may be cutting it",
  EHOSTUNREACH: "there is no route to it (EHOSTUNREACH), so you look offline or the network blocks it",
  ENETUNREACH: "there is no route to it (ENETUNREACH), so you look offline or the network blocks it"
};
// The product reads proxy variables only on Node 22.21+ and 24+ (nodeReadsProxyVariables in model-network-error.ts);
// these cases follow the running Node's answer to that same probe.
const [NODE_MAJOR = 0, NODE_MINOR = 0] = process.versions.node.split(".").map(Number);
const NODE_READS_PROXY = NODE_MAJOR >= 24 || (NODE_MAJOR === 22 && NODE_MINOR >= 21);
const UNUSED_FIX = NODE_READS_PROXY ? "run with NODE_USE_ENV_PROXY=1." : "NODE_USE_ENV_PROXY=1 needs Node 22.21 or later.";

const sentence = (host: string, code: string, check = "Check your network or proxy, then run again.") => `Could not reach ${host}: ${MEANING[code]}. ${check} See ${LINK}.`;

/** Runs `omega run` on Anthropic with a fake key, every fetch failing with `offlineCode`. */
async function runOffline(offlineCode: string, extraArgs: readonly string[] = [], extraEnv: Record<string, string> = {}): Promise<CliRun> {
  const home = mkdtempSync(path.join(scratch, "home-"));
  const child = spawn(
    process.execPath,
    ["--import", preload, CLI, "run", "--spec", "omega.agent.json", "--input", "hi", "--backend", "anthropic", "--model", "claude-sonnet-4-6", ...extraArgs],
    {
      cwd: scratch,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: path.join(home, "home"),
        OMEGA_HOME: path.join(home, "omega-home"),
        OMEGA_BRAIN_DIR: path.join(home, "brain"),
        OMEGA_NO_UPDATE_CHECK: "1",
        FUTURE_AGI_LICENSE_URL: "http://127.0.0.1:9",
        NO_COLOR: "1",
        NODE_NO_WARNINGS: "1",
        ANTHROPIC_API_KEY: FAKE_KEY,
        OFFLINE_CODE: offlineCode,
        ...extraEnv
      },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString("utf8")));
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  return { code, out, err };
}

describe("omega run with a key set and no network", () => {
  it.each([
    ["ENOTFOUND", "api.anthropic.com"],
    ["EAI_AGAIN", "api.anthropic.com"],
    ["ECONNREFUSED", "192.0.2.10:443"],
    ["ETIMEDOUT", "192.0.2.10:443"]
  ])("%s: names the host, the code, what to check and the troubleshooting page", async (offlineCode, host) => {
    const run = await runOffline(offlineCode);
    expect(run.code, run.err).toBe(1);
    expect(run.err.trimEnd().split("\n").at(-1)).toBe(`${sentence(host, offlineCode)}${DEBUG_TAIL}`);
    expect(run.err).not.toMatch(/^fetch failed$/mu);
    expect(`${run.out}${run.err}`).not.toContain(FAKE_KEY);
  }, 120_000);

  it("a refused connection on every address names the first one, an IPv6 address in brackets", async () => {
    const run = await runOffline("AGGREGATE");
    expect(run.code, run.err).toBe(1);
    expect(run.err.trimEnd().split("\n").at(-1)).toBe(`${sentence("[::1]:443", "ECONNREFUSED")}${DEBUG_TAIL}`);
  }, 120_000);

  it.each([
    ["ECONNRESET", "the model provider"],
    ["EPIPE", "the model provider"],
    ["EHOSTUNREACH", "192.0.2.10:443"],
    ["ENETUNREACH", "192.0.2.10:443"],
    ["UND_ERR_SOCKET", "192.0.2.10:443"],
    ["UND_ERR_CONNECT_TIMEOUT", "api.anthropic.com:443"]
  ])("%s: a socket error names the host and the code instead of fetch failed", async (offlineCode, host) => {
    const run = await runOffline(offlineCode);
    expect(run.code, run.err).toBe(1);
    expect(run.err.trimEnd().split("\n").at(-1)).toBe(`${sentence(host, offlineCode)}${DEBUG_TAIL}`);
    expect(run.err).not.toMatch(/^fetch failed$/mu);
  }, 120_000);

  it("with a proxy variable set and Node using it, the line names the proxy as a possible cause and not its address", async () => {
    const run = await runOffline("ECONNREFUSED", [], { HTTPS_PROXY: "http://proxy-user:proxy-pass@127.0.0.1:9", NODE_USE_ENV_PROXY: "1" });
    expect(run.code, run.err).toBe(1);
    // A Node that does not read the proxy variables leaves the plain check and names the variable as unused.
    const expected = NODE_READS_PROXY
      ? sentence("192.0.2.10:443", "ECONNREFUSED", "HTTPS_PROXY is set, so the proxy may be the cause: check that it is running and reachable, then run again.")
      : `${sentence("192.0.2.10:443", "ECONNREFUSED")} HTTPS_PROXY is set but unused: ${UNUSED_FIX}`;
    expect(run.err.trimEnd().split("\n").at(-1)).toBe(`${expected}${DEBUG_TAIL}`);
    expect(run.err).not.toContain("127.0.0.1:9");
    expect(run.err).not.toContain("proxy-pass");
  }, 120_000);

  it("with a proxy variable set but not used by Node, the line keeps the plain check and ends by naming the variable", async () => {
    const run = await runOffline("ECONNREFUSED", [], { HTTPS_PROXY: "http://127.0.0.1:9" });
    expect(run.code, run.err).toBe(1);
    expect(run.err.trimEnd().split("\n").at(-1)).toBe(`${sentence("192.0.2.10:443", "ECONNREFUSED")} HTTPS_PROXY is set but unused: ${UNUSED_FIX}${DEBUG_TAIL}`);
  }, 120_000);

  it("with a proxy variable set and Node using it, a failure with another code adds a line that names the proxy", async () => {
    const run = await runOffline("EPROTO", [], { HTTP_PROXY: "http://127.0.0.1:9", NODE_USE_ENV_PROXY: "1" });
    expect(run.code, run.err).toBe(1);
    if (NODE_READS_PROXY) expect(run.err).toContain("HTTP_PROXY is set, so the proxy may be why the model call failed.");
    else {
      expect(run.err).not.toContain("so the proxy may be why the model call failed");
      expect(run.err).not.toContain("HTTP_PROXY");
    }
    expect(run.err).toContain("fetch failed");
    expect(run.err).not.toContain("127.0.0.1:9");
  }, 120_000);

  it("--debug prints the plain line, the error's class, its causes and the stack, and no key", async () => {
    const run = await runOffline("ENOTFOUND", ["--debug"]);
    expect(run.code, run.err).toBe(1);
    const lines = run.err.trimEnd().split("\n");
    const first = lines.findIndex((line) => line.startsWith("Could not reach api.anthropic.com: the name did not resolve (ENOTFOUND)"));
    expect(first, run.err).toBeGreaterThanOrEqual(0);
    expect(lines[first + 1]).toBe("Network: host api.anthropic.com, proxy none, DNS lookup failed (ENOTFOUND)");
    expect(lines[first + 2]).toBe("TypeError: fetch failed");
    expect(lines).toContain("Cause: getaddrinfo ENOTFOUND api.anthropic.com (code ENOTFOUND)");
    const stack = lines.indexOf("Stack:");
    expect(stack, run.err).toBeGreaterThan(first);
    expect(lines[stack + 1]).toMatch(/^\s+at /u);
    expect(`${run.out}${run.err}`).not.toContain(FAKE_KEY);
  }, 120_000);

  it("--debug on another failure prints its class and message, not the refusal of an unknown flag", async () => {
    const run = await runOffline("EPROTO", ["--debug"]);
    expect(run.code, run.err).toBe(1);
    expect(run.err).not.toContain("unknown flag --debug");
    expect(run.err).toMatch(/^TypeError: fetch failed$/mu);
    expect(run.err).toMatch(/^Cause: connect EPROTO 192\.0\.2\.10:443 \(code EPROTO\)$/mu);
  }, 120_000);

  it("a transport failure with another code keeps its own message", async () => {
    const run = await runOffline("EPROTO");
    expect(run.code, run.err).toBe(1);
    expect(run.err).not.toContain("Could not reach");
    expect(run.err).toContain("fetch failed");
  }, 120_000);
});

// A provider's 401 or 403 in `omega run`: the vendor's JSON used to be printed raw ("Model provider gpt-4o failed: 401 {...}").
// The library's own key errors read as one plain line; `omega run` prints the same line, and the vendor's reply only with --debug.
const REFUSE_PRELOAD = `
const status = Number(process.env.REFUSE_STATUS ?? "401");
globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: "Incorrect API key provided.", type: "invalid_request_error", param: null, code: "invalid_api_key" } }),
  { status, headers: { "content-type": "application/json" } });
`;

async function runRefused(status: number, extraArgs: readonly string[] = [], backend = ["openai", "gpt-4o"]): Promise<CliRun> {
  const refuse = path.join(scratch, "refuse-preload.mjs");
  writeFileSync(refuse, REFUSE_PRELOAD);
  const home = mkdtempSync(path.join(scratch, "home-"));
  const child = spawn(process.execPath, ["--import", refuse, CLI, "run", "--spec", "omega.agent.json", "--input", "hi", "--backend", backend[0]!, "--model", backend[1]!, ...extraArgs], {
    cwd: scratch,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: path.join(home, "home"), OMEGA_HOME: path.join(home, "omega-home"), OMEGA_BRAIN_DIR: path.join(home, "brain"),
      OMEGA_NO_UPDATE_CHECK: "1", FUTURE_AGI_LICENSE_URL: "http://127.0.0.1:9", NO_COLOR: "1", NODE_NO_WARNINGS: "1",
      OPENAI_API_KEY: "sk-fake-refused-walk-4c1d9e", REFUSE_STATUS: String(status)
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => (err += chunk.toString("utf8")));
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  return { code, out, err };
}

describe("omega run with a key the vendor refuses", () => {
  it.each([401, 403])("%i: one plain line names the vendor, the variable and the fix, and keeps the vendor's JSON out of the terminal", async (status) => {
    const run = await runRefused(status);
    expect(run.code, run.err).toBe(1);
    expect(run.err.trimEnd().split("\n").at(-1)).toBe(
      `OpenAI refused the key (${status}: Incorrect API key provided). Set OPENAI_API_KEY to a valid key and run again. See ${KEY_LINK}. Check it: \`omega provider check openai/gpt-4o --live\`.${DEBUG_TAIL}`
    );
    expect(run.err).not.toContain("invalid_request_error");
    expect(run.err).not.toMatch(/Model provider \S+ failed/u);
    expect(`${run.out}${run.err}`).not.toContain("sk-fake-refused-walk-4c1d9e");
  }, 120_000);

  it("--debug adds the vendor's reply, the status beside it, a short stack and the count of frames it hides", async () => {
    const run = await runRefused(401, ["--debug"]);
    expect(run.code, run.err).toBe(1);
    const lines = run.err.trimEnd().split("\n");
    expect(lines[0]).toMatch(/^ModelProviderHttpError: OpenAI refused the key \(401: Incorrect API key provided\)\./u);
    expect(lines).toContain("HTTP status: 401");
    // The vendor's JSON is printed as it came, as the error's Cause: nothing is added to it and `status` is its own line.
    const reply = lines.find((line) => line.includes("invalid_request_error"));
    expect(reply, run.err).toBeDefined();
    expect(reply).toMatch(/^Cause: Model provider \S+ failed: 401 \{/u);
    expect(reply).toContain('"param":null');
    expect(reply).not.toContain('"status"');
    const stack = lines.indexOf("Stack:");
    expect(stack, run.err).toBeGreaterThan(0);
    const frames = lines.slice(stack + 1).filter((line) => /^\s+at /u.test(line));
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.length).toBeLessThanOrEqual(4);
    expect(lines.at(-1), run.err).toMatch(/^\s+\d+ internal frames hidden$/u);
    expect(`${run.out}${run.err}`).not.toContain("sk-fake-refused-walk-4c1d9e");
  }, 120_000);
});
