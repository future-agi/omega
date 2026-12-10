import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { modelErrorDebugView, modelNetworkErrorSentence } from "./model-network-error.js";

// Quickstart r5, fixes 4, 3 and 5b: the network code in words, a proxy Node ignores named on the same line, and the
// `Network:` line of --debug. Unit tests on the print functions, then real `omega run` processes against the built CLI
// with a preload whose fetch fails offline. Fakes only: nothing leaves the machine, and the key is a fake value.

const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const LINK = "https://docs.futureagi.com/docs/omega/help/troubleshooting/model-provider-errors#typeerror-fetch-failed";
const HINT = "Run with --debug for the full error.";
const FAKE_KEY = "sk-ant-fake-r5-offline-walk-77e1";
// The product reads proxy variables only on Node 22.21+ and 24+ (nodeReadsProxyVariables in model-network-error.ts);
// these cases follow the running Node's answer to that same probe.
const [NODE_MAJOR = 0, NODE_MINOR = 0] = process.versions.node.split(".").map(Number);
const NODE_READS_PROXY = NODE_MAJOR >= 24 || (NODE_MAJOR === 22 && NODE_MINOR >= 21);
const UNUSED_FIX = NODE_READS_PROXY ? "run with NODE_USE_ENV_PROXY=1." : "NODE_USE_ENV_PROXY=1 needs Node 22.21 or later.";

/** Runs `fn` as if the running Node were `version`, for the product's Node-version probe. */
function withNodeVersion<T>(version: string, fn: () => T): T {
  const original = Object.getOwnPropertyDescriptor(process.versions, "node")!;
  Object.defineProperty(process.versions, "node", { value: version, configurable: true, enumerable: true });
  try {
    return fn();
  } finally {
    Object.defineProperty(process.versions, "node", original);
  }
}

const PROXY_URL = "http://user:s3cret@proxy.example:3128";

const EXPLAIN: Record<string, string> = {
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
const RESULT: Record<string, string> = {
  ENOTFOUND: "DNS lookup failed (ENOTFOUND)",
  EAI_AGAIN: "DNS lookup failed (EAI_AGAIN)",
  ECONNREFUSED: "connect refused (ECONNREFUSED)",
  ETIMEDOUT: "connect timed out (ETIMEDOUT)",
  UND_ERR_CONNECT_TIMEOUT: "connect timed out (UND_ERR_CONNECT_TIMEOUT)",
  ECONNRESET: "connection closed (ECONNRESET)",
  EPIPE: "connection closed (EPIPE)",
  UND_ERR_SOCKET: "connection closed (UND_ERR_SOCKET)",
  EHOSTUNREACH: "no route to host (EHOSTUNREACH)",
  ENETUNREACH: "no route to host (ENETUNREACH)"
};

/** The error Node's fetch rejects with for `code`, built as examples/docs/get-started/offline-preload.ts builds it. */
function fetchFailed(code: string): { error: TypeError; host: string } {
  const host = "api.anthropic.com";
  if (code === "UND_ERR_SOCKET") {
    const socket = { remoteAddress: "192.0.2.10", remotePort: 443 };
    return { error: new TypeError("fetch failed", { cause: Object.assign(new Error("other side closed"), { name: "SocketError", code, socket }) }), host: "192.0.2.10:443" };
  }
  if (code === "UND_ERR_CONNECT_TIMEOUT") {
    const message = `Connect Timeout Error (attempted address: ${host}:443, timeout: 10000ms)`;
    return { error: new TypeError("fetch failed", { cause: Object.assign(new Error(message), { name: "ConnectTimeoutError", code }) }), host: `${host}:443` };
  }
  if (code === "ECONNRESET" || code === "EPIPE") {
    return { error: new TypeError("fetch failed", { cause: Object.assign(new Error(`read ${code}`), { code }) }), host: "the model provider" };
  }
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
    return { error: new TypeError("fetch failed", { cause: Object.assign(new Error(`getaddrinfo ${code} ${host}`), { code, hostname: host }) }), host };
  }
  return { error: new TypeError("fetch failed", { cause: Object.assign(new Error(`connect ${code} 192.0.2.10:443`), { code, address: "192.0.2.10", port: 443 }) }), host: "192.0.2.10:443" };
}

const CODES = Object.keys(EXPLAIN);

describe("modelNetworkErrorSentence puts the code in words", () => {
  it.each(CODES)("%s", (code) => {
    const { error, host } = fetchFailed(code);
    expect(modelNetworkErrorSentence(error, {})).toBe(`Could not reach ${host}: ${EXPLAIN[code]}. Check your network or proxy, then run again. See ${LINK}.`);
  });

  it("AggregateError: the first address, the code in words", () => {
    const attempt = (address: string) => Object.assign(new Error(`connect ECONNREFUSED ${address}:443`), { code: "ECONNREFUSED", address, port: 443 });
    const error = new TypeError("fetch failed", { cause: new AggregateError([attempt("::1"), attempt("127.0.0.1")]) });
    expect(modelNetworkErrorSentence(error, {})).toBe(`Could not reach [::1]:443: ${EXPLAIN.ECONNREFUSED}. Check your network or proxy, then run again. See ${LINK}.`);
  });

  it("a proxy Node uses still reads as the possible cause, with the code in words", () => {
    const { error, host } = fetchFailed("ECONNREFUSED");
    expect(withNodeVersion("22.21.0", () => modelNetworkErrorSentence(error, { HTTPS_PROXY: PROXY_URL, NODE_USE_ENV_PROXY: "1" }))).toBe(
      `Could not reach ${host}: ${EXPLAIN.ECONNREFUSED}. HTTPS_PROXY is set, so the proxy may be the cause: check that it is running and reachable, then run again. See ${LINK}.`
    );
  });
});

describe("modelNetworkErrorSentence names a proxy variable Node ignores", () => {
  const base = (code: string) => `Could not reach ${fetchFailed(code).host}: ${EXPLAIN[code]}. Check your network or proxy, then run again. See ${LINK}.`;

  it("one variable", () => {
    expect(modelNetworkErrorSentence(fetchFailed("ENOTFOUND").error, { HTTPS_PROXY: PROXY_URL })).toBe(`${base("ENOTFOUND")} HTTPS_PROXY is set but unused: ${UNUSED_FIX}`);
  });

  it("several variables, in the order HTTPS_PROXY, https_proxy, HTTP_PROXY, http_proxy", () => {
    const env = { http_proxy: PROXY_URL, HTTP_PROXY: PROXY_URL, HTTPS_PROXY: PROXY_URL };
    expect(modelNetworkErrorSentence(fetchFailed("ENOTFOUND").error, env)).toBe(`${base("ENOTFOUND")} HTTPS_PROXY, HTTP_PROXY and http_proxy are set but unused: ${UNUSED_FIX}`);
    expect(modelNetworkErrorSentence(fetchFailed("ENOTFOUND").error, { HTTPS_PROXY: PROXY_URL, HTTP_PROXY: PROXY_URL })).toBe(
      `${base("ENOTFOUND")} HTTPS_PROXY and HTTP_PROXY are set but unused: ${UNUSED_FIX}`
    );
  });

  it("an empty variable is not set", () => {
    expect(modelNetworkErrorSentence(fetchFailed("ENOTFOUND").error, { HTTPS_PROXY: "" })).toBe(base("ENOTFOUND"));
  });

  it("no proxy variable: no tail", () => {
    expect(modelNetworkErrorSentence(fetchFailed("ENOTFOUND").error, {})).toBe(base("ENOTFOUND"));
  });

  it("NODE_USE_ENV_PROXY=1: no unused tail", () => {
    const line = withNodeVersion("22.21.0", () => modelNetworkErrorSentence(fetchFailed("ENOTFOUND").error, { HTTPS_PROXY: PROXY_URL, NODE_USE_ENV_PROXY: "1" }));
    expect(line).not.toContain("but unused");
    expect(line).toContain("the name did not resolve (ENOTFOUND)");
  });

  it("the plain line holds no proxy credential or host", () => {
    const line = modelNetworkErrorSentence(fetchFailed("ECONNREFUSED").error, { HTTPS_PROXY: PROXY_URL })!;
    expect(line).toContain("but unused");
    for (const secret of ["user", "s3cret", "proxy.example", "3128"]) expect(line).not.toContain(secret);
  });
});

describe("modelErrorDebugView adds one Network line right after the plain line", () => {
  // Signature assumption: modelErrorDebugView(error, plain, env = process.env).
  const view = (code: string, env: NodeJS.ProcessEnv) => {
    const { error } = fetchFailed(code);
    const plain = modelNetworkErrorSentence(error, env)!;
    return (modelErrorDebugView as (error: unknown, plain: string, env?: NodeJS.ProcessEnv) => string)(error, plain, env).split("\n");
  };

  it.each(CODES)("%s: proxy none", (code) => {
    const lines = view(code, {});
    expect(lines[1]).toBe(`Network: host ${fetchFailed(code).host}, proxy none, ${RESULT[code]}`);
    expect(lines[2]).toBe("TypeError: fetch failed");
  });

  it("an ignored proxy variable is named, without its address", () => {
    const lines = view("ENOTFOUND", { HTTPS_PROXY: PROXY_URL });
    expect(lines[1]).toBe("Network: host api.anthropic.com, proxy none (HTTPS_PROXY is set but unused), DNS lookup failed (ENOTFOUND)");
    const all = lines.join("\n");
    for (const secret of ["user", "s3cret", "proxy.example"]) expect(all).not.toContain(secret);
  });

  it("a proxy Node uses shows host and port, not the credential", () => {
    const lines = withNodeVersion("22.21.0", () => view("ENOTFOUND", { HTTPS_PROXY: PROXY_URL, NODE_USE_ENV_PROXY: "1" }));
    expect(lines[1]).toBe("Network: host api.anthropic.com, proxy proxy.example:3128 from HTTPS_PROXY, DNS lookup failed (ENOTFOUND)");
    expect(lines.join("\n")).not.toContain("user");
    expect(lines.join("\n")).not.toContain("s3cret");
  });

  it("an unparseable proxy value is not shown", () => {
    const lines = withNodeVersion("22.21.0", () => view("ENOTFOUND", { HTTP_PROXY: "not a url s3cret", NODE_USE_ENV_PROXY: "1" }));
    expect(lines[1]).toBe("Network: host api.anthropic.com, proxy set from HTTP_PROXY (address not shown), DNS lookup failed (ENOTFOUND)");
    expect(lines.join("\n")).not.toContain("s3cret");
  });
});

// Real processes.

let scratch = "";
let preload = "";

beforeAll(() => {
  scratch = mkdtempSync(path.join(tmpdir(), "omega-run-offline-r5-"));
  preload = path.join(scratch, "offline-preload.mjs");
  writeFileSync(preload, `
globalThis.fetch = async (input) => {
  const host = new URL(input instanceof Request ? input.url : String(input)).hostname;
  throw new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo ENOTFOUND " + host), { code: "ENOTFOUND", syscall: "getaddrinfo", hostname: host }) });
};
`);
  writeFileSync(path.join(scratch, "omega.agent.json"), `${JSON.stringify({ id: "walk", name: "Walk", instructions: "Say hello.", model: "echo" })}\n`);
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

async function runOffline(extraArgs: readonly string[], extraEnv: Record<string, string> = {}): Promise<{ code: number | null; out: string; err: string }> {
  const home = mkdtempSync(path.join(scratch, "home-"));
  const child = spawn(
    process.execPath,
    ["--import", preload, CLI, "run", "--spec", "omega.agent.json", "--input", "hello", "--backend", "anthropic", "--model", "claude-sonnet-4-6", ...extraArgs],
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

const LINE = `Could not reach api.anthropic.com: ${EXPLAIN.ENOTFOUND}. Check your network or proxy, then run again. See ${LINK}.`;

describe("omega run offline, r5", () => {
  it("prints the code in words, the See link and the --debug pointer", async () => {
    const run = await runOffline([]);
    expect(run.code, run.err).toBe(1);
    expect(run.err.trimEnd().split("\n").at(-1)).toBe(`${LINE} ${HINT}`);
    expect(`${run.out}${run.err}`).not.toContain(FAKE_KEY);
  }, 120_000);

  it("with HTTPS_PROXY set and not used by Node, the line ends by naming it, without the proxy address", async () => {
    const run = await runOffline([], { HTTPS_PROXY: PROXY_URL });
    expect(run.code, run.err).toBe(1);
    expect(run.err.trimEnd().split("\n").at(-1)).toBe(`${LINE} HTTPS_PROXY is set but unused: ${UNUSED_FIX} ${HINT}`);
    for (const secret of ["s3cret", "proxy.example", FAKE_KEY]) expect(run.err).not.toContain(secret);
  }, 120_000);

  it("--debug adds the Network line right after the plain line", async () => {
    const run = await runOffline(["--debug"], { HTTPS_PROXY: PROXY_URL });
    expect(run.code, run.err).toBe(1);
    const lines = run.err.split("\n");
    expect(lines[0]).toBe(`${LINE} HTTPS_PROXY is set but unused: ${UNUSED_FIX}`);
    expect(lines[1]).toBe("Network: host api.anthropic.com, proxy none (HTTPS_PROXY is set but unused), DNS lookup failed (ENOTFOUND)");
    expect(lines[2]).toBe("TypeError: fetch failed");
    expect(lines.filter((line) => line.startsWith("Network:"))).toHaveLength(1);
    for (const secret of ["s3cret", "proxy.example", FAKE_KEY]) expect(run.err).not.toContain(secret);
  }, 120_000);
});
