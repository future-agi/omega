// R1-core-models-b (rulings 72, 104 and 119, Q-b): a model call goes through the process's undici global dispatcher,
// so an application's proxy still carries it. Each case starts a child process (model-transport-proxy.child.ts),
// because the global dispatcher belongs to the process: a real undici ProxyAgent or Agent set with undici's own
// setGlobalDispatcher, or the EnvHttpProxyAgent Node installs at start under NODE_USE_ENV_PROXY=1, which reads
// HTTP_PROXY, HTTPS_PROXY and NO_PROXY. A local proxy and a local model server stand in for the network; the model
// host's name never resolves (`.invalid`), so only the proxy can reach it. Ruling 119: Omega's per-request limits apply
// to its model calls only, and a proxy variable that model calls cannot follow is reported once, without its value.
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect, type AddressInfo, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PROXY_VARIABLES_IGNORED_WARNING_CODE } from "./model-http-fetch.js";

const here = dirname(fileURLToPath(import.meta.url));
const MODEL_HOST = "models.proxy-test.invalid";
// The proxy's credentials, built from parts so no credential-shaped literal sits in the source.
const PROXY_USER = ["omega", "proxy", "user"].join("-");
const PROXY_SECRET = ["pw", "for", "the", "proxy", "test"].join("-");
const PROXY_AUTHORIZATION = `Basic ${Buffer.from(`${PROXY_USER}:${PROXY_SECRET}`).toString("base64")}`;

interface Seen {
  readonly kind: "connect" | "forward";
  readonly target: string;
  readonly authorization: string | undefined;
}
interface ChildResult {
  readonly ok: boolean;
  readonly content?: string;
  readonly status?: number;
  readonly error?: { readonly name: string; readonly message: string; readonly chain: readonly string[] };
  readonly trace?: string;
}
interface ChildWarning {
  readonly code: string;
  readonly name: string;
  readonly message: string;
}

let model: Server;
let modelPort: number;
let proxy: Server;
let proxyUrl: string;
const seen: Seen[] = [];
let requireAuthorization = false;
const sockets = new Set<Socket>();

/** How long `/late/...` waits before its headers, and `/pause/...` between its headers and its body. */
const SILENT_MS = 2_500;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A Chat Completions server: `/v1/chat/completions` answers, `/plain` answers text, `/stall/...` never answers,
 * `/late/...` answers after SILENT_MS, and `/pause/...` sends its headers at once and its body after SILENT_MS.
 */
function serveModel(req: IncomingMessage, res: ServerResponse): void {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", async () => {
    let path = new URL(req.url ?? "/", "http://x").pathname;
    if (path.startsWith("/stall")) return;
    const late = path.startsWith("/late/");
    const pause = path.startsWith("/pause/");
    if (late || pause) path = path.slice(path.indexOf("/", 1));
    if (late) await sleep(SILENT_MS);
    const stream = (JSON.parse(body || "{}") as { stream?: boolean }).stream === true;
    res.writeHead(200, { "content-type": path === "/plain" ? "text/plain" : stream ? "text/event-stream" : "application/json" });
    if (pause) {
      res.flushHeaders();
      await sleep(SILENT_MS);
    }
    if (path === "/plain") {
      res.end("plain answer");
      return;
    }
    if (stream) {
      res.write(`data: ${JSON.stringify({ id: "c", choices: [{ index: 0, delta: { role: "assistant", content: "through the proxy" } }] })}\n\n`);
      res.end(`data: ${JSON.stringify({ id: "c", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
      return;
    }
    res.end(JSON.stringify({ id: "c", choices: [{ index: 0, message: { role: "assistant", content: "through the proxy" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
  });
}

beforeAll(async () => {
  model = createServer(serveModel);
  await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
  modelPort = (model.address() as AddressInfo).port;
  // An HTTP proxy: CONNECT tunnels (undici tunnels http and https alike) to the local model server, whatever host
  // the client named; a plain request in absolute form is recorded and refused.
  proxy = createServer((req, res) => {
    seen.push({ kind: "forward", target: req.url ?? "", authorization: req.headers["proxy-authorization"] });
    res.writeHead(502).end();
  });
  proxy.on("connect", (req: IncomingMessage, client: Socket, head: Buffer) => {
    sockets.add(client);
    seen.push({ kind: "connect", target: req.url ?? "", authorization: req.headers["proxy-authorization"] });
    if (requireAuthorization && req.headers["proxy-authorization"] !== PROXY_AUTHORIZATION) {
      client.end("HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic\r\n\r\n");
      return;
    }
    const upstream = connect(modelPort, "127.0.0.1", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    sockets.add(upstream);
    upstream.on("error", () => client.destroy());
    client.on("error", () => upstream.destroy());
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
});

afterAll(async () => {
  for (const socket of sockets) socket.destroy();
  model.closeAllConnections();
  await new Promise<void>((resolve) => model.close(() => resolve()));
  await new Promise<void>((resolve) => proxy.close(() => resolve()));
});

/** The proxy URL with the test credentials in it, as a deployment writes HTTPS_PROXY. */
function proxyUrlWithCredentials(password = PROXY_SECRET): string {
  const url = new URL(proxyUrl);
  url.username = PROXY_USER;
  url.password = password;
  return url.href;
}

/**
 * Runs one child with `env` added (and every proxy variable of this process removed), and returns its results, the
 * warnings it saw, everything it printed, and its standard error alone (where Node prints each warning).
 */
async function runChild(env: Record<string, string>, config: unknown): Promise<{ results: ChildResult[]; warnings: ChildWarning[]; output: string; stderr: string }> {
  const base: NodeJS.ProcessEnv = { ...process.env };
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy", "NODE_USE_ENV_PROXY"]) delete base[name];
  // --expose-internals lets the child reach Node's bundled undici classes (Node exports none of them).
  const child = spawn(process.execPath, ["--expose-internals", "--import", "tsx", join(here, "model-transport-proxy.child.ts")], {
    env: { ...base, ...env, MODEL_TRANSPORT_PROXY_CASE: JSON.stringify(config) },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let output = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => {
    output += chunk.toString("utf8");
    stderr += chunk.toString("utf8");
  });
  await new Promise<void>((resolve) => child.on("close", () => resolve()));
  const line = output.split("\n").find((entry) => entry.startsWith("RESULT "));
  if (line === undefined) throw new Error(`the child printed no result:\n${output}`);
  const parsed = JSON.parse(line.slice("RESULT ".length)) as { results: ChildResult[]; warnings: ChildWarning[] };
  return { results: parsed.results, warnings: parsed.warnings, output, stderr };
}

/** Node reads NODE_USE_ENV_PROXY from 22.21 on 22 and from 24; before that the flag does nothing. */
const ENV_PROXY_NODE = (() => {
  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  return major >= 24 || (major === 22 && minor >= 21);
})();
const WARNING_LINK = "https://docs.futureagi.com/docs/omega/components/models-and-providers#proxies-and-the-global-dispatcher";
function expectedProxyWarning(subject: string, plural: boolean): string {
  return ENV_PROXY_NODE
    ? `Node does not use ${subject} for model calls. Run with NODE_USE_ENV_PROXY=1 to use ${plural ? "them" : "it"}. See ${WARNING_LINK}.`
    : `Node ${process.versions.node} does not use ${subject} for model calls, and NODE_USE_ENV_PROXY=1 needs Node 22.21 or later. ` +
      `Upgrade Node, or set a ProxyAgent as the global dispatcher in your code. See ${WARNING_LINK}.`;
}

/** The warnings with Omega's proxy-variable code. */
const proxyWarnings = (warnings: readonly ChildWarning[]) => warnings.filter((warning) => warning.code === PROXY_VARIABLES_IGNORED_WARNING_CODE);

/** The first undici code along a failed call's error chain. */
const undiciCode = (result: ChildResult | undefined) => /\((UND_ERR_[A-Z_]+)\)/.exec(result?.error?.chain.join("\n") ?? "")?.[1];

const connectsTo = (host: string): Seen[] => seen.filter((entry) => entry.kind === "connect" && entry.target === host);

/** No form of the proxy credentials is anywhere in `text`. */
function expectNoCredentials(text: string): void {
  expect(text).not.toContain(PROXY_SECRET);
  expect(text).not.toContain(PROXY_USER);
  expect(text).not.toContain(PROXY_AUTHORIZATION.slice("Basic ".length));
  expect(text).not.toContain(encodeURIComponent(PROXY_SECRET));
}

// Node 22.21 added NODE_USE_ENV_PROXY to fetch (and `--use-env-proxy`); before it these variables are never read. The
// same release made Node's bundled undici export the EnvHttpProxyAgent through which the child reaches ProxyAgent.
const nodeReadsProxyVariables = process.allowedNodeEnvironmentFlags.has("--use-env-proxy");

describe.skipIf(!nodeReadsProxyVariables)("a model call through the process's proxy", () => {
  it("an undici ProxyAgent set with setGlobalDispatcher carries the calls of a provider built with no fetch, of defaultModelFetch and of createModelHttpFetch", async () => {
    seen.length = 0;
    requireAuthorization = false;
    // One host per caller, so each needs its own tunnel (the ProxyAgent keeps a tunnel open for its host).
    const host = (caller: string) => `${caller}.${MODEL_HOST}:${modelPort}`;
    // No proxy variable and no NODE_USE_ENV_PROXY: Node's own clients know no proxy, so only the application's
    // dispatcher can reach the test proxy, and the model hosts resolve nowhere else.
    const { results, warnings, output } = await runChild({}, {
      appDispatcher: { kind: "ProxyAgent", proxyUri: proxyUrl },
      calls: [
        { via: "chat", url: `http://${host("chat")}/v1` },
        { via: "defaultModelFetch", url: `http://${host("default")}/plain` },
        { via: "createModelHttpFetch", url: `http://${host("transport")}/plain` }
      ]
    });
    expect(results, output).toMatchObject([
      { ok: true, content: "through the proxy" },
      { ok: true, status: 200, content: "plain answer" },
      { ok: true, status: 200, content: "plain answer" }
    ]);
    expect(connectsTo(host("chat")).length).toBeGreaterThanOrEqual(1);
    expect(connectsTo(host("default"))).toHaveLength(1);
    expect(connectsTo(host("transport"))).toHaveLength(1);
    expect(proxyWarnings(warnings)).toEqual([]);
  }, 60_000);

  it("Omega's limits apply to model calls only: an application's ProxyAgent with 500 ms header and body limits keeps them for its own fetch, while model calls through it get Omega's 15 minutes", async () => {
    seen.length = 0;
    requireAuthorization = false;
    const host = (caller: string) => `${caller}.${MODEL_HOST}:${modelPort}`;
    const { results, output } = await runChild({}, {
      appDispatcher: { kind: "ProxyAgent", proxyUri: proxyUrl, headersTimeout: 500, bodyTimeout: 500 },
      calls: [
        { via: "appFetch", url: `http://${host("app-late")}/late/plain` },
        { via: "appFetch", url: `http://${host("app-pause")}/pause/plain` },
        { via: "chat", url: `http://${host("chat-late")}/late/v1` },
        { via: "chat", url: `http://${host("chat-pause")}/pause/v1` },
        { via: "defaultModelFetch", url: `http://${host("default-late")}/late/plain` },
        { via: "createModelHttpFetch", url: `http://${host("transport-pause")}/pause/plain` }
      ]
    });
    // The application's own fetch: no headers within 500 ms, then a body silent for 500 ms.
    expect(results[0], output).toMatchObject({ ok: false });
    expect(undiciCode(results[0]), output).toBe("UND_ERR_HEADERS_TIMEOUT");
    expect(results[1], output).toMatchObject({ ok: false });
    expect(undiciCode(results[1]), output).toBe("UND_ERR_BODY_TIMEOUT");
    // Omega's model calls through the same ProxyAgent wait the 2.5 s out.
    expect(results.slice(2), output).toMatchObject([
      { ok: true, content: "through the proxy" },
      { ok: true, content: "through the proxy" },
      { ok: true, status: 200, content: "plain answer" },
      { ok: true, status: 200, content: "plain answer" }
    ]);
    for (const caller of ["app-late", "app-pause", "chat-late", "chat-pause", "default-late", "transport-pause"]) {
      expect(connectsTo(host(caller)).length, caller).toBeGreaterThanOrEqual(1);
    }
  }, 60_000);

  it("NODE_USE_ENV_PROXY with HTTP_PROXY carrying credentials: the calls go through the proxy, and the credentials reach it but no error, TimeoutError, trace event or output line", async () => {
    seen.length = 0;
    requireAuthorization = true;
    const host = `${MODEL_HOST}:${modelPort}`;
    const { results, output } = await runChild({ NODE_USE_ENV_PROXY: "1", HTTP_PROXY: proxyUrlWithCredentials() }, {
      calls: [
        { via: "chat", url: `http://${host}/v1` },
        { via: "defaultModelFetch", url: `http://${host}/plain` },
        { via: "chat", url: `http://${host}/stall/v1`, timeoutMs: 300 }
      ]
    });
    expect(results[0], output).toMatchObject({ ok: true, content: "through the proxy" });
    expect(results[1], output).toMatchObject({ ok: true, content: "plain answer" });
    expect(results[2], output).toMatchObject({ ok: false, error: { name: "TimeoutError" } });
    expect(results[2]!.error!.message).toContain("received nothing for 300 ms (timeoutMs, the idle limit)");
    expect(connectsTo(host).length).toBeGreaterThanOrEqual(3);
    expect(connectsTo(host).every((entry) => entry.authorization === PROXY_AUTHORIZATION)).toBe(true);
    expectNoCredentials(output);

    // The proxy refuses a wrong password (407): the call fails, and neither the password nor the user is in it.
    seen.length = 0;
    const wrong = ["not", "the", "password"].join("-");
    const refused = await runChild({ NODE_USE_ENV_PROXY: "1", HTTP_PROXY: proxyUrlWithCredentials(wrong) }, {
      calls: [{ via: "chat", url: `http://${host}/v1` }, { via: "defaultModelFetch", url: `http://${host}/plain` }]
    });
    expect(refused.results.map((result) => result.ok), refused.output).toEqual([false, false]);
    expect(connectsTo(host).length).toBeGreaterThanOrEqual(2);
    expectNoCredentials(refused.output);
    expect(refused.output).not.toContain(wrong);
    requireAuthorization = false;
  }, 60_000);

  it("NODE_USE_ENV_PROXY with HTTPS_PROXY: an https call is tunnelled through the proxy, with its credentials", async () => {
    seen.length = 0;
    requireAuthorization = true;
    const host = `${MODEL_HOST}:${modelPort}`;
    // The proxy tunnels to the local plain-HTTP model server, so the TLS handshake fails after the CONNECT: the
    // property here is that the https call asked this proxy for the model host.
    const { results, output } = await runChild({ NODE_USE_ENV_PROXY: "1", HTTPS_PROXY: proxyUrlWithCredentials() }, {
      calls: [{ via: "chat", url: `https://${host}/v1` }, { via: "defaultModelFetch", url: `https://${host}/plain` }]
    });
    expect(results.map((result) => result.ok), output).toEqual([false, false]);
    expect(connectsTo(host).length).toBeGreaterThanOrEqual(2);
    expect(connectsTo(host).every((entry) => entry.authorization === PROXY_AUTHORIZATION)).toBe(true);
    expectNoCredentials(output);
    requireAuthorization = false;
  }, 60_000);

  it("NO_PROXY: a listed host is called directly, another one through the proxy; http_proxy is read before HTTP_PROXY", async () => {
    seen.length = 0;
    requireAuthorization = false;
    const { results, output } = await runChild({ NODE_USE_ENV_PROXY: "1", http_proxy: proxyUrl, HTTP_PROXY: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1" }, {
      calls: [
        { via: "chat", url: `http://127.0.0.1:${modelPort}/v1` },
        { via: "defaultModelFetch", url: `http://127.0.0.1:${modelPort}/plain` },
        { via: "defaultModelFetch", url: `http://${MODEL_HOST}:${modelPort}/plain` }
      ]
    });
    expect(results, output).toMatchObject([
      { ok: true, content: "through the proxy" },
      { ok: true, content: "plain answer" },
      { ok: true, content: "plain answer" }
    ]);
    expect(connectsTo(`127.0.0.1:${modelPort}`)).toEqual([]);
    expect(connectsTo(`${MODEL_HOST}:${modelPort}`)).toHaveLength(1);
  }, 60_000);

  it("with NODE_USE_ENV_PROXY=0 calls go direct, and no warning speaks against it", async () => {
    seen.length = 0;
    requireAuthorization = false;
    const env = { HTTPS_PROXY: proxyUrl, HTTP_PROXY: proxyUrl, NODE_USE_ENV_PROXY: "0" };
    const { results, warnings, output } = await runChild(env, { calls: [{ via: "chat", url: `http://127.0.0.1:${modelPort}/v1` }] });
    expect(results, output).toMatchObject([{ ok: true, content: "through the proxy" }]);
    expect(seen).toEqual([]);
    expect(proxyWarnings(warnings), output).toEqual([]);
  }, 60_000);

  it("without NODE_USE_ENV_PROXY or a dispatcher of the application, the proxy variables are not read: calls go direct, and one warning per process names NODE_USE_ENV_PROXY but no proxy URL or credential", async () => {
    seen.length = 0;
    requireAuthorization = false;
    const local = `http://127.0.0.1:${modelPort}`;
    const { results, warnings, output, stderr } = await runChild({ HTTPS_PROXY: proxyUrlWithCredentials(), HTTP_PROXY: proxyUrlWithCredentials() }, {
      calls: [
        { via: "chat", url: `${local}/v1` },
        { via: "chat", url: `${local}/v1` },
        { via: "defaultModelFetch", url: `${local}/plain` },
        { via: "createModelHttpFetch", url: `${local}/plain` }
      ]
    });
    expect(results, output).toMatchObject([
      { ok: true, content: "through the proxy" },
      { ok: true, content: "through the proxy" },
      { ok: true, content: "plain answer" },
      { ok: true, content: "plain answer" }
    ]);
    expect(seen).toEqual([]);
    expect(proxyWarnings(warnings), output).toEqual([
      {
        code: PROXY_VARIABLES_IGNORED_WARNING_CODE,
        name: "Warning",
        message: expectedProxyWarning("HTTPS_PROXY or HTTP_PROXY", true)
      }
    ]);
    // Node prints the warning once, and nothing the child printed holds the proxy's address or credentials.
    expect(stderr.split(PROXY_VARIABLES_IGNORED_WARNING_CODE)).toHaveLength(2);
    // The warning is the whole of what is printed: Node's own "(Use `node --trace-warnings ...`" line is not added to it.
    expect(stderr).not.toContain("--trace-warnings");
    expectNoCredentials(output);
    expect(output).not.toContain(new URL(proxyUrl).host);

    // One variable is named alone; an application's plain Agent connects directly too, so it gets the warning.
    const plain = await runChild({ https_proxy: proxyUrlWithCredentials() }, {
      appDispatcher: { kind: "Agent", proxyUri: proxyUrl },
      calls: [{ via: "chat", url: `${local}/v1` }]
    });
    expect(plain.results, plain.output).toMatchObject([{ ok: true, content: "through the proxy" }]);
    expect(proxyWarnings(plain.warnings).map((warning) => warning.message), plain.output).toEqual([
      expectedProxyWarning("https_proxy", false)
    ]);
    expectNoCredentials(plain.output);
    expect(seen).toEqual([]);
  }, 60_000);

  it("gives no proxy-variable warning when the variables are followed (NODE_USE_ENV_PROXY) or an application's ProxyAgent carries the calls", async () => {
    seen.length = 0;
    requireAuthorization = false;
    const followed = await runChild({ NODE_USE_ENV_PROXY: "1", HTTP_PROXY: proxyUrl }, {
      calls: [{ via: "chat", url: `http://${MODEL_HOST}:${modelPort}/v1` }, { via: "createModelHttpFetch", url: `http://${MODEL_HOST}:${modelPort}/plain` }]
    });
    expect(followed.results, followed.output).toMatchObject([{ ok: true, content: "through the proxy" }, { ok: true, content: "plain answer" }]);
    expect(proxyWarnings(followed.warnings)).toEqual([]);
    const host = `agent.${MODEL_HOST}:${modelPort}`;
    const carried = await runChild({ HTTPS_PROXY: proxyUrl, HTTP_PROXY: proxyUrl }, {
      appDispatcher: { kind: "ProxyAgent", proxyUri: proxyUrl },
      calls: [{ via: "chat", url: `http://${host}/v1` }]
    });
    expect(carried.results, carried.output).toMatchObject([{ ok: true, content: "through the proxy" }]);
    expect(connectsTo(host).length).toBeGreaterThanOrEqual(1);
    expect(proxyWarnings(carried.warnings)).toEqual([]);
  }, 60_000);
});
