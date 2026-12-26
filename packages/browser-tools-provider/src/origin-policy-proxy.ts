/**
 * The network half of the `allowedOrigins` boundary for a browser the provider launches itself: a loopback HTTP
 * proxy that every request of the policy-bound context goes through, redirect hops included, on Chromium, Firefox
 * and WebKit alike.
 *
 * Why a proxy: Playwright's route handler sees only the first request of a redirect chain; every later hop is
 * followed inside the browser (measured on all three engines with Playwright 1.60), and WebKit refuses to fulfil a
 * 3xx at all. The browser sends each hop to its proxy as a request of its own, so this is where a redirect to an
 * unlisted origin is refused before a byte is sent there. The browser still follows every redirect itself, so a
 * 307 or 308 keeps its method and body, and a 301, 302 or 303 changes them, exactly as without the boundary.
 *
 * - Plain HTTP: the absolute-form request names the URL; an unlisted origin gets the local 451 refusal page.
 * - CONNECT (HTTPS, and WebSockets in Chromium and Firefox): the proxy answers, reads the tunnel's first bytes to
 *   learn whether it carries TLS (an `https:`/`wss:` origin) or plain text (`http:`/`ws:`), checks that origin and
 *   only then connects anywhere. A refused tunnel is closed before any connection to its host is made.
 * - Upgrade (WebSockets in WebKit): the absolute `ws:` URL is checked like a request.
 * - The proxy never follows a redirect itself and streams every allowed request and response.
 * - The caller's own proxy, when configured, carries the allowed traffic, or else the proxy the process's
 *   `HTTPS_PROXY`/`HTTP_PROXY` variables name, minus `NO_PROXY` (`egress-proxy-upstream.ts`).
 * - With `credentials`, the loopback listener serves only the browser it was started for: a request, tunnel or
 *   Upgrade without those Basic credentials gets `407` with `Proxy-Authenticate: Basic` and `Connection: close`,
 *   before its target is read or checked, so another local process can neither use the proxy nor learn the policy.
 */
import { timingSafeEqual } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isIP, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import type { Duplex } from "node:stream";

import {
  createBrowserEgressConnector,
  unbracket,
  type BrowserEgressConnector,
  type BrowserEgressDial,
  type BrowserEgressEnvironmentProxies,
  type BrowserEgressUpstreamProxy
} from "./egress-proxy-upstream.js";
import { addressInRanges, canonicalAddress, embeddedIPv4, isPrivateAddress, parseAddressRange, type AddressRange } from "./private-address.js";
import { ORIGIN_DENIAL_CONTENT_TYPE, ORIGIN_DENIAL_CSP, ORIGIN_DENIAL_HTML } from "./origin-denial-document.js";

/** One request or tunnel the proxy refused. */
export interface BrowserOriginPolicyProxyDenial {
  /** The refused URL: a request's absolute URL, or `<scheme>://host:port/` for a tunnel. */
  readonly url: string;
  /** Playwright's resource type, when the browser said what the request was for (`Sec-Fetch-Dest`). */
  readonly resourceType?: string;
  /** True when `Sec-Fetch-Dest` says the refused document is a frame (`frame` or `iframe`), not a top-level document. */
  readonly subframe?: true;
  /**
   * True for a refused CONNECT tunnel. A tunnel is not always a request: browsers also open speculative
   * connections (Chromium preconnects to its default search engine on every navigation), so a caller decides
   * whether a refused tunnel explains a failed request.
   */
  readonly tunnel?: true;
}

/** How the proxy resolves a host name and connects to a resolved address. The defaults are the system resolver and `net.connect`. */
export interface BrowserEgressNetwork {
  /** Every address the name resolves to; an IP literal resolves to itself. A rejection refuses the request. */
  readonly lookup: (hostname: string) => Promise<readonly string[]>;
  /** A TCP connection to an address the proxy has already checked. */
  readonly dial?: BrowserEgressDial;
  /** Every address of this machine's interfaces; absent: `os.networkInterfaces()`. A test seam. */
  readonly localAddresses?: () => readonly string[];
  /** How long a read of the machine's addresses is kept before the next check reads it again; absent: 60 s. */
  readonly localAddressRefreshMs?: number;
  /** Milliseconds on a monotonic clock, for the age of that read; absent: `performance.now()`. A test seam. */
  readonly monotonicNowMs?: () => number;
}

/** How long the snapshot of this machine's own addresses stays valid in deny mode. */
export const LOCAL_ADDRESS_REFRESH_MS = 60_000;

/** Names that point at a cloud metadata service; deny mode refuses them before any lookup. */
const METADATA_NAMES: ReadonlySet<string> = new Set(["metadata.google.internal", "metadata", "metadata.goog", "instance-data"]);

/** The fixed error when the first read of the machine's addresses fails; it names the option and nothing the system reported. */
export const LOCAL_ADDRESS_READ_FAILED_MESSAGE =
  "refusePrivateAddresses could not read this machine's network interfaces, so the egress proxy did not start.";

const systemLocalAddresses = (): readonly string[] =>
  Object.values(networkInterfaces()).flatMap((list) => (list ?? []).map((entry) => entry.address));

/**
 * This machine's own addresses, read when the proxy starts and again once the snapshot is older than `refreshMs`.
 * A request to one of them would be delivered locally, past any network firewall, so deny mode refuses each like
 * loopback, whether or not it is in a private range (a global IPv6 address, a public IPv4 address).
 */
function localAddressSnapshot(read: () => readonly string[], refreshMs: number, now: () => number): (address: string) => boolean {
  let known = new Set<string>();
  let readAt = Number.NEGATIVE_INFINITY;
  const refresh = (): boolean => {
    try {
      const next = new Set<string>();
      for (const address of read()) {
        const canonical = canonicalAddress(address);
        if (canonical !== undefined) next.add(canonical);
      }
      known = next;
      readAt = now();
      return true;
    } catch {
      // Keep the last good snapshot when a later read fails; the next check reads again.
      return false;
    }
  };
  // Without a first good read there is no set to judge by, so the proxy does not start.
  if (!refresh()) throw new Error(LOCAL_ADDRESS_READ_FAILED_MESSAGE);
  return (address) => {
    if (now() - readAt >= refreshMs) refresh();
    const canonical = canonicalAddress(address);
    if (canonical === undefined || known.has(canonical)) return true;
    return embeddedIPv4(address).some((embedded) => known.has(embedded));
  };
}

const systemLookup = async (hostname: string): Promise<readonly string[]> =>
  (await dnsLookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);

export interface BrowserOriginPolicyProxyOptions {
  /**
   * Deny mode: the proxy resolves every host itself and refuses the request, tunnel or Upgrade when ANY resolved
   * address is private, loopback, link-local, metadata, CGNAT, unique-local or an IPv4-mapped form of one of these
   * (`private-address.ts`), then connects to the address it checked, not to the name again. It judges every hop,
   * since the browser sends each redirect hop to it as a request of its own.
   */
  readonly refusePrivateAddresses?: boolean;
  /**
   * CIDR ranges (IPv4 or IPv6) that deny mode refuses like a private address, on every path. For local routes the
   * machine's interface list does not show (AnyIP, load-balancer addresses). Default: none. Needs `refusePrivateAddresses`.
   */
  readonly refuseAddressRanges?: readonly string[];
  /** Name resolution and dialing for deny mode; absent: the system resolver and `net.connect`. */
  readonly network?: BrowserEgressNetwork;
  /** True when the browser may contact this absolute URL. */
  readonly allows: (url: string) => boolean;
  /**
   * Called once for every refused request or tunnel, before the refusal is answered. `connectionOwner` is what `connectionOwner()` returned
   * when the connection was accepted (for a tunnel) or when the request arrived (for a plain request or an Upgrade), not when the refusal is made.
   */
  readonly onDenied: (denial: BrowserOriginPolicyProxyDenial, connectionOwner?: unknown) => void;
  /** Names who a connection belongs to. Read when a tunnel's connection is accepted and when a plain request arrives; its value is handed back to `onDenied`. */
  readonly connectionOwner?: () => unknown;
  /** The caller's own proxy; allowed traffic is forwarded through it. */
  readonly upstream?: BrowserEgressUpstreamProxy;
  /** Without `upstream`: the process's proxy variables; allowed traffic goes through the one for its scheme. */
  readonly environment?: BrowserEgressEnvironmentProxies;
  /** The Basic credentials every request, tunnel and Upgrade must carry; without them the proxy serves anyone local. */
  readonly credentials?: { readonly username: string; readonly password: string };
}

export interface BrowserOriginPolicyProxy {
  /** `http://127.0.0.1:<port>`, for Playwright's `proxy.server`. */
  readonly server: string;
  /** Stops accepting connections and ends every open request and tunnel. */
  close(): Promise<void>;
}

/** Headers that describe one connection, not the request; they are never forwarded. */
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "proxy-authorization",
  "proxy-authenticate",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade"
]);

/** `Sec-Fetch-Dest` values with a matching Playwright resource type; others are reported without one. */
const RESOURCE_TYPES: Readonly<Record<string, string>> = {
  document: "document",
  iframe: "document",
  frame: "document",
  script: "script",
  style: "stylesheet",
  image: "image",
  font: "font",
  audio: "media",
  video: "media",
  track: "media",
  manifest: "manifest",
  websocket: "websocket"
};

const FIRST_BYTES_TIMEOUT_MS = 30_000;
const PROXY_AUTHENTICATE = 'Basic realm="Omega browser egress"';
const MAX_HEADER_BYTES = 256 * 1024;

/** The parsed `refuseAddressRanges`; a value that is not a list of CIDR strings throws the fixed error. */
export function parseAddressRanges(entries: unknown): readonly AddressRange[] {
  if (entries === undefined) return [];
  if (!Array.isArray(entries)) return parseAddressRanges([undefined]);
  // One copy, read once: holes become undefined and are refused, and an overridden `map` is not consulted.
  return Array.from(entries as unknown[]).map((entry) => parseAddressRange(entry));
}

/** Starts the proxy on an ephemeral loopback port. */
export async function startBrowserOriginPolicyProxy(options: BrowserOriginPolicyProxyOptions): Promise<BrowserOriginPolicyProxy> {
  const network = Object.hasOwn(options, "network") ? options.network : undefined;
  const dial = network !== undefined && Object.hasOwn(network, "dial") ? network.dial : undefined;
  const lookup = network !== undefined && Object.hasOwn(network, "lookup") ? network.lookup : systemLookup;
  const connector = createBrowserEgressConnector(options.upstream, options.environment, dial);
  const localRead = network !== undefined && Object.hasOwn(network, "localAddresses") && typeof network.localAddresses === "function"
    ? network.localAddresses
    : systemLocalAddresses;
  const refreshMs = network !== undefined && Object.hasOwn(network, "localAddressRefreshMs") && typeof network.localAddressRefreshMs === "number" && Number.isFinite(network.localAddressRefreshMs)
    ? network.localAddressRefreshMs
    : LOCAL_ADDRESS_REFRESH_MS;
  const monotonic = network !== undefined && Object.hasOwn(network, "monotonicNowMs") && typeof network.monotonicNowMs === "function"
    ? network.monotonicNowMs
    : () => performance.now();
  const ranges = parseAddressRanges(options.refuseAddressRanges);
  const isLocalAddress = options.refusePrivateAddresses === true ? localAddressSnapshot(localRead, refreshMs, monotonic) : () => false;
  const reach: Reach = options.refusePrivateAddresses !== true
    ? async () => ({ kind: "open" })
    : async (host) => {
        // A cloud metadata name is refused before DNS: no lookup says whether it exists.
        if (METADATA_NAMES.has(host.toLowerCase().replace(/(?<!\.)\.+$/u, ""))) return { kind: "refused" };
        let addresses: readonly string[];
        try {
          addresses = isIP(host) !== 0 ? [host] : await lookup(host);
        } catch {
          return { kind: "failed" };
        }
        // A name with no address, or any address that is not public unicast (a mixed answer included), is refused.
        if (addresses.length === 0) return { kind: "failed" };
        if (addresses.some((address) => isPrivateAddress(address) || isLocalAddress(address) || addressInRanges(address, ranges))) return { kind: "refused" };
        const sorted = [...addresses].sort((left, right) => isIP(left) - isIP(right));
        return { kind: "address", address: sorted[0]! };
      };
  const expected = options.credentials === undefined
    ? undefined
    : Buffer.from(`Basic ${Buffer.from(`${options.credentials.username}:${options.credentials.password}`, "utf8").toString("base64")}`, "latin1");
  const authorized = (request: IncomingMessage): boolean => {
    if (expected === undefined) return true;
    const header = request.headers["proxy-authorization"];
    if (typeof header !== "string") return false;
    const given = Buffer.from(header, "latin1");
    return given.length === expected.length && timingSafeEqual(given, expected);
  };
  const sockets = new Set<Duplex>();
  const track = <T extends Duplex>(socket: T): T => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    return socket;
  };
  let selfPort = -1;
  const permitted = (url: URL): boolean => !isSelf(url, selfPort) && options.allows(url.href);
  const socketOwners = new WeakMap<object, unknown>();
  const readOwner = (): unknown => {
    try { return options.connectionOwner?.(); } catch { return undefined; }
  };
  const denyFor = (owner: unknown) => (url: string, resourceType: string | undefined, tunnel = false, subframe = false): void => {
    try {
      options.onDenied({ url, ...(resourceType !== undefined ? { resourceType } : {}), ...(subframe ? { subframe: true as const } : {}), ...(tunnel ? { tunnel: true as const } : {}) }, owner);
    } catch {
      // Recording a refusal must never let the refused request through.
    }
  };

  // Browsers send and accept headers far larger than Node's 16 KiB default (big cookies, long CSPs), and an upload
  // or a stream may take as long as it takes: neither limit belongs to a proxy in front of a browser.
  const server = createServer({ maxHeaderSize: MAX_HEADER_BYTES, requestTimeout: 0 }, (request, response) => {
    if (!authorized(request)) {
      request.resume();
      response.writeHead(407, "Proxy Authentication Required", {
        "proxy-authenticate": PROXY_AUTHENTICATE,
        connection: "close",
        "content-length": "0"
      });
      response.end();
      return;
    }
    forwardRequest(request, response, connector, permitted, denyFor(readOwner()), reach);
  });
  server.on("connection", (socket: Socket) => {
    socketOwners.set(socket, readOwner());
    track(socket);
  });
  server.on("connect", (request: IncomingMessage, client: Duplex, head: Buffer) => {
    if (!authorized(request)) {
      refuseUnauthorized(track(client));
      return;
    }
    forwardTunnel(request, track(client), head, connector, permitted, denyFor(socketOwners.has(client) ? socketOwners.get(client) : readOwner()), track, reach);
  });
  server.on("upgrade", (request: IncomingMessage, client: Duplex, head: Buffer) => {
    if (!authorized(request)) {
      refuseUnauthorized(track(client));
      return;
    }
    forwardUpgrade(request, track(client), head, connector, permitted, denyFor(readOwner()), track, reach);
  });
  server.on("clientError", (_error, socket: Duplex) => socket.destroy());

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = server.address();
  selfPort = typeof address === "object" && address !== null ? address.port : -1;
  return {
    server: `http://127.0.0.1:${selfPort}`,
    close: async () => {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      for (const socket of sockets) socket.destroy();
      await closed;
    }
  };
}

/** Where deny mode lets a connection go: `open` (not in deny mode), a checked `address`, `refused` or `failed` to resolve. */
type ReachResult =
  | { readonly kind: "open" }
  | { readonly kind: "address"; readonly address: string }
  | { readonly kind: "refused" }
  | { readonly kind: "failed" };
type Reach = (host: string) => Promise<ReachResult>;

/** A tunnel or Upgrade without the proxy's credentials: answered on the raw socket, then closed. */
function refuseUnauthorized(client: Duplex): void {
  client.on("error", () => client.destroy());
  client.end(
    `HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: ${PROXY_AUTHENTICATE}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`
  );
}

function forwardRequest(
  request: IncomingMessage,
  response: ServerResponse,
  connector: BrowserEgressConnector,
  permitted: (url: URL) => boolean,
  deny: (url: string, resourceType: string | undefined, tunnel?: boolean, subframe?: boolean) => void,
  reach: Reach
): void {
  const target = absoluteUrl(request.url, ["http:"]);
  if (target === undefined) {
    request.resume();
    response.writeHead(400, { "content-type": "text/plain; charset=utf-8", connection: "close" });
    response.end("The browser egress proxy accepts absolute http: requests only.");
    return;
  }
  const refuse = (record = true): void => {
    if (record) deny(target.href, resourceTypeOf(request), false, isSubframeRequest(request));
    request.resume();
    const body = Buffer.from(ORIGIN_DENIAL_HTML, "utf8");
    response.writeHead(451, "Unavailable For Legal Reasons", {
      "content-type": ORIGIN_DENIAL_CONTENT_TYPE,
      "content-security-policy": ORIGIN_DENIAL_CSP,
      "cache-control": "no-store",
      "content-length": String(body.length)
    });
    response.end(body);
  };
  if (!permitted(target)) {
    refuse();
    return;
  }
  // The request body waits in the stream before it is piped: pause so nothing is lost while the name resolves.
  request.pause();
  let abandoned = false;
  response.once("close", () => { abandoned = true; });
  void reach(unbracket(target.hostname)).then((reached) => {
    // The browser may have given up while the name resolved: nothing is opened for a request nobody waits for.
    if (abandoned) return;
    if (reached.kind === "refused") {
      refuse();
      return;
    }
    if (reached.kind === "failed") {
      // The same answer as a private address: a page cannot tell an internal name that exists from one that does not.
      refuse(false);
      return;
    }
    sendRequest(request, response, connector, target, reached.kind === "address" ? reached.address : undefined);
  }).catch((error: unknown) => endAlone(response, error));
}

function sendRequest(
  request: IncomingMessage,
  response: ServerResponse,
  connector: BrowserEgressConnector,
  target: URL,
  address: string | undefined
): void {
  const outgoing = connector.request(target, request.method ?? "GET", endToEndHeaders(request), address);
  outgoing.on("response", (incoming) => {
    if (!passHead(incoming, response)) return;
    incoming.pipe(response);
    incoming.on("error", () => response.destroy());
  });
  const unreached = (): void => {
    if (response.headersSent) return void response.destroy();
    response.writeHead(502, { "content-type": "text/plain; charset=utf-8", connection: "close" });
    response.end("The browser egress proxy could not reach the allowed origin.");
  };
  outgoing.on("error", unreached);
  // A server that switches protocols gives neither a response nor an error.
  outgoing.on("upgrade", (_answer, socket) => { socket.destroy(); unreached(); });
  response.on("close", () => {
    if (!response.writableFinished) outgoing.destroy();
  });
  request.pipe(outgoing);
}

function forwardTunnel(
  request: IncomingMessage,
  client: Duplex,
  head: Buffer,
  connector: BrowserEgressConnector,
  permitted: (url: URL) => boolean,
  deny: (url: string, resourceType: string | undefined, tunnel?: boolean) => void,
  track: <T extends Duplex>(socket: T) => T,
  reach: Reach
): void {
  client.on("error", () => client.destroy());
  const authority = parseAuthority(request.url);
  if (authority === undefined) {
    client.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    return;
  }
  client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
  void firstBytes(client, head).then(async (first) => {
    if (first === undefined) {
      client.destroy();
      return;
    }
    const tls = first[0] === 0x16;
    const target = URL.parse(`${tls ? "https" : "http"}://${authority.urlHost}:${authority.port}/`); if (target === null) return void client.destroy();
    if (!permitted(target)) {
      deny(target.href, !tls && /^GET [^\r\n]*\r\n[\s\S]*^upgrade:\s*websocket/imu.test(first.toString("latin1")) ? "websocket" : undefined, true);
      client.destroy();
      return;
    }
    const reached = await reach(authority.host);
    if (client.destroyed) return;
    if (reached.kind === "refused") {
      deny(target.href, undefined, true);
      client.destroy();
      return;
    }
    if (reached.kind === "failed") {
      client.destroy();
      return;
    }
    let upstream: Socket;
    try {
      upstream = track(await connector.openTunnel(authority.host, authority.port, tls ? "https" : "http", reached.kind === "address" ? reached.address : undefined));
    } catch {
      client.destroy();
      return;
    }
    if (client.destroyed) {
      upstream.destroy();
      return;
    }
    upstream.on("error", () => client.destroy());
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
    upstream.write(first);
    upstream.pipe(client);
    client.pipe(upstream);
    upstream.resume();
  }).catch((error: unknown) => endAlone(client, error));
}

function forwardUpgrade(
  request: IncomingMessage,
  client: Duplex,
  head: Buffer,
  connector: BrowserEgressConnector,
  permitted: (url: URL) => boolean,
  deny: (url: string, resourceType: string | undefined) => void,
  track: <T extends Duplex>(socket: T) => T,
  reach: Reach
): void {
  client.on("error", () => client.destroy());
  const target = absoluteUrl(request.url, ["ws:", "http:"]);
  if (target === undefined || !permitted(target)) {
    if (target !== undefined) deny(target.href, "websocket");
    client.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    return;
  }
  const host = unbracket(target.hostname);
  const port = target.port === "" ? 80 : Number(target.port);
  void reach(host).then((reached) => {
    if (reached.kind === "refused") {
      deny(target.href, "websocket");
      throw new Error("refused");
    }
    if (reached.kind === "failed") throw new Error("unresolved");
    return connector.openTunnel(host, port, "http", reached.kind === "address" ? reached.address : undefined);
  }).then((socket) => {
    const upstream = track(socket);
    if (client.destroyed) {
      upstream.destroy();
      return;
    }
    const lines = [`${request.method ?? "GET"} ${target.pathname}${target.search} HTTP/1.1`];
    for (let index = 0; index + 1 < request.rawHeaders.length; index += 2) {
      const name = request.rawHeaders[index]!;
      if (name.toLowerCase().startsWith("proxy-")) continue;
      lines.push(`${name}: ${request.rawHeaders[index + 1]!}`);
    }
    upstream.on("error", () => client.destroy());
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
    upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
    if (head.length > 0) upstream.write(head);
    upstream.pipe(client);
    client.pipe(upstream);
    upstream.resume();
  }, () => {
    client.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
  }).catch((error: unknown) => endAlone(client, error));
}

/** An error ends the request that caused it, not the process, and whoever runs Omega is told. A client that left is no error. */
function endAlone(connection: Duplex | ServerResponse, error: unknown): void {
  if (!connection.destroyed) {
    const reason = (error instanceof Error ? error.message : String(error)).replace(/\p{Cc}+/gu, " ").slice(0, 300);
    process.emitWarning(`The browser's proxy could not finish a request: ${reason}`, { code: "OMEGA_REQUEST_FAILED" });
  }
  connection.destroy();
}

/**
 * Passes on the head of a server's answer. A server may send what node:http does not pass on, such as a status below 100
 * or a control character in the reason phrase: the browser gets 502 for that request.
 */
function passHead(incoming: IncomingMessage, response: ServerResponse): boolean {
  try {
    response.writeHead(incoming.statusCode ?? 502, incoming.statusMessage, endToEndRawHeaders(incoming.rawHeaders));
    return true;
  } catch {
    response.writeHead(502, "Bad Gateway", { "content-type": "text/plain; charset=utf-8", connection: "close" });
    response.end("The browser egress proxy cannot pass on the answer of the allowed origin.");
    incoming.destroy();
    return false;
  }
}

/** The tunnel's first bytes (TLS ClientHello or a plain-text request line), or undefined on close or timeout. */
function firstBytes(client: Duplex, head: Buffer): Promise<Buffer | undefined> {
  if (head.length > 0) {
    client.pause();
    return Promise.resolve(head);
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => finish(undefined), FIRST_BYTES_TIMEOUT_MS);
    const finish = (chunk: Buffer | undefined): void => {
      clearTimeout(timer);
      client.removeListener("data", onData);
      client.removeListener("close", onClose);
      client.pause();
      resolve(chunk);
    };
    const onData = (chunk: Buffer): void => finish(chunk);
    const onClose = (): void => finish(undefined);
    client.on("data", onData);
    client.once("close", onClose);
  });
}

function absoluteUrl(value: string | undefined, protocols: readonly string[]): URL | undefined {
  if (value === undefined) return undefined;
  try {
    const url = new URL(value);
    return protocols.includes(url.protocol) && url.username === "" && url.password === "" ? url : undefined;
  } catch {
    return undefined;
  }
}

function parseAuthority(value: string | undefined): { host: string; urlHost: string; port: number } | undefined {
  const match = /^(\[[0-9a-f:.]+\]|[^\s:/?#[\]@]+):(\d{1,5})$/iu.exec(value ?? "");
  if (match === null) return undefined;
  const port = Number(match[2]);
  if (port < 1 || port > 65_535) return undefined;
  return { host: unbracket(match[1]!), urlHost: match[1]!, port };
}

/** A request addressed to the proxy's own port on a loopback name would loop back into it. */
function isSelf(url: URL, selfPort: number): boolean {
  const port = url.port === "" ? (url.protocol === "https:" || url.protocol === "wss:" ? 443 : 80) : Number(url.port);
  const host = unbracket(url.hostname).toLowerCase();
  return port === selfPort && (host === "localhost" || host === "::1" || host.startsWith("127."));
}

/** A document the browser asked for as a frame: `Sec-Fetch-Dest` is set by the browser, and a page cannot forge it. */
function isSubframeRequest(request: IncomingMessage): boolean {
  const destination = request.headers["sec-fetch-dest"];
  return typeof destination === "string" && (destination.toLowerCase() === "iframe" || destination.toLowerCase() === "frame");
}

function resourceTypeOf(request: IncomingMessage): string | undefined {
  const destination = request.headers["sec-fetch-dest"];
  return typeof destination === "string" ? RESOURCE_TYPES[destination.toLowerCase()] : undefined;
}

function connectionListed(headers: readonly string[]): Set<string> {
  const listed = new Set<string>();
  for (let index = 0; index + 1 < headers.length; index += 2) {
    if (headers[index]!.toLowerCase() !== "connection") continue;
    for (const token of headers[index + 1]!.split(",")) listed.add(token.trim().toLowerCase());
  }
  return listed;
}

function endToEndRawHeaders(raw: readonly string[]): string[] {
  const listed = connectionListed(raw);
  const kept: string[] = [];
  for (let index = 0; index + 1 < raw.length; index += 2) {
    const name = raw[index]!.toLowerCase();
    if (HOP_BY_HOP.has(name) || listed.has(name)) continue;
    kept.push(raw[index]!, raw[index + 1]!);
  }
  return kept;
}

function endToEndHeaders(request: IncomingMessage): Record<string, string | string[]> {
  const kept = endToEndRawHeaders(request.rawHeaders);
  const headers: Record<string, string | string[]> = {};
  for (let index = 0; index + 1 < kept.length; index += 2) {
    const name = kept[index]!.toLowerCase();
    const value = kept[index + 1]!;
    const existing = headers[name];
    headers[name] = existing === undefined ? value : Array.isArray(existing) ? [...existing, value] : [existing, value];
  }
  return headers;
}
