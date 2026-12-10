/**
 * `omega doctor --server <url>`: checks a Studio server end to end and lists which route families it serves.
 *
 * Every request is a GET with the bearer and no body: no write method, no Idempotency-Key, no redirect followed. A
 * family is "served" when its probe path is matched by a route. The server answers an unmatched route 404
 * `{ "error": { "code": "not_found", "message": "route not found" } }` (packages/studio/src/http/server.ts), while a
 * served route that does not know a resource answers 404 with its own message; only the first is "not on this server".
 * Every piece of server text is masked (the bearer too), made printable and cut before it is shown.
 *
 * The run is bounded: GET /studio/v1/info has one --timeout, then the family probes share one more (at most
 * {@link PROBE_CONCURRENCY} in flight). A probe still pending at that deadline, or not yet started, reads unknown.
 */
import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import { maskKnownSecretSpellings, secretValueSpellings } from "@omega/core";
import { cutForDisplay, maskForDisplay } from "../display-cut.js";
import { ownField, regExpExec, regExpReplace, regExpTest } from "../own-fields.js";
import { bearerSource, serverUrl, UsageError } from "../runs-remote.js";

/** The id the `--json` server report carries; the local report is `omega-doctor-report/v1`. */
export const SERVER_REPORT_PROTOCOL = "omega-doctor-server/v1";

export type ServerCheckStatus = "pass" | "warn" | "fail";
/** `fix` is the hint the human row prints after ` · fix: `, or null when the row prints none. */
export interface ServerCheck { readonly id: string; readonly status: ServerCheckStatus; readonly detail: string; readonly fix: string | null }
/**
 * Why a family row reads as it does (`--json` `reason`): `answered` (2xx), `validation` (400 or 422 from the route),
 * `resource_404` (the route's own 404 for the probe id), `route_404` (the no-route 404), `not_studio_404` (a 404 that
 * is not a Studio error body), `redirect` (3xx, not followed), `unauthorized` (401 or 403), `server_error` (5xx),
 * `unexpected_status` (any other status), `no_answer` (the probe failed or timed out) and `not_checked` (no probe was
 * sent, because the server did not answer GET /studio/v1/info as a Studio server).
 */
export type ServerFamilyReason = "answered" | "validation" | "resource_404" | "route_404" | "not_studio_404" | "redirect" | "unauthorized" |
  "server_error" | "unexpected_status" | "no_answer" | "not_checked";
export interface ServerFamilyRow {
  readonly family: string; readonly served: boolean | null; readonly path: string; readonly status: number | null; readonly reason: ServerFamilyReason;
}
export interface ServerReport {
  readonly protocol: typeof SERVER_REPORT_PROTOCOL;
  readonly server: string;
  /** False when any check failed: the exit code is 1. */
  readonly ok: boolean;
  /** How many checks failed: the human footer's count. */
  readonly problems: number;
  /**
   * The re-run command with problems, the runs list Next: when all good, else null (a warnings-only footer may name a fix).
   * It keeps the connection as given: when the token file is a problem, the human re-run line shows `<path>` instead.
   */
  readonly next: string | null;
  readonly checks: readonly ServerCheck[];
  readonly families: readonly ServerFamilyRow[];
}

export interface ServerCheckOptions {
  /** The server URL exactly as written. */
  readonly server: string;
  /** The token file path. */
  readonly tokenFile: string;
  /** The environment variable the token file path came from, when it did not come from --token-file. */
  readonly tokenFileVariable?: string;
  /** Seconds the reachability check may take, and again the family probes together. */
  readonly timeoutSeconds: number;
}

const BODY_CAP = 65536;
const TOKEN_FILE_CAP = 4096;
const DEFAULT_TIMEOUT_SECONDS = 10;
const SKEW_WARN_SECONDS = 60;
/** At most this many family probes are in flight at once. */
export const PROBE_CONCURRENCY = 4;
/** The id the probes name: no run or entry has it, so a served route answers its own 404 for it. */
export const SERVER_PROBE_ID = "doctor-probe";

/** The route families, each with the GET path that tells a served route from an unmatched one. */
export const SERVER_FAMILIES: readonly { readonly family: string; readonly path: string }[] = [
  { family: "runs", path: "/studio/v1/runs?limit=1" },
  { family: "threads", path: "/studio/v1/threads?limit=1" },
  // `omega assistants list` reads each entry's presets: a served route answers entry_not_found for the unknown entry.
  { family: "assistants", path: `/studio/v1/entries/${SERVER_PROBE_ID}/presets` },
  { family: "crons", path: "/studio/v1/crons" },
  { family: "datasets", path: "/studio/v1/datasets" },
  { family: "experiments", path: "/studio/v1/experiments" },
  { family: "evaluators", path: "/studio/v1/evaluators?limit=1" },
  { family: "prompts", path: "/studio/v1/prompts?limit=1" },
  { family: "projects", path: "/studio/v1/projects" },
  { family: "annotation queues", path: "/studio/v1/annotation-queues" },
  // An unknown run: a served route answers 404 for the run, an unserved one answers the no-route 404.
  { family: "run share", path: `/studio/v1/runs/${SERVER_PROBE_ID}/shares` }
];

/** The options `omega doctor` reads for the server checks. */
export interface ServerArguments {
  readonly server?: string;
  readonly tokenFile?: string;
  readonly timeout?: string;
  /** The arguments left over for the local doctor. */
  readonly rest: readonly string[];
}

/** `--name=value` as its two parts; undefined for any other argument. */
function regExpMatchOption(arg: string): { name: string; value: string } | undefined {
  const parts = regExpExec(/^(--[a-z-]+)=([\s\S]*)$/u, arg);
  return parts === null ? undefined : { name: parts[1]!, value: parts[2]! };
}

/** Takes `--server`, `--token-file` and `--timeout` (each once, `--name value` or `--name=value`) out of `args`. */
export function splitServerArguments(args: readonly string[]): ServerArguments {
  const found = new Map<string, string>();
  const rest: string[] = [];
  const names = ["--server", "--token-file", "--timeout"];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const split = regExpMatchOption(arg);
    const name = split === undefined ? arg : split.name;
    if (!names.includes(name)) { rest.push(arg); continue; }
    if (found.has(name)) throw new UsageError(`${name} was given more than once.`);
    const value = split === undefined ? args[++i] : split.value;
    if (value === undefined || value.length === 0 || (split === undefined && value.startsWith("--"))) throw new UsageError(`Missing value for ${name}.`);
    found.set(name, value);
  }
  const server = found.get("--server"), tokenFile = found.get("--token-file"), timeout = found.get("--timeout");
  return { ...(server === undefined ? {} : { server }), ...(tokenFile === undefined ? {} : { tokenFile }),
    ...(timeout === undefined ? {} : { timeout }), rest };
}

/** The timeout in seconds, 1 to 3600 (default 10); a usage error otherwise. */
export function timeoutSeconds(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_TIMEOUT_SECONDS;
  if (!regExpTest(/^\d+(?![\s\S])/u, raw) || Number(raw) < 1 || Number(raw) > 3600) throw new UsageError("--timeout must be a whole number of seconds from 1 to 3600.");
  return Number(raw);
}

interface Answer { readonly ok: true; readonly status: number; readonly headers: Headers; readonly body: string; readonly ms: number }
type Outcome = Answer | { readonly ok: false; readonly failure: string };

function printable(text: string): string { return regExpReplace(text, /[\p{C}\p{Zl}\p{Zp}]/gu, " "); }

/** An error's own `code`, when it is a plain upper-case code. */
function errorCode(value: unknown): string | undefined {
  const code = typeof value === "object" && value !== null && Object.hasOwn(value, "code") ? ownField(value, "code") : undefined;
  return typeof code === "string" && regExpTest(/^[A-Z][A-Z0-9_]{2,63}(?![\s\S])/u, code) ? code : undefined;
}

/**
 * The certificate-verification and handshake codes node and undici surface: OpenSSL's verify results (CERT_*,
 * UNABLE_TO_*, DEPTH_ZERO_SELF_SIGNED_CERT, SELF_SIGNED_CERT_IN_CHAIN, ...), node's ERR_TLS_* and ERR_SSL_*, and
 * EPROTO for a handshake OpenSSL ended without a library code.
 */
const TLS_CODE = /^(?:CERT_|UNABLE_TO_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_|ERR_TLS_|ERR_SSL_|HOSTNAME_MISMATCH|INVALID_CA|INVALID_PURPOSE|PATH_LENGTH_EXCEEDED|EPROTO(?![\s\S]))|TLS|SSL/u;

/** A fetch failure named by its code (a TLS code, a refused connection, a timeout), never by its message. */
export function failureName(error: unknown): string {
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) return "timed out";
  const cause = error instanceof Error && Object.hasOwn(error, "cause") ? ownField(error, "cause") : undefined;
  const inner = typeof cause === "object" && cause !== null && Object.hasOwn(cause, "cause") ? ownField(cause, "cause") : undefined;
  const code = errorCode(cause) ?? errorCode(inner);
  if (code === undefined) return "the request failed";
  if (regExpTest(TLS_CODE, code)) return `TLS: ${code}`;
  return code === "ECONNREFUSED" ? "the connection was refused" : code === "ENOTFOUND" ? "the host name was not found" : `the connection failed (${code})`;
}

async function readBounded(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > BODY_CAP) { await reader.cancel(); return ""; }
      chunks.push(value);
    }
  } catch { return ""; } finally { reader.releaseLock(); }
  return Buffer.concat(chunks).toString("utf8");
}

/** Reads a field of a parsed JSON object, own fields only. */
function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.hasOwn(value, key) ? ownField(value, key) : undefined;
}
function parseJson(text: string): unknown { try { return JSON.parse(text) as unknown; } catch { return undefined; } }

/** `served` for a probe answer: true, false (the no-route 404) or null (nothing can be said). */
export function classifyProbe(status: number, body: string): boolean | null {
  if (status >= 200 && status < 300) return true;
  if (status === 400 || status === 422) return true;
  if (status !== 404) return null;
  const error = field(parseJson(body), "error"), code = field(error, "code"), message = field(error, "message");
  if (typeof code !== "string" || typeof message !== "string") return null; // not a Studio error body: a proxy or another server
  return !(code === "not_found" && message === "route not found");
}

/** The `reason` for a probe answer; it agrees with {@link classifyProbe}. */
function probeReason(status: number, body: string): ServerFamilyReason {
  if (status >= 200 && status < 300) return "answered";
  if (status === 400 || status === 422) return "validation";
  if (status === 404) {
    const served = classifyProbe(status, body);
    return served === true ? "resource_404" : served === false ? "route_404" : "not_studio_404";
  }
  if (status >= 300 && status < 400) return "redirect";
  if (status === 401 || status === 403) return "unauthorized";
  return status >= 500 && status < 600 ? "server_error" : "unexpected_status";
}

/** `text` as one shell word: unchanged when it holds only safe characters, else single-quoted. */
function shellWord(text: string): string {
  return regExpTest(/^[A-Za-z0-9_@%+=:,./-]+(?![\s\S])/u, text) ? text : `'${regExpReplace(text, /'/gu, "'\\''")}'`;
}

/** One deadline: its signal aborts after `ms`. Built on the global timer, so a test's fake clock drives it. */
function deadline(ms: number): { readonly signal: AbortSignal; readonly clear: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

/**
 * The token file read the readTextInputFile way (runs-remote.ts): stat the path, open it O_RDONLY|O_NONBLOCK, then
 * fstat the open handle, so a FIFO or a device is refused without blocking. Its text, or why it is refused.
 */
type TokenFileRead = { readonly kind: "text"; readonly text: string; readonly mode: number } | { readonly kind: "not-file" } | { readonly kind: "too-large" };
async function readTokenFile(path: string): Promise<TokenFileRead> {
  const before = await stat(path);
  if (!before.isFile()) return { kind: "not-file" };
  if (before.size > TOKEN_FILE_CAP) return { kind: "too-large" };
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat();
    if (!opened.isFile()) return { kind: "not-file" };
    if (opened.size > TOKEN_FILE_CAP) return { kind: "too-large" };
    const buffer = Buffer.alloc(TOKEN_FILE_CAP + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > TOKEN_FILE_CAP) return { kind: "too-large" };
    return { kind: "text", text: buffer.toString("utf8", 0, length).trim(), mode: opened.mode };
  } finally { await handle.close(); }
}

export interface ServerCheckResult {
  readonly report: ServerReport;
  readonly ok: boolean;
  /** Why a family has no answer ("timed out", "TLS: <code>", ...), by family; the human table prints it. */
  readonly notes: ReadonlyMap<string, string>;
  /** What only the human report shows: the short token-file row and the connection to re-run with. */
  readonly display: ServerReportDisplay;
  readonly bearerFound: (text: string) => boolean;
}

/** The human token-file row: the cause then the path (`no such file: <path>`), and its fix for a line of its own. */
export interface TokenFileRow { readonly text: string; readonly fix: string | null }
export interface ServerReportDisplay {
  /** `--server <url> --token-file <path>` as this run had them, each one shell word. */
  readonly connection: string;
  /** The token-file row the human report prints instead of the check's `detail`; null prints the detail. */
  readonly tokenFile: TokenFileRow | null;
}
const NO_DISPLAY: ServerReportDisplay = { connection: "--server <url> --token-file <path>", tokenFile: null };

/** The check rows, in order, for one server. Never throws on a transport failure. */
export async function runServerChecks(options: ServerCheckOptions): Promise<ServerCheckResult> {
  const checks: ServerCheck[] = [];
  const timeoutMs = options.timeoutSeconds * 1000;
  let spellings: readonly string[] = [], bearerAll: RegExp | undefined;
  const redact = (text: string): string => bearerAll ? regExpReplace(maskKnownSecretSpellings(text, spellings), bearerAll, "[redacted]") : text;
  const human = (text: string, max = 160): string => cutForDisplay(printable(maskForDisplay(redact(text))), max, "…");
  const add = (id: string, status: ServerCheckStatus, detail: string, fix?: string): void => {
    checks.push({ id, status, detail: human(fix === undefined ? detail : `${detail} · fix: ${fix}`, 400), fix: fix === undefined ? null : human(fix, 400) });
  };

  const url = serverUrl(options.server); // a UsageError (exit 2) for a bad URL
  const shown = `${url.origin}${regExpReplace(url.pathname, /\/+$/u, "")}`;
  add("url", "pass", shown);
  const base = regExpReplace(regExpReplace(url.pathname, /\/+$/u, ""), /\/studio\/v1(?![\s\S])/u, "");

  // Token file: a regular file (FAIL otherwise) holding a bearer token, and private (WARN otherwise). Every row names
  // the path, and the variable when the path came from one.
  const variable = options.tokenFileVariable;
  const fileShown = human(options.tokenFile, 200);
  const named = variable === undefined ? fileShown : `${fileShown} (from ${variable})`;
  const where = `the token file ${named}`;
  // The re-run and Next: lines: from a variable, the variable itself, so its value is not printed.
  const connection = `--server ${shellWord(human(shown))} --token-file ${variable === undefined ? shellWord(fileShown) : `"$${variable}"`}`;
  // The token-file check: `detail` for --json as before, and a short human row, `<cause>: <path>`, whose fix the human
  // report prints on a line of its own.
  let tokenFileRow: TokenFileRow | null = null;
  const addFile = (status: ServerCheckStatus, detail: string, cause: string, fix?: string): void => {
    add("token-file", status, detail, fix);
    tokenFileRow = { text: human(`${cause}: ${named}`, 400), fix: fix === undefined ? null : human(fix, 400) };
  };
  const unreadable = (error: unknown): void => {
    const code = errorCode(error);
    const why = code === "ENOENT" ? "no such file" : code === "EACCES" || code === "EPERM" ? "permission denied"
      : code === "ENOTDIR" ? "a parent of it is not a directory" : code === undefined ? "unreadable" : `unreadable (${code})`;
    const fix = code === "EACCES" || code === "EPERM" ? "run as the user who owns the file, or pass a token file you can read"
      : "pass --token-file with the token file the server wrote (omega serve prints its path at start)";
    addFile("fail", `cannot read ${named}: ${why}`, why, fix);
  };
  // The token row names the variable too, whatever it says, when the token file came from one.
  const addToken = (status: ServerCheckStatus, detail: string, fix?: string): void => {
    add("token", status, variable === undefined ? detail : `${detail} · token file from ${variable}`, fix);
  };
  let token: string | undefined;
  try {
    const read = await readTokenFile(options.tokenFile);
    if (read.kind === "not-file") addFile("fail", `${where} is not a regular file`, "not a regular file", "pass a token file that is a regular file holding the bearer token");
    else if (read.kind === "too-large") {
      addFile("fail", `${where} is too large to hold one bearer token`, "too large to hold one bearer token", "write only the server's token to the file");
    } else {
      const { text, mode } = read;
      if (!regExpTest(/^[A-Za-z0-9._~+/-]{20,}=*(?![\s\S])/u, text)) {
        addFile("fail", `${where} does not hold one bearer token of at least 20 characters`, "holds no bearer token of 20 or more characters",
          "write the server's token to the file");
      } else if (process.platform !== "win32" && (mode & 0o077) !== 0) {
        token = text;
        const readable = `readable by others (mode ${(mode & 0o777).toString(8)})`;
        addFile("warn", `${where} is ${readable}`, readable, `chmod 600 ${shellWord(fileShown)}`);
      } else { token = text; addFile("pass", `${where} is private and holds a bearer token`, "private"); }
    }
  } catch (error) {
    if (!checks.some((check) => check.id === "token-file")) unreadable(error);
  }
  if (token !== undefined) {
    spellings = secretValueSpellings([token]);
    bearerAll = new RegExp(bearerSource(token), "g");
  }

  const get = async (path: string, signal: AbortSignal): Promise<Outcome> => {
    const started = performance.now();
    try {
      const response = await fetch(`${url.origin}${base}${path}`, {
        method: "GET",
        headers: { accept: "application/json", ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) },
        redirect: "manual",
        signal
      });
      const body = await readBounded(response);
      return { ok: true, status: response.status, headers: response.headers, body, ms: Math.round(performance.now() - started) };
    } catch (error) { return { ok: false, failure: failureName(error) }; }
  };

  const families: ServerFamilyRow[] = [];
  const notes = new Map<string, string>();
  const order = ["url", "reachable", "token-file", "token", "protocol", "clock-skew"];
  const finish = (): ServerCheckResult => {
    // Exactly one token row: when nothing above confirmed or refused the token, say why it was not checked.
    if (!checks.some((check) => check.id === "token")) {
      addToken("warn", token === undefined ? "not checked: there is no usable token" : "not checked: the server did not answer an authenticated read");
    }
    checks.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
    const problems = checks.filter((check) => check.status === "fail").length, ok = problems === 0;
    // Re-run on problems, runs list when all good, null on warnings alone (the human footer may name a runnable fix). The
    // human re-run line shows `<path>` for a failed token file, and so does this one.
    // A failed token file or token is never repeated: next asks for the path omega serve printed, as the human footer does.
    const rerun = checks.some((check) => (check.id === "token-file" || check.id === "token") && check.status === "fail") ? `--server ${shellWord(human(shown))} --token-file <path>` : connection;
    const next = !ok ? `omega doctor ${rerun}` : checks.some((check) => check.status === "warn") ? null : `omega runs list ${connection}`;
    const report: ServerReport = { protocol: SERVER_REPORT_PROTOCOL, server: human(shown), ok, problems, next, checks, families };
    return {
      report, notes, ok, display: { connection, tokenFile: tokenFileRow },
      bearerFound: (text) => bearerAll !== undefined && regExpTest(new RegExp(bearerAll.source), text)
    };
  };
  /** Every family without a probe: the server asked for a token (`unauthorized`), or it is not checked at all. */
  const unknownFamilies = (status: number | null, reason: "unauthorized" | "not_checked" = "not_checked"): void => {
    for (const row of SERVER_FAMILIES) families.push({ family: row.family, served: null, path: row.path, status, reason });
  };

  const reach = deadline(timeoutMs);
  const info = await get("/studio/v1/info", reach.signal).finally(reach.clear);
  if (!info.ok) {
    add("reachable", "fail", `GET /studio/v1/info: ${info.failure}`, "check the URL, the network and that the server is running");
    unknownFamilies(null);
    return finish();
  }
  const redirect = info.status >= 300 && info.status < 400;
  if (info.status === 200 || info.status === 401 || info.status === 403) add("reachable", "pass", `GET /studio/v1/info answered ${info.status} in ${info.ms} ms`);
  else if (redirect) add("reachable", "fail", `GET /studio/v1/info answered ${info.status} (a redirect; not followed) in ${info.ms} ms`, "use the server's final URL");
  else add("reachable", "fail", `GET /studio/v1/info answered ${info.status} in ${info.ms} ms`, "check that the URL is a Studio server");

  if (info.status === 401 || info.status === 403) {
    if (token === undefined) {
      addToken("warn", `not checked: no token was sent, and the server requires one (HTTP ${info.status})`);
      add("protocol", "warn", "not read: the server requires a token");
    } else {
      addToken("fail", `the server rejected the token (HTTP ${info.status})`, "use a token this server issued");
      add("protocol", "warn", "not read: the token was rejected");
    }
    unknownFamilies(info.status, "unauthorized");
    return finish();
  }
  if (info.status !== 200) {
    add("protocol", "warn", "not read: /studio/v1/info did not answer 200");
    unknownFamilies(info.status);
    return finish();
  }
  const body = parseJson(info.body), server = field(body, "server");
  const protocol = field(body, "protocol"), name = field(server, "name"), version = field(server, "version"), supported = field(body, "supported");
  const text = (value: unknown): string => typeof value === "string" ? human(value, 60) : "?";
  const list = Array.isArray(supported) ? supported.map(text).join(",") : "?";
  if (typeof protocol !== "string") {
    // A page, a proxy or another API answered 200: nothing it says about routes is about Studio.
    add("protocol", "fail", "GET /studio/v1/info did not answer a Studio info document", "check that the URL is a Studio server");
    unknownFamilies(info.status);
    return finish();
  }
  add("protocol", "pass", `protocol ${text(protocol)} (supported ${list}) · server ${text(name)} ${text(version)}`);

  const date = info.headers.get("date");
  if (date === null) add("clock-skew", "pass", "the server sent no Date header; skew not measured");
  else {
    const when = Date.parse(date);
    if (Number.isNaN(when)) add("clock-skew", "warn", "the server's Date header is not a date");
    else {
      const skew = Math.round((when - Date.now()) / 1000);
      const reading = skew === 0 ? "in sync (0 s)" : `server clock ${skew > 0 ? "ahead of" : "behind"} this one by ${Math.abs(skew)} s`;
      add("clock-skew", Math.abs(skew) > SKEW_WARN_SECONDS ? "warn" : "pass", reading,
        Math.abs(skew) > SKEW_WARN_SECONDS ? "set both clocks from a time source" : undefined);
    }
  }

  // The family probes: at most PROBE_CONCURRENCY at once, all under one deadline; none starts after it.
  const answers: (Outcome | undefined)[] = SERVER_FAMILIES.map(() => undefined);
  const probes = deadline(timeoutMs);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < SERVER_FAMILIES.length && !probes.signal.aborted) {
      const index = next++;
      answers[index] = await get(SERVER_FAMILIES[index]!.path, probes.signal);
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, SERVER_FAMILIES.length) }, worker));
  } finally { probes.clear(); }

  SERVER_FAMILIES.forEach((row, index) => {
    const answer = answers[index];
    if (answer === undefined || !answer.ok) {
      families.push({ family: row.family, served: null, path: row.path, status: null, reason: "no_answer" });
      notes.set(row.family, answer === undefined ? "timed out" : answer.failure);
      return;
    }
    const reason = probeReason(answer.status, answer.body);
    families.push({ family: row.family, served: classifyProbe(answer.status, answer.body), path: row.path, status: answer.status, reason });
    // The runs read is the authenticated read that confirms the token; with no token sent it confirms nothing.
    if (row.family === "runs" && token !== undefined) {
      if (answer.status === 200) addToken("pass", `the token is accepted: GET ${row.path} answered 200`);
      else if (answer.status === 401 || answer.status === 403) addToken("fail", `the server rejected the token (HTTP ${answer.status})`, "use a token this server issued");
      else addToken("warn", `GET ${row.path} answered ${answer.status}; the token was not confirmed`);
    }
  });
  return finish();
}

const GLYPH: Record<ServerCheckStatus, string> = { pass: "✓", warn: "▲", fail: "✗" };

/** What a served route's own 404 for the probe id means, by family; any other family reads "the probe found nothing". */
const RESOURCE_404_MEANING: ReadonlyMap<string, string> = new Map([
  ["assistants", "the probe entry has no presets"],
  ["run share", "the probe run has no shares"]
]);

/**
 * A family row's verdict and why, in plain words: "✓ served (the route answers; the probe entry has no presets)",
 * "– not on this server". The probe path, a served 404 and the probe id stay in --json.
 */
function familyState(row: ServerFamilyRow, note: string | undefined): string {
  const status = String(row.status);
  switch (row.reason) {
    case "answered": return "✓ served";
    case "validation": return `✓ served (the route answered ${status})`;
    case "resource_404": return `✓ served (the route answers; ${RESOURCE_404_MEANING.get(row.family) ?? "the probe found nothing"})`;
    case "route_404": return "– not on this server";
    case "not_studio_404": return "? unknown (a 404 that is not a Studio error)";
    case "redirect": return `? unknown (redirect ${status}, not followed)`;
    case "unauthorized": return `? unknown (the token was not accepted: ${status})`;
    case "server_error": return `? unknown (server error ${status})`;
    case "unexpected_status": return `? unknown (unexpected status ${status})`;
    case "no_answer": return `? unknown (${note ?? "no answer"})`;
    case "not_checked": return "? unknown (not checked)";
  }
}

/**
 * The human report: one row per check, then the family table, then the verdict. `notes` names why a family has no
 * answer; `display` gives the short token-file row and the connection the re-run and Next: lines repeat. The family
 * rows never print their probe paths (--json has them). When no family was probed with an accepted token, or none was
 * probed at all, the table is one line. When the token file is a problem, the re-run line asks for `<path>` rather
 * than repeat the bad one.
 */
export function formatServerReport(report: ServerReport, notes: ReadonlyMap<string, string> = new Map(), display: ServerReportDisplay = NO_DISPLAY): string {
  const lines = [`omega doctor --server ${report.server} — checking a Studio server`, ""];
  for (const check of report.checks) {
    const short = check.id === "token-file" ? display.tokenFile : null;
    if (short === null) { lines.push(`  ${GLYPH[check.status]} ${check.id} · ${check.detail}`); continue; }
    lines.push(`  ${GLYPH[check.status]} ${check.id} · ${short.text}`);
    if (short.fix !== null) lines.push(`      fix: ${short.fix}`);
  }
  lines.push("");
  const every = (reason: ServerFamilyReason): boolean => report.families.length > 0 && report.families.every((row) => row.reason === reason);
  if (every("unauthorized")) lines.push("  Feature families not checked: the server needs a valid token");
  else if (every("not_checked")) lines.push("  Feature families not checked: fix the problems above first");
  else {
    lines.push("  Feature families");
    const width = Math.max(...report.families.map((row) => row.family.length), 0);
    for (const row of report.families) lines.push(`    ${row.family.padEnd(width)}  ${familyState(row, notes.get(row.family))}`);
  }
  const failed = report.checks.filter((check) => check.status === "fail").map((check) => check.id);
  const warned = report.checks.some((check) => check.status === "warn");
  lines.push("");
  if (failed.length > 0) {
    const one = failed.length === 1;
    // Pasting the bad token file, or the same file with a rejected token, would fail again: ask for a path instead.
    const rerun = failed.includes("token-file") || failed.includes("token") ? `--server ${shellWord(report.server)} --token-file <path>` : display.connection;
    lines.push(`  ✗ ${failed.length} problem${one ? "" : "s"}: ${failed.join(", ")}. Fix ${one ? "it" : "them"} and re-run: omega doctor ${rerun}`);
  } else if (warned) lines.push(`  ${warningsFooter(report.checks)}`);
  else lines.push("  ✓ all good", `  Next: omega runs list ${display.connection}`);
  return `${lines.join("\n")}\n`;
}

/** The command words a warning's fix may start with for the footer to offer it as `Next:`; any other fix is advice. */
const RUNNABLE_FIX_WORDS: readonly string[] = ["chmod", "omega", "export"];

/**
 * Warnings alone, as the local doctor ends: `▲ 2 warnings: token-file, clock-skew. Next: chmod 600 <path>`. Next is the
 * first warning fix that is a runnable command; with none, the line ends after the names. --json `next` stays null.
 */
function warningsFooter(checks: readonly ServerCheck[]): string {
  const warned = checks.filter((check) => check.status === "warn");
  const head = `▲ ${warned.length} warning${warned.length === 1 ? "" : "s"}: ${warned.map((check) => check.id).join(", ")}.`;
  const runnable = (fix: string | null): fix is string => fix !== null && RUNNABLE_FIX_WORDS.some((word) => fix.startsWith(`${word} `));
  const next = warned.map((check) => check.fix).find(runnable);
  return next === undefined ? head : `${head} Next: ${next}`;
}
