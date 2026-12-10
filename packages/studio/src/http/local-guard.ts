// Only this machine may talk to Studio: the server binds a loopback address, and every request must name
// this server in its Host header and, when it sends one, its Origin (same origin only).

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function normalizeBindHost(host: string): string {
  const normalized = host.trim();
  return normalized.startsWith("[") && normalized.endsWith("]") ? normalized.slice(1, -1) : normalized;
}

export function isLoopbackBindHost(bindHost: string): boolean {
  const host = normalizeBindHost(bindHost).toLowerCase();
  return host === "localhost" || host === "::1" || /^127(?:\.\d{1,3}){3}$/.test(host);
}

export function formatUrlHost(host: string): string {
  const normalized = normalizeBindHost(host);
  return normalized.includes(":") ? `[${normalized}]` : normalized;
}

type Endpoint = { scheme: string; host: string; port: number };
function endpoint(value: string, scheme = "http"): Endpoint | undefined {
  try {
    const parsed = new URL(value.includes("://") ? value : `${scheme}://${value}`);
    if (parsed.username !== "" || parsed.password !== "" || parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") return undefined;
    const protocol = parsed.protocol.slice(0, -1).toLowerCase();
    const host = normalizeBindHost(parsed.hostname).toLowerCase();
    const port = parsed.port === "" ? (protocol === "https" ? 443 : 80) : Number(parsed.port);
    return Number.isInteger(port) && port > 0 && port <= 65535 ? { scheme: protocol, host, port } : undefined;
  } catch { return undefined; }
}

export function studioRequestForbiddenReason(input: {
  readonly bindHost: string;
  readonly host: string | undefined;
  readonly origin?: string;
}): { readonly code: "host_forbidden" | "origin_forbidden"; readonly message: string } | undefined {
  const hostEndpoint = input.host === undefined || input.host.includes("://") ? undefined : endpoint(input.host);
  const bindHost = normalizeBindHost(input.bindHost).toLowerCase();
  if (isLoopbackBindHost(input.bindHost)) {
    const allowedHost = hostEndpoint !== undefined && (LOOPBACK_HOSTNAMES.has(hostEndpoint.host) || hostEndpoint.host === bindHost);
    if (!allowedHost) return { code: "host_forbidden", message: `Host ${JSON.stringify(input.host ?? "")} is not this local server` };
  }
  if (input.origin !== undefined) {
    const originEndpoint = /^http:\/\//i.test(input.origin) ? endpoint(input.origin) : undefined;
    const sameOrigin = originEndpoint !== undefined && originEndpoint.scheme === "http" &&
      originEndpoint.host === hostEndpoint?.host && originEndpoint.port === hostEndpoint.port;
    if (!sameOrigin) return { code: "origin_forbidden", message: `Origin ${JSON.stringify(input.origin)} is not this local server` };
  }
  return undefined;
}
