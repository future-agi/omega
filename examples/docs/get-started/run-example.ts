// Runs an example's main(model) as a user's command: the model comes from the first argument that is not a flag.
// A failure prints one plain line and a pointer to `--debug` on stderr and exits 1. A request that could not reach its
// host (no network, no DNS, a refused or timed-out connection) reads as "Could not reach <host>: <what the code means>", not as
// fetch's own "fetch failed": the line says what the code means, names a proxy variable Node ignores, and links the
// troubleshooting page. A key the provider refuses gets the command that checks it. `--debug` prints the full error with its cause first and a short stack last (the throw site, your call site, a count of the frames left out): the vendor's
// reply (masked and cut to 2 KiB), the network error, or, for a key that is not set, that no request was sent.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { inspect } from "node:util";

export async function runExample(main: (model?: string) => Promise<unknown>): Promise<void> {
  const args = process.argv.slice(2);
  const model = args.find((arg) => !arg.startsWith("--"));
  // Node keeps 10 frames, all inside the runtime for a model call: with --debug, enough to reach the caller's own code.
  if (args.includes("--debug")) Error.stackTraceLimit = Math.max(Error.stackTraceLimit, 50);
  try {
    await main(model);
  } catch (error) {
    process.exitCode = 1;
    try {
      const plain = networkSentence(error) ?? withKeyCheck(error, model);
      if (args.includes("--debug")) console.error(debugView(error, plain));
      else console.error(`${plain} Run with --debug for the full error.`);
    } catch {
      // A thrown value this cannot read (a throwing getter, an object with no prototype) still fails the run plainly.
      console.error("The example failed with a value that cannot be printed.");
    }
  }
}

/** The troubleshooting section for a model call that got no HTTP reply. */
const NETWORK_DOCS = "https://docs.futureagi.com/help/troubleshooting/model-provider-errors.html#typeerror-fetch-failed";

/** What each network code means, as the sentence reads it, and what the `--debug` Network line calls it. */
const NETWORK_CODES: Record<string, { meaning: string; result: string }> = {
  ENOTFOUND: { meaning: "the name did not resolve (ENOTFOUND), so you look offline or DNS is blocked", result: "DNS lookup failed (ENOTFOUND)" },
  EAI_AGAIN: { meaning: "the name did not resolve (EAI_AGAIN), so you look offline or DNS is blocked", result: "DNS lookup failed (EAI_AGAIN)" },
  ECONNREFUSED: { meaning: "the connection was refused (ECONNREFUSED), so nothing listens there or a firewall refuses it", result: "connect refused (ECONNREFUSED)" },
  ETIMEDOUT: { meaning: "the connection timed out (ETIMEDOUT), so the network is down or slow, or a firewall drops it", result: "connect timed out (ETIMEDOUT)" },
  UND_ERR_CONNECT_TIMEOUT: { meaning: "the connection timed out (UND_ERR_CONNECT_TIMEOUT), so the network is down or slow, or a firewall drops it", result: "connect timed out (UND_ERR_CONNECT_TIMEOUT)" },
  ECONNRESET: { meaning: "the connection was closed (ECONNRESET), so a proxy, firewall or VPN may be cutting it", result: "connection closed (ECONNRESET)" },
  EPIPE: { meaning: "the connection was closed (EPIPE), so a proxy, firewall or VPN may be cutting it", result: "connection closed (EPIPE)" },
  UND_ERR_SOCKET: { meaning: "the connection was closed (UND_ERR_SOCKET), so a proxy, firewall or VPN may be cutting it", result: "connection closed (UND_ERR_SOCKET)" },
  EHOSTUNREACH: { meaning: "there is no route to it (EHOSTUNREACH), so you look offline or the network blocks it", result: "no route to host (EHOSTUNREACH)" },
  ENETUNREACH: { meaning: "there is no route to it (ENETUNREACH), so you look offline or the network blocks it", result: "no route to host (ENETUNREACH)" }
};

/** The proxy variables Node reads under NODE_USE_ENV_PROXY, in the order they are looked up. Their values are not printed. */
const PROXY_VARIABLES = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"];

/** The host and code of a fetch failure whose cause carries one of {@link NETWORK_CODES}; `undefined` for any other error. */
function networkFailure(error: unknown): { host: string; code: string } | undefined {
  const chain = [error, ...causesOf(error)];
  const failed = chain.findIndex((entry) => entry instanceof TypeError && entry.message.startsWith("fetch failed"));
  if (failed === -1) return undefined;
  for (const entry of chain.slice(failed + 1)) {
    // Node's happy-eyeballs connect rejects with an AggregateError: its own code, or each attempt's.
    const errors = own(entry, "errors");
    for (const candidate of [entry, ...(Array.isArray(errors) ? errors : [])]) {
      const code = own(candidate, "code");
      if (typeof code === "string" && Object.hasOwn(NETWORK_CODES, code)) return { host: hostOf(candidate), code };
    }
  }
  return undefined;
}

/**
 * "Could not reach <host>: <what the code means>. <check> See <link>." when `error` is fetch's `TypeError("fetch
 * failed")`, or wraps one, and its cause carries one of {@link NETWORK_CODES}; otherwise `undefined`. A proxy variable
 * Node uses is named as a possible cause; one Node ignores is named at the end, with the fix. Names only, no values.
 */
export function networkSentence(error: unknown, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const failure = networkFailure(error);
  if (failure === undefined) return undefined;
  const names = PROXY_VARIABLES.filter((name) => (env[name] ?? "") !== "");
  const used = names.length > 0 && proxyInUse(env);
  const check = used
    ? `${listNames(names)} ${names.length === 1 ? "is" : "are"} set, so the proxy may be the cause: check that it is running and reachable, then run again.`
    : "Check your network or proxy, then run again.";
  const unused = names.length === 0 || used ? "" : ` ${listNames(names)} ${names.length === 1 ? "is" : "are"} set but unused: ${nodeReadsProxyVariables() ? "run with NODE_USE_ENV_PROXY=1." : "NODE_USE_ENV_PROXY=1 needs Node 22.21 or later."}`;
  return `Could not reach ${failure.host}: ${NETWORK_CODES[failure.code]!.meaning}. ${check} See ${NETWORK_DOCS}.${unused}`;
}

/** "A", "A and B" or "A, B and C". */
function listNames(names: readonly string[]): string {
  return names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** Whether `NODE_USE_ENV_PROXY=1` makes this Node read the proxy variables: Node 22.21 and later 22, and Node 24 and later. */
function nodeReadsProxyVariables(): boolean {
  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  return major >= 24 || (major === 22 && minor >= 21);
}

/** Whether Node sends model calls through the proxy variables: it reads them and was asked to. */
function proxyInUse(env: NodeJS.ProcessEnv): boolean {
  const asked = env.NODE_USE_ENV_PROXY === "1" || process.execArgv.includes("--use-env-proxy") || /(?:^|\s)--use-env-proxy(?:\s|$)/.test(env.NODE_OPTIONS ?? "");
  return asked && nodeReadsProxyVariables();
}

/** The `--debug` line after the plain one: "Network: host <host>, proxy <proxy>, <result>". The proxy shows host and port only. */
function networkDebugLine(error: unknown, env: NodeJS.ProcessEnv): string | undefined {
  const failure = networkFailure(error);
  if (failure === undefined) return undefined;
  const names = PROXY_VARIABLES.filter((name) => (env[name] ?? "") !== "");
  let proxy = "none";
  if (names.length > 0 && !proxyInUse(env)) proxy = `none (${listNames(names)} ${names.length === 1 ? "is" : "are"} set but unused)`;
  else if (names.length > 0) {
    proxy = `set from ${names[0]} (address not shown)`;
    try {
      const { hostname, port } = new URL(env[names[0]!]!);
      if (hostname !== "") proxy = `${port === "" ? hostname : `${hostname}:${port}`} from ${names[0]}`;
    } catch {
      // An address that does not parse stays hidden.
    }
  }
  return `Network: host ${failure.host}, proxy ${proxy}, ${NETWORK_CODES[failure.code]!.result}`;
}

/**
 * The error's message; for a key the provider refused (401 or 403 on a request that was sent), the message and the
 * command that checks the key: "Check it: `omega provider check <vendor>/<model> --live`."
 */
function withKeyCheck(error: unknown, model: string | undefined): string {
  const message = messageOf(error);
  const status = own(error, "status");
  if ((status !== 401 && status !== 403) || own(own(error, "metadata"), "dispatched") === false) return message;
  // The provider's own message names the route that failed ("Model provider anthropic:claude-sonnet-4-6 failed"); the
  // model argument, or the quickstart's default, stands in when it names only the model.
  const cause = causesOf(error).map(messageOf).join("\n");
  const route = /^Model provider (\S+) failed:/m.exec(cause)?.[1];
  const [vendor, id] = (route?.includes(":") ? route : (model ?? `openai:${route ?? "gpt-6-luna"}`)).split(":", 2);
  return vendor && id ? `${message} Check it: \`omega provider check ${vendor}/${id} --live\`.` : message;
}

/** The error fields `--debug` prints: the model provider error's own, which hold no request data. */
const DEBUG_FIELDS = ["errorType", "retryAfterMs", "refused", "code"] as const;

/**
 * The full error for `--debug`: the plain line when it differs from the message, the error's class and message,
 * whether a request was sent (and its HTTP status if one came back), the fields in {@link DEBUG_FIELDS} (`refused`
 * only when true), each cause, then the stack frames. Other fields are not printed, because a wrapper's `request` or
 * `config` can carry a key. The error itself is not changed: `status` stays on it for code that reads it.
 */
function debugView(error: unknown, plain: string): string {
  const lines: string[] = [];
  // A refused key's plain line is its message and the check command: it replaces the message in the error line.
  const extended = plain.startsWith(messageOf(error)) && plain !== messageOf(error);
  if (plain !== messageOf(error) && !extended) lines.push(plain);
  const network = networkDebugLine(error, process.env);
  if (network !== undefined) lines.push(network);
  lines.push(error instanceof Error ? `${nameOf(error)}: ${extended ? plain : error.message}` : String(error));
  const notSent = own(own(error, "metadata"), "dispatched") === false;
  const status = own(error, "status");
  // `metadata.dispatched` stays on the error for code that reads it; "No request was sent." says it here.
  if (notSent) lines.push("No request was sent.");
  else if (typeof status === "number") lines.push(`HTTP status: ${status}`);
  for (const key of DEBUG_FIELDS) {
    const value = own(error, key);
    // `refused` is printed only when true: `refused: false` says nothing a reader can act on.
    if (value !== undefined && !(key === "refused" && value !== true)) lines.push(`${key}: ${inspect(value, { breakLength: Infinity, depth: 1 })}`);
  }
  for (const cause of causesOf(error)) lines.push(`Cause: ${describe(cause)}`);
  const frames = stackFrames(error);
  if (frames.length > 0) lines.push("Stack:", ...frames);
  return lines.join("\n");
}

/** A frame in Node's own code, in an installed package or in one of Omega's packages: not the user's call site. */
const INTERNAL_FRAME = /(?:\(|at (?:async )?)(?:node:|.*[\\/]node_modules[\\/]|.*[\\/]packages[\\/][^\\/]+[\\/](?:dist|src)[\\/])/;

/** The most frames a debug stack shows when none of them is the caller's own. */
const SHOWN_FRAMES = 4;

/**
 * The stack's frames as `--debug` prints them: the throw site (the top frame) first, then the first frame outside
 * {@link INTERNAL_FRAME} (your own code), and a count of the frames left out.
 */
function stackFrames(error: unknown): string[] {
  const stack = error instanceof Error && typeof error.stack === "string" ? error.stack : "";
  const frames = stack.split("\n").filter((line) => /^\s+at /.test(line));
  if (frames.length === 0) return [];
  const user = frames.findIndex((frame) => !INTERNAL_FRAME.test(frame));
  const shown = user > 0 ? [frames[0]!, frames[user]!] : frames.slice(0, user === 0 ? 2 : SHOWN_FRAMES);
  const hidden = frames.length - shown.length;
  return hidden > 0 ? [...shown, `    ${hidden} internal frame${hidden === 1 ? "" : "s"} hidden`] : shown;
}

/** The causes under `error`, nearest first; at most 8, and a cycle stops the walk. */
function causesOf(error: unknown): unknown[] {
  const out: unknown[] = [];
  let current = own(error, "cause");
  while (current !== undefined && current !== null && out.length < 8 && !out.includes(current) && current !== error) {
    out.push(current);
    current = own(current, "cause");
  }
  return out;
}

/** The host a network error names: its `hostname`, its `address` and `port`, the first of an AggregateError's errors, or its message. */
function hostOf(entry: unknown): string {
  const hostname = own(entry, "hostname");
  if (typeof hostname === "string" && hostname !== "") return hostname;
  const direct = addressWithPort(own(entry, "address"), own(entry, "port"));
  if (direct !== undefined) return direct;
  // undici's SocketError carries the far end of its socket.
  const socket = own(entry, "socket");
  const remote = addressWithPort(own(socket, "remoteAddress"), own(socket, "remotePort"));
  if (remote !== undefined) return remote;
  const errors = own(entry, "errors");
  if (Array.isArray(errors) && errors.length > 0) {
    const first = hostOf(errors[0]);
    if (first !== "the model provider") return first;
  }
  const message = own(entry, "message");
  if (typeof message === "string") {
    const named = /\b(?:ENOTFOUND|EAI_AGAIN) (\S+)/.exec(message)?.[1]
      ?? /\b(?:ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH) (\S+)/.exec(message)?.[1]
      ?? /\(attempted address: ([^,\s)]+)/.exec(message)?.[1];
    if (named !== undefined) return named;
  }
  return "the model provider";
}

/** An address and port as shown: an IPv6 address in brackets. */
function addressWithPort(address: unknown, port: unknown): string | undefined {
  if (typeof address !== "string" || address === "") return undefined;
  const shown = address.includes(":") ? `[${address}]` : address;
  return typeof port === "number" ? `${shown}:${port}` : shown;
}

/** One cause as a line: its message, then its class (when it is not plain Error) and its code. */
function describe(cause: unknown): string {
  if (!(cause instanceof Error)) return inspect(cause, { breakLength: Infinity });
  const name = nameOf(cause), code = own(cause, "code");
  const notes = [...(name === "Error" ? [] : [name]), ...(typeof code === "string" ? [`code ${code}`] : [])];
  return notes.length === 0 ? cause.message : `${cause.message} (${notes.join(", ")})`;
}

function nameOf(error: Error): string {
  return error.name !== "Error" ? error.name : (error.constructor?.name ?? "Error");
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "object" && error !== null ? inspect(error, { breakLength: Infinity, depth: 1 }) : String(error);
}

function own(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

if (process.argv[1] === import.meta.filename) {
  const target = process.argv[2];
  if (!target) {
    console.error("Usage: run-example.ts <example-file> [model] [--debug]");
    process.exit(1);
  }
  // Keep run-example.ts in process.argv[1] so importing an absolute target path does not trip
  // the example's `process.argv[1] === import.meta.filename` guard before runExample runs.
  process.argv.splice(2, 1);
  const mod = (await import(pathToFileURL(resolve(target)).href)) as {
    main: (model?: string) => Promise<unknown>;
  };
  await runExample(mod.main);
}
