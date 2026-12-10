/**
 * How the allowed-origin egress proxy (`origin-policy-proxy.ts`) reaches an allowed origin: directly, or through
 * the proxy the caller configured for the browser (as `browser-caller-proxy.ts` reads it), minus its bypass list,
 * or, when the caller configured none, through the proxy the process's `HTTPS_PROXY`/`HTTP_PROXY` variables name,
 * minus `NO_PROXY`. The browser itself always talks to the egress proxy, so either proxy is used here, after the
 * origin check, and only allowed traffic ever reaches it; a bypass rule or `NO_PROXY` only decides whether an
 * allowed request goes direct.
 *
 * Supported upstream schemes: `http:` and `https:` (CONNECT tunnels, absolute-form requests, Basic credentials)
 * and `socks5:`/`socks5h:` (RFC 1928, with RFC 1929 username and password). Any other scheme, or a value that is not
 * a URL, is refused when the provider starts the browser, so traffic is never silently sent another way than the
 * caller asked; the refusal names the setting, never its value, so a proxy's credentials never reach an error.
 */
import { Agent as HttpAgent, request as httpRequest, type ClientRequest, type IncomingHttpHeaders, type RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, connect as netConnect, isIP, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";

/** Playwright's proxy shape (`{ server, bypass?, username?, password? }`). */
export interface BrowserEgressUpstreamProxy {
  readonly server: string;
  readonly bypass?: string;
  readonly username?: string;
  readonly password?: string;
}

/**
 * The proxy variables of the provider's process, read as undici's `EnvHttpProxyAgent` reads them
 * (`environmentEgressProxies`).
 */
export interface BrowserEgressEnvironmentProxies {
  /** From `http_proxy`, else `HTTP_PROXY`: the proxy for `http:` and `ws:` origins. */
  readonly http?: BrowserEgressUpstreamProxy;
  /** From `https_proxy`, else `HTTPS_PROXY`, else the `http` one: the proxy for `https:` and `wss:` origins. */
  readonly https?: BrowserEgressUpstreamProxy;
  /** From `no_proxy`, else `NO_PROXY`: the allowed hosts that skip the proxy (`environmentNoProxy`). */
  readonly noProxy?: string;
  /** The variable each proxy came from, for refusals. */
  readonly httpSource?: string;
  readonly httpsSource?: string;
}

/**
 * The proxy variables in `env`, as undici's `EnvHttpProxyAgent` reads them: the lower-case name first, an empty
 * value meaning none, and `https:` falling back to the `http:` proxy. Undefined when neither proxy is set.
 */
export function environmentEgressProxies(env: Readonly<Record<string, string | undefined>>): BrowserEgressEnvironmentProxies | undefined {
  const pick = (
    lower: string,
    upper: string,
    lowerValue: string | undefined,
    upperValue: string | undefined
  ): { readonly value: string; readonly source: string } | undefined => {
    const value = lowerValue ?? upperValue;
    if (value === undefined || value === "") return undefined;
    return { value, source: lowerValue !== undefined ? lower : upper };
  };
  const http = pick("http_proxy", "HTTP_PROXY", env.http_proxy, env.HTTP_PROXY);
  const https = pick("https_proxy", "HTTPS_PROXY", env.https_proxy, env.HTTPS_PROXY) ?? http;
  if (http === undefined && https === undefined) return undefined;
  const noProxy = env.no_proxy ?? env.NO_PROXY;
  return {
    ...(http !== undefined ? { http: { server: http.value }, httpSource: http.source } : {}),
    ...(https !== undefined ? { https: { server: https.value }, httpsSource: https.source } : {}),
    ...(noProxy !== undefined && noProxy !== "" ? { noProxy } : {})
  };
}

/**
 * `NO_PROXY` as undici's `EnvHttpProxyAgent` matches it: entries separated by commas or white space; `*` alone
 * means every host; an entry may end in `:port`; an entry starting with `.` or `*` matches every host ending in the
 * rest (`.example.com` and `*.example.com` match `a.example.com`); any other entry matches only that exact host
 * (an IPv6 address in brackets). Hosts compare in lower case.
 */
export function environmentNoProxy(list: string | undefined): (target: { readonly host: string; readonly port: number }) => boolean {
  const value = list ?? "";
  const entries = value
    .split(/[,\s]/u)
    .filter((entry) => entry.length > 0)
    .map((entry) => {
      const parsed = /^(.+):(\d+)$/u.exec(entry);
      return { hostname: (parsed !== null ? parsed[1]! : entry).toLowerCase(), port: parsed !== null ? Number.parseInt(parsed[2]!, 10) : 0 };
    });
  return (target) => {
    if (entries.length === 0) return false;
    if (value === "*") return true;
    const host = isIP(target.host) === 6 ? `[${target.host.toLowerCase()}]` : target.host.toLowerCase();
    return entries.some((entry) => {
      if (entry.port !== 0 && entry.port !== target.port) return false;
      if (!/^[.*]/u.test(entry.hostname)) return host === entry.hostname;
      return host.endsWith(entry.hostname.replace(/^\*/u, ""));
    });
  };
}

interface ParsedUpstream {
  readonly kind: "http" | "https" | "socks5";
  readonly host: string;
  readonly port: number;
  readonly bypass: (target: BypassTarget) => boolean;
  readonly authorization?: string;
  readonly username?: string;
  readonly password?: string;
}

/** Connects to a target host and port, through the caller's proxy when one is configured and not bypassed. */
export interface BrowserEgressConnector {
  /**
   * A raw TCP stream to `host:port` for an `http:` or `https:` origin (a tunnel when a proxy is configured). With
   * `address`, the connection (or the tunnel the caller's proxy opens) goes to that already-checked IP address, while
   * `host` still picks the route (a bypass rule or `NO_PROXY` entry names hosts).
   */
  openTunnel(host: string, port: number, scheme: "http" | "https", address?: string): Promise<Socket>;
  /**
   * Starts an HTTP request for an absolute `http:` URL; the caller writes the body and reads the response. With
   * `address`, the request goes to that already-checked IP address and keeps the `Host` header it was given.
   */
  request(target: URL, method: string, headers: IncomingHttpHeaders, address?: string): ClientRequest;
}

/** How a direct connection to an IP address is made; the default is `net.connect`. A test seam. */
export type BrowserEgressDial = (address: string, port: number) => Socket;

const CONNECT_TIMEOUT_MS = 30_000;
/** Chromium accepts response headers up to 256 KiB; Node's 16 KiB default would turn a large one into a 502. */
const MAX_HEADER_BYTES = 256 * 1024;

/**
 * Parses the caller's proxy, or, without one, the proxy variables; throws for a scheme the egress proxy cannot
 * forward through, naming the setting and never its value.
 */
export function createBrowserEgressConnector(
  upstream: BrowserEgressUpstreamProxy | undefined,
  environment?: BrowserEgressEnvironmentProxies,
  dial: BrowserEgressDial = (address, port) => netConnect({ host: address, port })
): BrowserEgressConnector {
  const via = upstream !== undefined
    ? callerRoute(parseUpstream(upstream, "the configured proxy"))
    : environment !== undefined
      ? environmentRoute(environment)
      : () => undefined;
  return {
    openTunnel: (host, port, scheme, address) => {
      const proxy = via(scheme, host, port);
      const destination = address ?? host;
      if (proxy === undefined) return connectDirect(destination, port, address !== undefined ? dial : undefined);
      return proxy.kind === "socks5" ? socks5Tunnel(proxy, destination, port) : httpConnectTunnel(proxy, destination, port);
    },
    request: (target, method, headers, address) => {
      const host = unbracket(target.hostname);
      const port = target.port === "" ? 80 : Number(target.port);
      const proxy = via("http", host, port);
      const path = `${target.pathname}${target.search}`;
      if (proxy === undefined) {
        if (address === undefined) {
          return httpRequest({ host, port, method, path, headers, setHost: false, maxHeaderSize: MAX_HEADER_BYTES });
        }
        // One agent per request, so a kept-alive socket is not reused for a different checked address.
        const agent = new HttpAgent({ keepAlive: false });
        agent.createConnection = () => dial(address, port);
        return httpRequest({ method, path, headers, setHost: false, maxHeaderSize: MAX_HEADER_BYTES, agent });
      }
      if (proxy.kind === "socks5") {
        const createConnection: RequestOptions["createConnection"] = (_options, callback) => {
          socks5Tunnel(proxy, address ?? host, port).then((socket) => {
            // The handshake left the socket paused, and Node's HTTP client never resumes a socket it is handed:
            // resume it after the client has attached its reader (the callback schedules that first).
            callback(null, socket);
            socket.resume();
          }, (error: Error) => callback(error, undefined as never));
          return undefined;
        };
        return httpRequest({ method, path, headers, setHost: false, maxHeaderSize: MAX_HEADER_BYTES, createConnection });
      }
      const options: RequestOptions = {
        host: proxy.host,
        port: proxy.port,
        method,
        path: address === undefined ? target.href : pinnedHref(target, address),
        setHost: false,
        maxHeaderSize: MAX_HEADER_BYTES,
        headers: { ...headers, ...(proxy.authorization !== undefined ? { "proxy-authorization": proxy.authorization } : {}) }
      };
      return proxy.kind === "https" ? httpsRequest(options) : httpRequest(options);
    }
  };
}

type Route = (scheme: "http" | "https", host: string, port: number) => ParsedUpstream | undefined;

function callerRoute(parsed: ParsedUpstream): Route {
  return (scheme, host, port) => (!parsed.bypass({ scheme, host: host.toLowerCase(), port }) ? parsed : undefined);
}

/** `NO_PROXY` decides only whether an allowed request goes direct; the origin check has already run. */
function environmentRoute(environment: BrowserEgressEnvironmentProxies): Route {
  const http = environment.http === undefined ? undefined : parseUpstream(environment.http, environment.httpSource ?? "HTTP_PROXY", false);
  const https = environment.https === undefined ? undefined : parseUpstream(environment.https, environment.httpsSource ?? "HTTPS_PROXY", false);
  const skip = environmentNoProxy(environment.noProxy);
  return (scheme, host, port) => (skip({ host, port }) ? undefined : scheme === "https" ? https : http);
}

/**
 * Reads a proxy setting. `label` names it in a refusal; the value is never quoted, since a proxy URL can carry
 * credentials. A caller proxy keeps its `bypass` list (Chromium's rule syntax); a proxy variable has `NO_PROXY`.
 */
function parseUpstream(upstream: BrowserEgressUpstreamProxy, label: string, withBypass = true): ParsedUpstream {
  const raw = upstream.server.trim();
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//iu.test(raw) ? raw : `http://${raw}`);
  } catch {
    // The URL parser's own error carries its input, credentials included.
    throw new Error(`allowedOrigins cannot read ${label} as a proxy URL.`);
  }
  const scheme = url.protocol.slice(0, -1).toLowerCase();
  const kind = scheme === "http" || scheme === "https" ? scheme : scheme === "socks5" || scheme === "socks5h" ? "socks5" : undefined;
  if (kind === undefined) {
    throw new Error(
      `allowedOrigins forwards through an http:, https: or socks5: proxy; ${label} uses ${scheme}:.`
    );
  }
  if (url.hostname === "") throw new Error(`allowedOrigins cannot read ${label} as a proxy URL.`);
  const defaultPort = kind === "https" ? 443 : kind === "socks5" ? 1080 : 80;
  // The caller's own credentials only (P-POLL B2): an inherited username or password is no credential of this proxy.
  const username = (Object.hasOwn(upstream, "username") ? upstream.username : undefined) ?? (url.username !== "" ? decodeUserinfo(url.username, label) : undefined);
  const password = (Object.hasOwn(upstream, "password") ? upstream.password : undefined) ?? (url.password !== "" ? decodeUserinfo(url.password, label) : undefined);
  return {
    kind,
    host: unbracket(url.hostname),
    port: url.port === "" ? defaultPort : Number(url.port),
    bypass: withBypass ? compileBypass(upstream.bypass) : () => false,
    ...(username !== undefined ? { username, password: password ?? "" } : {}),
    ...(username !== undefined && kind !== "socks5"
      ? { authorization: `Basic ${Buffer.from(`${username}:${password ?? ""}`).toString("base64")}` }
      : {})
  };
}

/** What a bypass rule is matched against: the origin the egress proxy is about to reach. */
interface BypassTarget {
  /** `http` for an http: or ws: origin, `https` for an https: or wss: origin (a TLS tunnel). */
  readonly scheme: "http" | "https";
  /** Lower case, without brackets. */
  readonly host: string;
  readonly port: number;
}

/**
 * The caller proxy's `bypass` list, entries separated by commas or semicolons, in Chromium's rule syntax. The
 * egress proxy applies it, not the browser, so it means the same in every engine:
 * - `*` matches every host, and `<local>` a host name without a dot that is not an IP address;
 * - `.example.com` and `*.example.com` match the subdomains of example.com, `*` stands for any characters anywhere
 *   else in a host pattern (`*example.com`, `intranet-*`), and any other host name matches only itself;
 * - an IP address matches itself, and `10.0.0.0/8` or `fe80::/10` matches every address in that range;
 * - a rule other than a range may start with a scheme (`https://intranet.example`, where `ws` counts as `http` and
 *   `wss` as `https`) and end with a port (`example.com:8080`, `[::1]:8080`).
 * Loopback hosts go through the caller's proxy unless a rule matches them, so `<-loopback>` changes nothing. An
 * entry that fits none of these forms matches nothing.
 */
function compileBypass(list: string | undefined): (target: BypassTarget) => boolean {
  const rules = (list ?? "")
    .split(/[,;]/u)
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0)
    .map(bypassRule);
  return (target) => rules.some((rule) => rule(target));
}

function bypassRule(entry: string): (target: BypassTarget) => boolean {
  if (entry === "*") return () => true;
  if (entry === "<local>") return (target) => !target.host.includes(".") && isIP(target.host) === 0;
  if (entry.startsWith("<")) return () => false;
  const range = /^\[?([0-9a-f:.]+)\]?\/(\d{1,3})$/u.exec(entry);
  if (range !== null) {
    const family = isIP(range[1]!);
    const bits = Number(range[2]);
    if (family === 0 || bits > (family === 4 ? 32 : 128)) return () => false;
    const addresses = new BlockList();
    addresses.addSubnet(range[1]!, bits, family === 4 ? "ipv4" : "ipv6");
    return (target) => inBlockList(addresses, target.host);
  }
  const schemed = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/u.exec(entry);
  const named = schemed?.[1];
  const scheme = named === undefined ? undefined : named === "http" || named === "ws" ? "http" : named === "https" || named === "wss" ? "https" : "other";
  const rest = schemed === null ? entry : schemed[2]!;
  const hostPort = /^\[([^\]]+)\](?::(\d+))?$/u.exec(rest) ?? /^([^:]*):(\d+)$/u.exec(rest);
  const host = hostPort === null ? rest : hostPort[1]!;
  const port = hostPort?.[2] === undefined ? undefined : Number(hostPort[2]);
  const scope = (target: BypassTarget): boolean =>
    (scheme === undefined || scheme === target.scheme) && (port === undefined || port === target.port);
  const family = isIP(host);
  if (family !== 0) {
    const address = new BlockList();
    address.addAddress(host, family === 4 ? "ipv4" : "ipv6");
    return (target) => scope(target) && inBlockList(address, target.host);
  }
  const glob = host.startsWith(".") ? `*${host}` : host;
  const literal = (part: string): string => part.replace(/[.+?^$()[\]{}|\\]/gu, "\\$&");
  const pattern = new RegExp(`^${glob.split("*").map(literal).join(".*")}$`, "u");
  return (target) => scope(target) && pattern.test(target.host);
}

function inBlockList(addresses: BlockList, host: string): boolean {
  const family = isIP(host);
  return family !== 0 && addresses.check(host, family === 4 ? "ipv4" : "ipv6");
}

function decodeUserinfo(value: string, label: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new Error(`allowedOrigins cannot read the credentials in ${label}.`);
  }
}

export function unbracket(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

/** `target` with its host replaced by the already-checked IP address, for an absolute-form request to a proxy. */
function pinnedHref(target: URL, address: string): string {
  const pinned = new URL(target.href);
  pinned.hostname = isIP(address) === 6 ? `[${address}]` : address;
  return pinned.href;
}

function connectDirect(host: string, port: number, dial?: BrowserEgressDial): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = dial !== undefined ? dial(host, port) : netConnect({ host, port });
    const timer = setTimeout(() => socket.destroy(new Error(`Connecting to ${host}:${port} timed out.`)), CONNECT_TIMEOUT_MS);
    const onError = (error: Error): void => {
      clearTimeout(timer);
      reject(error);
    };
    socket.once("error", onError);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.removeListener("error", onError);
      resolve(socket);
    });
  });
}

/** Opens a socket to the proxy itself: TCP for http: and socks5:, TLS for https:. */
function connectToProxy(proxy: ParsedUpstream): Promise<Socket> {
  if (proxy.kind !== "https") return connectDirect(proxy.host, proxy.port);
  return new Promise((resolve, reject) => {
    const socket = tlsConnect({ host: proxy.host, port: proxy.port, ...(isIP(proxy.host) === 0 ? { servername: proxy.host } : {}) });
    socket.once("secureConnect", () => {
      socket.removeListener("error", reject);
      resolve(socket);
    });
    socket.once("error", reject);
  });
}

/** Reads from `socket` until `done` returns the number of bytes it consumed; leftover bytes are unshifted. */
function readUntil(socket: Socket, done: (data: Buffer) => number | undefined): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let data = Buffer.alloc(0);
    const timer = setTimeout(() => finish(new Error("The upstream proxy did not answer in time.")), CONNECT_TIMEOUT_MS);
    const finish = (error?: Error, consumed?: number): void => {
      clearTimeout(timer);
      socket.removeListener("data", onData);
      socket.removeListener("error", onError);
      socket.removeListener("end", onEnd);
      socket.removeListener("close", onEnd);
      if (error !== undefined) {
        socket.destroy();
        reject(error);
        return;
      }
      socket.pause();
      if (consumed! < data.length) socket.unshift(data.subarray(consumed));
      resolve(data.subarray(0, consumed));
    };
    const onData = (chunk: Buffer): void => {
      data = Buffer.concat([data, chunk]);
      const consumed = done(data);
      if (consumed !== undefined) finish(undefined, consumed);
      else if (data.length > 64 * 1024) finish(new Error("The upstream proxy sent an oversized handshake."));
    };
    const onError = (error: Error): void => finish(error);
    const onEnd = (): void => finish(new Error("The upstream proxy closed the connection."));
    socket.on("data", onData);
    socket.once("error", onError);
    socket.once("end", onEnd);
    socket.once("close", onEnd);
    // A previous read of the same handshake paused the socket, and a paused stream does not flow just because a
    // listener is added: resume it, which also delivers any bytes that read unshifted.
    socket.resume();
  });
}

async function httpConnectTunnel(proxy: ParsedUpstream, host: string, port: number): Promise<Socket> {
  const socket = await connectToProxy(proxy);
  const authority = `${isIP(host) === 6 ? `[${host}]` : host}:${port}`;
  socket.write(
    `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n` +
    (proxy.authorization !== undefined ? `Proxy-Authorization: ${proxy.authorization}\r\n` : "") +
    "\r\n"
  );
  const header = await readUntil(socket, (data) => {
    const end = data.indexOf("\r\n\r\n");
    return end < 0 ? undefined : end + 4;
  });
  const status = /^HTTP\/1\.[01] (\d{3})/u.exec(header.toString("latin1"));
  if (status === null || status[1] !== "200") {
    socket.destroy();
    throw new Error(`The upstream proxy refused the tunnel to ${authority} (${status?.[1] ?? "no status"}).`);
  }
  return socket;
}

async function socks5Tunnel(proxy: ParsedUpstream, host: string, port: number): Promise<Socket> {
  const socket = await connectToProxy(proxy);
  // parseUpstream sets username and password as own fields together, or neither: an inherited one is no credential.
  const username = Object.hasOwn(proxy, "username") ? proxy.username : undefined, password = Object.hasOwn(proxy, "password") ? proxy.password : undefined;
  const withCredentials = username !== undefined;
  socket.write(Buffer.from(withCredentials ? [5, 2, 0, 2] : [5, 1, 0]));
  const method = await readUntil(socket, (data) => (data.length >= 2 ? 2 : undefined));
  if (method[0] !== 5 || (method[1] !== 0 && !(method[1] === 2 && withCredentials))) {
    socket.destroy();
    throw new Error("The SOCKS5 proxy accepted none of the offered authentication methods.");
  }
  if (method[1] === 2) {
    const user = Buffer.from(username!, "utf8");
    const pass = Buffer.from(password ?? "", "utf8");
    socket.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([pass.length]), pass]));
    const auth = await readUntil(socket, (data) => (data.length >= 2 ? 2 : undefined));
    if (auth[1] !== 0) {
      socket.destroy();
      throw new Error("The SOCKS5 proxy refused the username and password.");
    }
  }
  const family = isIP(host);
  const address = family === 4
    ? Buffer.from([1, ...host.split(".").map(Number)])
    : family === 6
      ? Buffer.concat([Buffer.from([4]), ipv6Bytes(host)])
      : Buffer.concat([Buffer.from([3, Buffer.byteLength(host)]), Buffer.from(host, "utf8")]);
  socket.write(Buffer.concat([Buffer.from([5, 1, 0]), address, Buffer.from([port >> 8, port & 0xff])]));
  const reply = await readUntil(socket, (data) => {
    if (data.length < 5) return undefined;
    const size = data[3] === 1 ? 4 : data[3] === 4 ? 16 : data[3] === 3 ? 1 + data[4]! : -1;
    if (size < 0) return data.length;
    return data.length >= 4 + size + 2 ? 4 + size + 2 : undefined;
  });
  if (reply[0] !== 5 || reply[1] !== 0) {
    socket.destroy();
    throw new Error(`The SOCKS5 proxy refused the connection to ${host}:${port} (reply ${reply[1]}).`);
  }
  return socket;
}

function ipv6Bytes(input: string): Buffer {
  // An embedded IPv4 tail (`::ffff:192.0.2.1`) becomes its two 16-bit groups first.
  const dotted = /^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/u.exec(input);
  const address = dotted === null
    ? input
    : `${dotted[1]}${((Number(dotted[2]) << 8) | Number(dotted[3])).toString(16)}:${((Number(dotted[4]) << 8) | Number(dotted[5])).toString(16)}`;
  const [head, tail] = address.includes("::") ? address.split("::") : [address, undefined];
  const left = head === "" ? [] : head!.split(":");
  const right = tail === undefined || tail === "" ? [] : tail.split(":");
  const groups = [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right];
  const bytes = Buffer.alloc(16);
  groups.forEach((group, index) => bytes.writeUInt16BE(Number.parseInt(group, 16), index * 2));
  return bytes;
}
