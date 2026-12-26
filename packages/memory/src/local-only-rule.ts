/**
 * Local-only mode (`OMEGA_LOCAL_ONLY=1`): nothing a person typed, attached or said leaves this machine or its
 * private network. This is the rule. The one sender that asks it is in same-host-fetch.ts, and
 * {@link assertLocalOnlyUrl} is the same check for the few requests that do not go through `fetch` (a socket,
 * `node:http`). `packages/cli/src/local-only-senders.test.ts` lists every other direct network call with the reason it
 * needs neither. `@omega/managed-client` stands on no other package, so it has a copy; a test keeps the two equal.
 */
const LOCAL_ONLY_ENV = "OMEGA_LOCAL_ONLY";
/** The `code` of a {@link LocalOnlyError}. */
export const LOCAL_ONLY_ERROR_CODE = "LOCAL_ONLY_REMOTE_ROUTE" as const;

type Env = Readonly<Record<string, string | undefined>>;
/** The environment now; a browser has none. */
const runtimeEnv = (): Env => (globalThis as { process?: { env?: Env } }).process?.env ?? {};

const PROXY_ENV_NAMES = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
] as const;

const REMOTE_MODEL_MESSAGE =
  "Remote chat is disabled by local-only mode (OMEGA_LOCAL_ONLY=1). Choose Ollama/LM Studio or unset OMEGA_LOCAL_ONLY.";
const PROXY_MESSAGE =
  "Local-only mode (OMEGA_LOCAL_ONLY=1) does not send through an HTTP proxy, and one is set for this address. Add the address to NO_PROXY, or unset HTTP_PROXY, HTTPS_PROXY and ALL_PROXY.";
const REDIRECT_MESSAGE =
  "Local-only mode (OMEGA_LOCAL_ONLY=1) does not follow redirects, and the server answered with one. Use the server's final address.";

/** Whether local-only mode is on. */
export function localOnlyEnabled(env: Env = runtimeEnv()): boolean {
  const value = env[LOCAL_ONLY_ENV]?.trim().toLowerCase();
  return value !== undefined && value.length > 0 && !["0", "false", "no", "off"].includes(value);
}

function isPrivateModelIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d+$/u.test(part))) return false;
  const octets = parts.map((part) => Number(part));
  if (octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const first = octets[0]!;
  const second = octets[1]!;
  return (
    first === 10 ||
    first === 127 ||
    (first === 169 && second === 254) ||
    (first === 192 && second === 168) ||
    (first === 172 && second >= 16 && second <= 31)
  );
}

function isPrivateModelIpv6(host: string): boolean {
  const normalized = host.split("%", 1)[0]!;
  if (normalized === "::" || normalized === "::1") return true;
  // fc00::/7 is IPv6 unique-local, and fe80::/10 is link-local.
  if (/^(?:f[cd]|fe[89ab])/iu.test(normalized)) return true;
  const mapped = /^::ffff:(\d+(?:\.\d+){3})$/iu.exec(normalized)?.[1];
  if (mapped !== undefined) return isPrivateModelIpv4(mapped);
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/iu.exec(normalized);
  if (mappedHex === undefined || mappedHex === null) return false;
  const first = Number.parseInt(mappedHex[1]!, 16);
  const second = Number.parseInt(mappedHex[2]!, 16);
  return isPrivateModelIpv4(`${first >>> 8}.${first & 255}.${second >>> 8}.${second & 255}`);
}

/** True for loopback, private/link-local and `.local` model-server URLs. */
export function isLocalModelBaseUrl(value: string): boolean {
  try {
    const host = new URL(value.trim()).hostname
      .toLowerCase()
      .replace(/^\[|\]$/gu, "")
      .replace(/\.$/u, "");
    if (
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host === "0.0.0.0"
    )
      return true;
    return host.includes(":") ? isPrivateModelIpv6(host) : isPrivateModelIpv4(host);
  } catch {
    return false;
  }
}

/** Whether a proxy variable is set and NO_PROXY does not take `url` out by its exact host, a `.suffix` or `*`. */
function proxied(url: URL, env: Env): boolean {
  if (!PROXY_ENV_NAMES.some((name) => (env[name] ?? "").trim().length > 0)) return false;
  const host = url.hostname.toLowerCase();
  const port = url.port || (url.protocol === "https:" || url.protocol === "wss:" ? "443" : "80");
  return !(env.no_proxy ?? env.NO_PROXY ?? "")
    .toLowerCase()
    .split(/[,\s]+/u)
    .some((entry) => {
      const [, name = entry, onlyPort] = /^(.+):(\d+)$/u.exec(entry) ?? [];
      if (onlyPort !== undefined && onlyPort !== port) return false;
      if (name.startsWith(".") || name.startsWith("*"))
        return host.endsWith(name.replace(/^\*/u, ""));
      return name === host;
    });
}

/**
 * Why local-only mode does not send to `url`, or undefined when it may. `what` names what would be sent, for a
 * person ("Web search"); without it the message is the one for a model.
 */
export function localOnlyBlockReason(
  url: string,
  what?: string,
  env: Env = runtimeEnv(),
): string | undefined {
  if (!localOnlyEnabled(env)) return undefined;
  if (!isLocalModelBaseUrl(url)) {
    return what === undefined
      ? REMOTE_MODEL_MESSAGE
      : `${what} is off in local-only mode (OMEGA_LOCAL_ONLY=1) because it would send your text or files to another machine; unset OMEGA_LOCAL_ONLY to use it.`;
  }
  return proxied(new URL(url.trim()), env) ? PROXY_MESSAGE : undefined;
}

/** A request local-only mode refused before it was sent. It holds no address and nothing of the request. */
export class LocalOnlyError extends Error {
  readonly code = LOCAL_ONLY_ERROR_CODE;

  constructor(message = REMOTE_MODEL_MESSAGE, notSent = "Nothing was sent.") {
    super(`${message} ${notSent}`);
    this.name = "LocalOnlyError";
  }

  /** By its code, not its class: a package with a copy of this file throws the same refusal. */
  static override [Symbol.hasInstance](value: unknown): boolean {
    return value instanceof Error && (value as { code?: unknown }).code === LOCAL_ONLY_ERROR_CODE;
  }
}

/** The refusal of a redirect. */
export function localOnlyRedirectError(): LocalOnlyError {
  return new LocalOnlyError(REDIRECT_MESSAGE, "Nothing was sent to the new address.");
}

/** Throw a {@link LocalOnlyError} when local-only mode does not allow `url`. */
export function assertLocalOnlyUrl(
  input: string | URL | { readonly url: string },
  what?: string,
  env: Env = runtimeEnv(),
): void {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const reason = localOnlyBlockReason(url, what, env);
  if (reason !== undefined) throw new LocalOnlyError(reason);
}
