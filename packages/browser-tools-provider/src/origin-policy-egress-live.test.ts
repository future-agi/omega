// allowedOrigins and the provider's loopback egress proxies, in Chromium and Firefox (WebKit refuses allowedOrigins:
// origin-policy-webrtc-live.test.ts): the proxies serve only
// the browser they were started for (a per-launch secret; an allowed WebSocket still connects), they chain upstream
// through the process's HTTP_PROXY/HTTPS_PROXY with NO_PROXY applying to that hop only, proxy credentials never
// reach an error or a log line, and launchOptions.ignoreDefaultArgs cannot drop the egress proxy. Then, on Chromium,
// the scope lock of a shared CDP browser, also behind a hosted-style relay that serves two browsers on one port, and
// across two processes that share the provider's state directory. Loopback servers only, started here; the upstream
// proxy and the attached browsers' forwarding proxy forward only to them. Proxy credentials and the relay's token are
// fixtures built from constants.
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import { connect as netConnect, createServer as createNetServer, type AddressInfo, type Server as NetServer, type Socket } from "node:net";

import { chromium, firefox, type Browser } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { ALLOWED_ORIGIN_ENGINES, runsOnBrowserEngine } from "../test/browser-engines.js";
import { removeCdpLockHolderScript, startCdpLockHolder } from "../test/cdp-lock-holder.js";
import { startForwardingProxy, type ForwardingProxy } from "../test/forwarding-proxy.js";
import { cdpEndpointKey, heldCdpEndpointKeys, resolveCdpEndpointKey } from "./cdp-endpoint-scope.js";
import { createOmegaPlaywrightBrowserToolsProvider, resolveChromiumExecutablePath, type OmegaPlaywrightBrowserToolsProvider } from "./index.js";

const USER = ["upstream", "user"].join("-");
const PASS = ["upstream", "pass", "fixture"].join("-");
const SECRET_FORMS = [PASS, encodeURIComponent(PASS), Buffer.from(`${USER}:${PASS}`).toString("base64")];
const PROXY_VARIABLES = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"] as const;
const RELAY_TOKEN = ["relay", "token", "fixture", "4711"].join("-");
/** What an attached Chromium under allowedOrigins must be started with, besides a proxy (origin-policy-webrtc-live.test.ts). */
const ATTACH_SWITCHES = ["--enable-automation", "--webrtc-ip-handling-policy=disable_non_proxied_udp", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"];
/** The one proxy for every host that an attached Chromium under allowedOrigins runs behind. */
let attachProxy: ForwardingProxy;

let allowed: Server;
let other: Server;
let allowedOrigin = "";
let otherOrigin = "";
const allowedHits: string[] = [];
const otherHits: string[] = [];
// Upgraded sockets are no longer the HTTP server's, so closeAllConnections() leaves them open: they are closed here.
const upgraded = new Set<Socket>();

function settle(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function listen(server: Server | NetServer): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
}

function close(server: Server | NetServer): Promise<void> {
  return new Promise((resolve) => {
    if ("closeAllConnections" in server) server.closeAllConnections();
    server.close(() => resolve());
  });
}

function credentialed(hostPort: string): string {
  const url = new URL(`http://${hostPort}`);
  url.username = USER;
  url.password = PASS;
  return url.href;
}

/** Answers a WebSocket handshake and one text frame "ok" to whatever the page sends first. */
function acceptWebSocket(request: IncomingMessage, socket: Socket): void {
  const accept = createHash("sha1").update(`${String(request.headers["sec-websocket-key"] ?? "")}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  socket.on("error", () => undefined);
  upgraded.add(socket);
  socket.once("close", () => upgraded.delete(socket));
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.once("data", () => socket.write(Buffer.from([0x81, 0x02, 0x6f, 0x6b])));
}

beforeAll(async () => {
  other = createServer((request, response) => {
    otherHits.push(`${request.method} ${request.url ?? "/"}`);
    response.writeHead(200, { "content-type": "text/html", "access-control-allow-origin": "*" });
    response.end("<!doctype html><title>Other origin</title>");
  });
  other.on("upgrade", (request, socket: Socket) => {
    otherHits.push(`UPGRADE ${request.url ?? "/"}`);
    socket.destroy();
  });
  otherOrigin = `http://127.0.0.1:${await listen(other)}`;
  allowed = createServer((request, response) => {
    const url = request.url ?? "/";
    allowedHits.push(`${request.method} ${url}`);
    if (url.startsWith("/redirect-other")) {
      // A redirect hop no route sees: in Firefox only the egress proxy stands between it and the other origin.
      response.writeHead(302, { location: `${otherOrigin}/iframe-target` });
      response.end();
      return;
    }
    response.writeHead(200, { "content-type": "text/html" });
    if (url.startsWith("/ws-page")) {
      response.end(`<!doctype html><title>pending</title><script>const ws = new WebSocket("ws://" + location.host + "/sock"); ws.onopen = () => ws.send("hi"); ws.onmessage = (event) => { document.title = "ws-" + event.data; }; ws.onerror = () => { document.title = "ws-error"; };</script>`);
      return;
    }
    if (url.startsWith("/reach-other")) {
      response.end(`<!doctype html><title>Reach</title><img src="${otherOrigin}/img"><iframe src="${allowedOrigin}/redirect-other"></iframe><script>fetch("${otherOrigin}/fetch").catch(() => undefined)</script>`);
      return;
    }
    response.end("<!doctype html><title>Landing</title><p>allowed</p>");
  });
  allowed.on("upgrade", (request, socket: Socket) => {
    allowedHits.push(`UPGRADE ${request.url ?? "/"}`);
    acceptWebSocket(request, socket);
  });
  allowedOrigin = `http://127.0.0.1:${await listen(allowed)}`;
  attachProxy = await startForwardingProxy();
});

afterAll(async () => {
  for (const socket of upgraded) socket.destroy();
  await attachProxy.close();
  await Promise.all([allowed, other].map(close));
  removeCdpLockHolderScript();
}, 30_000);

async function waitForTitle(provider: OmegaPlaywrightBrowserToolsProvider, prefix: string): Promise<string> {
  let title = "";
  for (let waited = 0; waited < 10_000; waited += 100) {
    title = await provider.pageTitle().catch(() => "");
    if (title.startsWith(prefix)) return title;
    await settle(100);
  }
  return title;
}

type EgressProxy = { readonly server: string } | undefined;
function egressServers(provider: OmegaPlaywrightBrowserToolsProvider): string[] {
  const internals = provider as unknown as { readonly originPolicyProxy?: EgressProxy; readonly originPolicyBrowserProxy?: EgressProxy };
  return [internals.originPolicyProxy?.server ?? "", internals.originPolicyBrowserProxy?.server ?? ""];
}

/** What a local process that is not the browser gets from an egress proxy: a request, a tunnel and an Upgrade. */
async function strangerAnswers(server: string): Promise<string[]> {
  const proxy = new URL(server);
  const target = new URL(allowedOrigin).host;
  const raw = (head: string): Promise<string> => new Promise((resolve) => {
    const socket = netConnect({ host: proxy.hostname, port: Number(proxy.port) });
    let text = "";
    socket.on("data", (chunk) => { text += chunk.toString("latin1"); });
    socket.on("close", () => resolve(text));
    socket.on("error", () => undefined);
    socket.write(head);
    setTimeout(() => socket.destroy(), 1_500);
  });
  return [
    await raw(`GET ${allowedOrigin}/stranger HTTP/1.1\r\nHost: ${target}\r\n\r\n`),
    await raw(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`),
    await raw(`GET ws://${target}/stranger-ws HTTP/1.1\r\nHost: ${target}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${Buffer.alloc(16, 3).toString("base64")}\r\n\r\n`)
  ];
}

describe.each(ALLOWED_ORIGIN_ENGINES)("the egress proxies serve only their browser (%s)", (engine) => {
  it.runIf(runsOnBrowserEngine(engine))("a local process without the per-launch secret gets 407; the browser's page and an allowed WebSocket work", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ engine, headless: true, screenshot: false, allowedOrigins: [allowedOrigin] });
    try {
      await provider.open({ url: `${allowedOrigin}/ws-page?engine=${engine}` });
      expect(await waitForTitle(provider, "ws-")).toBe("ws-ok");
      expect(allowedHits).toContain("UPGRADE /sock");
      const servers = egressServers(provider);
      for (const server of servers) expect(server).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
      const before = allowedHits.length;
      for (const server of servers) {
        for (const answer of await strangerAnswers(server)) {
          expect(answer).toMatch(/^HTTP\/1\.1 407 Proxy Authentication Required\r\n/u);
          expect(answer).toMatch(/\r\nProxy-Authenticate: Basic realm="Omega browser egress"\r\n/iu);
          expect(answer).toMatch(/\r\nConnection: close\r\n/iu);
        }
      }
      expect(allowedHits.slice(before)).toEqual([]);
    } finally {
      await provider.close();
    }
  }, 60_000);
});

/** The reach-other page opened, or its open threw the refusal of the other origin's image, frame hop or fetch. */
async function expectOpenedOrRefusedOther(opening: Promise<{ readonly title: string }>): Promise<void> {
  const outcome = await opening.then((opened) => opened.title, (error: unknown) => error);
  if (typeof outcome === "string") {
    expect(outcome).toBe("Reach");
    return;
  }
  expect(outcome).toMatchObject({ name: "BrowserOriginPolicyError", denial: { code: "browser_origin_not_allowed", targetOrigin: otherOrigin } });
}

/** A local upstream proxy (the corporate proxy of HTTP_PROXY): records each request and forwards only to 127.0.0.1. */
async function upstreamProxy(): Promise<{ server: Server; address: string; seen: string[]; authorizations: (string | undefined)[] }> {
  const seen: string[] = [];
  const authorizations: (string | undefined)[] = [];
  const server = createServer((request, response) => {
    const target = new URL(request.url ?? "/", "http://invalid");
    seen.push(`${request.method} ${target.origin}${target.pathname}`);
    authorizations.push(request.headers["proxy-authorization"]);
    if (target.hostname !== "127.0.0.1") {
      request.resume();
      response.writeHead(403, { connection: "close" });
      response.end();
      return;
    }
    const headers = { ...request.headers };
    delete headers["proxy-authorization"];
    const outgoing = httpRequest({ host: "127.0.0.1", port: Number(target.port), method: request.method, path: `${target.pathname}${target.search}`, headers }, (incoming) => {
      response.writeHead(incoming.statusCode ?? 502, incoming.headers);
      incoming.pipe(response);
    });
    outgoing.on("error", () => response.destroy());
    request.pipe(outgoing);
  });
  server.on("connect", (request: IncomingMessage, socket: Socket) => {
    seen.push(`CONNECT ${request.url ?? ""}`);
    authorizations.push(request.headers["proxy-authorization"]);
    socket.destroy();
  });
  const address = `127.0.0.1:${await listen(server)}`;
  return { server, address, seen, authorizations };
}

describe.each(ALLOWED_ORIGIN_ENGINES)("the egress proxies chain through the process's proxy variables (%s)", (engine) => {
  const run = runsOnBrowserEngine(engine);
  const saved = new Map<string, string | undefined>();
  const setVariables = (values: Partial<Record<(typeof PROXY_VARIABLES)[number], string>>): void => {
    for (const name of PROXY_VARIABLES) {
      if (!saved.has(name)) saved.set(name, process.env[name]);
      const value = values[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  afterEach(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    saved.clear();
  });

  it.runIf(run)("HTTP_PROXY carries the allowed requests with its credentials and receives nothing for another origin", async () => {
    const upstream = await upstreamProxy();
    setVariables({ HTTP_PROXY: credentialed(upstream.address) });
    const provider = createOmegaPlaywrightBrowserToolsProvider({ engine, headless: true, screenshot: false, allowedOrigins: [allowedOrigin] });
    const otherBefore = otherHits.length;
    try {
      // The page's image and fetch of the other origin are refused; the open throws that denial or reports it.
      await expectOpenedOrRefusedOther(provider.open({ url: `${allowedOrigin}/reach-other?engine=${engine}&via=env` }));
      await settle(1_500);
    } finally {
      await provider.close();
      await close(upstream.server);
    }
    expect(upstream.seen).toContain(`GET ${allowedOrigin}/reach-other`);
    expect(upstream.seen.filter((line) => !line.startsWith(`GET ${allowedOrigin}/`))).toEqual([]);
    expect(new Set(upstream.authorizations)).toEqual(new Set([`Basic ${Buffer.from(`${USER}:${PASS}`).toString("base64")}`]));
    expect(otherHits.slice(otherBefore)).toEqual([]);
  }, 60_000);

  it.runIf(run)("NO_PROXY sends an allowed request past the upstream proxy, never past allowedOrigins", async () => {
    const upstream = await upstreamProxy();
    setVariables({ HTTP_PROXY: `http://${upstream.address}`, NO_PROXY: "*" });
    const provider = createOmegaPlaywrightBrowserToolsProvider({ engine, headless: true, screenshot: false, allowedOrigins: [allowedOrigin] });
    const otherBefore = otherHits.length;
    try {
      await expectOpenedOrRefusedOther(provider.open({ url: `${allowedOrigin}/reach-other?engine=${engine}&via=no-proxy` }));
      await settle(1_500);
    } finally {
      await provider.close();
      await close(upstream.server);
    }
    expect(upstream.seen).toEqual([]);
    expect(allowedHits).toContain(`GET /reach-other?engine=${engine}&via=no-proxy`);
    expect(otherHits.slice(otherBefore)).toEqual([]);
  }, 60_000);

  it.runIf(run)("a proxy variable's credentials appear in no error and no log line, when the upstream fails or the variable is refused", async () => {
    const writes: string[] = [];
    const spies = [
      vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => { writes.push(String(chunk)); return true; }),
      vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => { writes.push(String(chunk)); return true; }),
      ...(["log", "warn", "error", "info", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { writes.push(args.map(String).join(" ")); }))
    ];
    const texts: string[] = [];
    const record = (value: unknown): void => {
      const error = value as Error;
      texts.push(`${error?.message} ${error?.stack} ${JSON.stringify(value)}`);
    };
    const dead = createNetServer((socket) => socket.destroy());
    const deadPort = await listen(dead);
    try {
      setVariables({ HTTP_PROXY: credentialed(`127.0.0.1:${deadPort}`) });
      const provider = createOmegaPlaywrightBrowserToolsProvider({ engine, headless: true, screenshot: false, allowedOrigins: [allowedOrigin] });
      try {
        const opened = await provider.open({ url: `${allowedOrigin}/via-dead-upstream?engine=${engine}` }).catch((error: unknown) => { record(error); return undefined; });
        if (opened !== undefined) texts.push(JSON.stringify(opened));
      } finally {
        await provider.close();
      }
      setVariables({ HTTP_PROXY: credentialed("127.0.0.1:21").replace("http:", "ftp:") });
      const refused = createOmegaPlaywrightBrowserToolsProvider({ engine, headless: true, screenshot: false, allowedOrigins: [allowedOrigin] });
      const error = await refused.open({ url: `${allowedOrigin}/refused?engine=${engine}` }).then(() => undefined, (thrown: unknown) => thrown as Error);
      await refused.close();
      expect(error?.message).toBe("allowedOrigins forwards through an http:, https: or socks5: proxy; HTTP_PROXY uses ftp:.");
      record(error);
    } finally {
      for (const spy of spies) spy.mockRestore();
      await close(dead);
    }
    expect(texts.length).toBeGreaterThanOrEqual(2);
    for (const text of [...texts, ...writes]) {
      for (const form of SECRET_FORMS) expect(text).not.toContain(form);
    }
  }, 90_000);
});

describe.each(ALLOWED_ORIGIN_ENGINES)("launchOptions.ignoreDefaultArgs under allowedOrigins (%s)", (engine) => {
  it.runIf(runsOnBrowserEngine(engine))("ignoreDefaultArgs: true, or a list naming a boundary argument, throws before any browser starts", async () => {
    const browserType = engine === "chromium" ? chromium : firefox;
    const launch = vi.spyOn(browserType, "launch");
    const named = engine === "chromium" ? "--proxy-bypass-list=<-loopback>" : "-profile";
    const otherBefore = otherHits.length;
    try {
      for (const [ignoreDefaultArgs, refusal] of [
        [true, "allowedOrigins cannot hold with launchOptions.ignoreDefaultArgs: true, which drops the arguments that put the browser behind its egress proxy and keep its WebRTC on proxied connections; list the arguments to drop instead."],
        [["--mute-audio", named], `allowedOrigins cannot hold with ${named.split("=")[0]} in launchOptions.ignoreDefaultArgs: the browser would leave its egress proxy or its WebRTC policy. Remove it from the list.`]
      ] as const) {
        const provider = createOmegaPlaywrightBrowserToolsProvider({
          engine,
          headless: true,
          screenshot: false,
          allowedOrigins: [allowedOrigin],
          launchOptions: { ignoreDefaultArgs: typeof ignoreDefaultArgs === "boolean" ? ignoreDefaultArgs : [...ignoreDefaultArgs], timeout: 15_000 }
        });
        try {
          await expect(provider.open({ url: `${allowedOrigin}/reach-other?engine=${engine}&via=ignore-default-args` })).rejects.toThrow(refusal);
          expect(egressServers(provider)).toEqual(["", ""]);
        } finally {
          await provider.close();
        }
      }
      expect(launch).not.toHaveBeenCalled();
    } finally {
      launch.mockRestore();
    }
    expect(otherHits.slice(otherBefore)).toEqual([]);
  }, 60_000);

  it.runIf(runsOnBrowserEngine(engine))("a list of other default arguments still launches behind the egress proxy", async () => {
    const provider = createOmegaPlaywrightBrowserToolsProvider({ engine, headless: true, screenshot: false, allowedOrigins: [allowedOrigin], launchOptions: { ignoreDefaultArgs: ["--mute-audio"] } });
    const otherBefore = otherHits.length;
    try {
      await expectOpenedOrRefusedOther(provider.open({ url: `${allowedOrigin}/reach-other?engine=${engine}&via=ignore-other-args` }));
      await settle(1_500);
    } finally {
      await provider.close();
    }
    expect(otherHits.slice(otherBefore)).toEqual([]);
  }, 60_000);
});

describe("a CDP endpoint shared by sessions with different allowedOrigins (chromium)", () => {
  it.runIf(runsOnBrowserEngine("chromium"))("refuses the second session with the reason while the first is attached, and admits it after", async () => {
    const reservation = createNetServer();
    const port = await listen(reservation);
    await close(reservation);
    const executablePath = resolveChromiumExecutablePath();
    const browser = await chromium.launch({
      headless: true,
      ...(executablePath !== undefined ? { executablePath } : {}),
      args: [`--remote-debugging-port=${port}`, "--remote-debugging-address=127.0.0.1", ...ATTACH_SWITCHES, ...attachProxy.args]
    });
    const cdpEndpoint = `http://127.0.0.1:${port}`;
    let webSocketDebuggerUrl = "";
    for (let waited = 0; waited < 10_000 && webSocketDebuggerUrl === ""; waited += 100) {
      const version = await fetch(`${cdpEndpoint}/json/version`).then((response) => response.json() as Promise<{ webSocketDebuggerUrl?: string }>, () => undefined);
      webSocketDebuggerUrl = version?.webSocketDebuggerUrl ?? "";
      if (webSocketDebuggerUrl === "") await settle(100);
    }
    const make = (origins: readonly string[], endpoint = cdpEndpoint): OmegaPlaywrightBrowserToolsProvider =>
      createOmegaPlaywrightBrowserToolsProvider({ headless: true, screenshot: false, allowedOrigins: origins, cdpEndpoint: endpoint });
    const first = make([allowedOrigin]);
    const same = make([allowedOrigin], `http://localhost:${port}/`);
    const different = make([otherOrigin]);
    // The same browser by its WebSocket address, which Playwright resolves the HTTP endpoint to.
    const differentOverWs = make([otherOrigin], webSocketDebuggerUrl);
    const unbounded = createOmegaPlaywrightBrowserToolsProvider({ headless: true, screenshot: false, cdpEndpoint });
    try {
      await first.open({ url: `${allowedOrigin}/?shared=first` });
      const refusal = `CDP endpoint ${cdpEndpoint} is already attached with allowedOrigins [${allowedOrigin}]; this session has allowedOrigins [${otherOrigin}]. ` +
        "One browser shares its cookies, storage and allowed-origin boundary with every client attached to it, so a session " +
        "with other allowedOrigins or of another scope needs a browser of its own.";
      const otherBefore = otherHits.length;
      await expect(different.open({ url: `${otherOrigin}/?shared=different` })).rejects.toThrow(refusal);
      expect(webSocketDebuggerUrl).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[\w-]+$/u);
      await expect(differentOverWs.open({ url: `${otherOrigin}/?shared=different-ws` })).rejects.toThrow(
        new RegExp(`^CDP endpoint ws://127\\.0\\.0\\.1:${port} is already attached with allowedOrigins \\[`, "u")
      );
      await expect(unbounded.open({ url: `${otherOrigin}/?shared=unbounded` })).rejects.toThrow(/this session has no allowedOrigins\./u);
      expect(otherHits.slice(otherBefore)).toEqual([]);
      expect((await same.open({ url: `${allowedOrigin}/?shared=same` })).title).toBe("Landing");
      await first.close();
      await expect(different.open({ url: `${otherOrigin}/?shared=still-held` })).rejects.toThrow(/already attached with allowedOrigins/u);
      await same.close();
      expect((await different.open({ url: `${otherOrigin}/?shared=after` })).title).toBe("Other origin");
    } finally {
      for (const provider of [first, same, different, differentOverWs, unbounded]) await provider.close();
      await browser.close();
    }
  }, 90_000);
});

/** A Chromium the tests attach to: launched with a DevTools port and the switches allowedOrigins needs. */
async function devToolsChromium(): Promise<{ readonly browser: Browser; readonly webSocketDebuggerUrl: string }> {
  const reservation = createNetServer();
  const port = await listen(reservation);
  await close(reservation);
  const executablePath = resolveChromiumExecutablePath();
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath !== undefined ? { executablePath } : {}),
    args: [`--remote-debugging-port=${port}`, "--remote-debugging-address=127.0.0.1", ...ATTACH_SWITCHES, ...attachProxy.args]
  });
  for (let waited = 0; waited < 10_000; waited += 100) {
    const version = await fetch(`http://127.0.0.1:${port}/json/version`).then((response) => response.json() as Promise<{ webSocketDebuggerUrl?: string }>, () => undefined);
    if (version?.webSocketDebuggerUrl !== undefined) return { browser, webSocketDebuggerUrl: version.webSocketDebuggerUrl };
    await settle(100);
  }
  await browser.close();
  throw new Error("The DevTools endpoint never answered.");
}

/**
 * A hosted-style CDP service on one loopback port: a WebSocket upgrade for `/?sessionId=<id>&token=...` is relayed to
 * the browser `routes` names for that id, so several browsers share one host and port, told apart by the query.
 */
async function cdpRelay(routes: Map<string, string>): Promise<{ readonly endpoint: (id: string) => string; readonly stop: () => Promise<void> }> {
  const sockets = new Set<Socket>();
  const server = createServer((_request, response) => {
    response.writeHead(404);
    response.end();
  });
  server.on("upgrade", (request: IncomingMessage, socket: Socket, head: Buffer) => {
    const query = new URL(request.url ?? "/", "http://relay").searchParams;
    const target = routes.get(query.get("sessionId") ?? "");
    if (target === undefined || query.get("token") !== RELAY_TOKEN) {
      socket.destroy();
      return;
    }
    const url = new URL(target);
    const upstream = netConnect({ host: url.hostname, port: Number(url.port) }, () => {
      const lines = [`GET ${url.pathname} HTTP/1.1`];
      for (let index = 0; index < request.rawHeaders.length; index += 2) {
        const name = request.rawHeaders[index]!;
        lines.push(`${name}: ${name.toLowerCase() === "host" ? url.host : request.rawHeaders[index + 1]!}`);
      }
      upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head.length > 0) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    for (const end of [socket, upstream]) {
      sockets.add(end);
      end.on("error", () => undefined);
      end.on("close", () => {
        sockets.delete(end);
        socket.destroy();
        upstream.destroy();
      });
    }
  });
  const port = await listen(server);
  return {
    endpoint: (id) => `ws://127.0.0.1:${port}/?sessionId=${id}&token=${RELAY_TOKEN}`,
    stop: async () => {
      for (const socket of sockets) socket.destroy();
      await close(server);
    }
  };
}

describe("a hosted-style CDP service serving several browsers on one port (chromium)", () => {
  it.runIf(runsOnBrowserEngine("chromium"))(
    "sessions of other scopes attach to its different browsers; one browser is held per scope without quoting the token, and released when it dies",
    async () => {
      const launched = [await devToolsChromium(), await devToolsChromium()];
      const routes = new Map([["one", launched[0]!.webSocketDebuggerUrl], ["two", launched[1]!.webSocketDebuggerUrl]]);
      const relay = await cdpRelay(routes);
      const make = (origins: readonly string[], id: string): OmegaPlaywrightBrowserToolsProvider =>
        createOmegaPlaywrightBrowserToolsProvider({ headless: true, screenshot: false, allowedOrigins: origins, cdpEndpoint: relay.endpoint(id) });
      const onOne = make([allowedOrigin], "one");
      const onTwo = make([otherOrigin], "two");
      const otherOnOne = make([otherOrigin], "one");
      const afterRestart = make([otherOrigin], "one");
      try {
        expect((await onOne.open({ url: `${allowedOrigin}/?hosted=one` })).title).toBe("Landing");
        // Another browser of the same service, on the same host and port: its own scope.
        expect((await onTwo.open({ url: `${otherOrigin}/?hosted=two` })).title).toBe("Other origin");
        // The same browser with another scope is refused, and the refusal quotes no token.
        const refusal = await otherOnOne.open({ url: `${otherOrigin}/?hosted=one-other` }).then(() => undefined, (error: unknown) => error as Error);
        expect(refusal?.message).toMatch(new RegExp(`^CDP endpoint ws://127\\.0\\.0\\.1:\\d+ is already attached with allowedOrigins \\[${allowedOrigin.replace(/\./gu, "\\.")}\\]; this session has allowedOrigins \\[`, "u"));
        expect(`${refusal?.message} ${refusal?.stack} ${JSON.stringify(refusal)}`).not.toContain(RELAY_TOKEN);
        // The browser behind "one" dies; the service starts another for that session id. Its scope is free again.
        const oneKey = cdpEndpointKey(relay.endpoint("one"));
        expect(heldCdpEndpointKeys()).toContain(oneKey);
        await launched[0]!.browser.close();
        for (let waited = 0; waited < 10_000 && heldCdpEndpointKeys().includes(oneKey); waited += 100) await settle(100);
        expect(heldCdpEndpointKeys()).not.toContain(oneKey);
        const restarted = await devToolsChromium();
        launched.push(restarted);
        routes.set("one", restarted.webSocketDebuggerUrl);
        expect((await afterRestart.open({ url: `${otherOrigin}/?hosted=one-restarted` })).title).toBe("Other origin");
      } finally {
        for (const provider of [onOne, onTwo, otherOnOne, afterRestart]) await provider.close();
        for (const { browser } of launched) await browser.close().catch(() => undefined);
        await relay.stop();
      }
    },
    120_000
  );
});

describe("a CDP browser another provider process holds (chromium)", () => {
  it.runIf(runsOnBrowserEngine("chromium"))(
    "a session of another scope is refused while a process sharing the state directory holds the browser, and admitted once that process is gone",
    async () => {
      const stateDirectory = mkdtempSync(join(tmpdir(), "omega-cdp-state-"));
      const { browser, webSocketDebuggerUrl } = await devToolsChromium();
      const cdpEndpoint = `http://127.0.0.1:${new URL(webSocketDebuggerUrl).port}`;
      const make = (origins: readonly string[]): OmegaPlaywrightBrowserToolsProvider =>
        createOmegaPlaywrightBrowserToolsProvider({ headless: true, screenshot: false, allowedOrigins: origins, cdpEndpoint, stateDirectory });
      const different = make([otherOrigin]);
      const same = make([allowedOrigin]);
      const afterwards = make([otherOrigin]);
      // The other process holds the browser by the key this process resolves the endpoint to.
      const holder = await startCdpLockHolder(stateDirectory, await resolveCdpEndpointKey(cdpEndpoint), cdpEndpoint, { allowedOrigins: [allowedOrigin] });
      try {
        expect(holder.answer).toEqual({ held: true, pid: holder.pid });
        const otherBefore = otherHits.length;
        await expect(different.open({ url: `${otherOrigin}/?process=different` })).rejects.toThrow(
          `CDP endpoint ${cdpEndpoint} is already attached with allowedOrigins [${allowedOrigin}] by another process (pid ${holder.pid}); ` +
            `this session has allowedOrigins [${otherOrigin}]. One browser shares its cookies, storage and allowed-origin boundary ` +
            "with every client attached to it, so a session with other allowedOrigins or of another scope needs a browser of its own."
        );
        expect(otherHits.slice(otherBefore)).toEqual([]);
        expect((await same.open({ url: `${allowedOrigin}/?process=same` })).title).toBe("Landing");
        await same.close();
        // The other process dies without letting go: its entry is stale, and the browser is free.
        await holder.kill();
        expect((await afterwards.open({ url: `${otherOrigin}/?process=after` })).title).toBe("Other origin");
      } finally {
        await holder.kill();
        for (const provider of [different, same, afterwards]) await provider.close();
        await browser.close();
        rmSync(stateDirectory, { recursive: true, force: true });
      }
    },
    90_000
  );
});
