/**
 * @module telemetry/exit-reason
 *
 * Why a command ended with an exit code other than 0, as one word of a closed list, for `cli_invoked`. It is read from
 * the type of the error, its code and its HTTP status, or stated by the code that refuses. The text of an error is
 * never sent, and it only decides between words of this list where the command line itself was wrong.
 */
import { ownField, regExpTest } from "../own-fields.js";
import { isUserAgentSpecRefusal } from "./agent-spec-refusal.js";

/** The names a failed sign-in uses too (cancelled, network, port_in_use, refused_by_vendor, store_not_writable) mean the same. */
export const EXIT_REASONS = [
  "usage",
  "file_not_found",
  "invalid_spec",
  "no_key",
  "no_provider",
  "refused_by_vendor",
  "rate_limit",
  "vendor_error",
  "timeout",
  "network",
  "port_in_use",
  "store_not_writable",
  "check_failed",
  "sandbox_not_ready",
  "cancelled",
  "other",
] as const;

export type ExitReason = (typeof EXIT_REASONS)[number];

const DECLARED = Symbol.for("omega.telemetry.exit-reason");

const REASON_OF_CODE: ReadonlyMap<string, ExitReason> = new Map<string, ExitReason>([
  ["OMEGA_CLI_USAGE", "usage"],
  ["ENOENT", "file_not_found"],
  ["ENOTDIR", "file_not_found"],
  ["EISDIR", "file_not_found"],
  ["ENOSPC", "store_not_writable"],
  ["EROFS", "store_not_writable"],
  ["EADDRINUSE", "port_in_use"],
  ["ABORT_ERR", "cancelled"],
  ["ETIMEDOUT", "timeout"],
  ["UND_ERR_CONNECT_TIMEOUT", "timeout"],
  ["UND_ERR_HEADERS_TIMEOUT", "timeout"],
  ["UND_ERR_BODY_TIMEOUT", "timeout"],
  ["ENOTFOUND", "network"],
  ["EAI_AGAIN", "network"],
  ["ECONNREFUSED", "network"],
  ["ECONNRESET", "network"],
  ["EHOSTUNREACH", "network"],
  ["ENETUNREACH", "network"],
  ["UND_ERR_SOCKET", "network"],
]);

const REASON_OF_NAME: ReadonlyMap<string, ExitReason> = new Map<string, ExitReason>([
  ["OmegaCliUsageError", "usage"],
  ["UnknownProviderNameError", "usage"],
  ["AbortError", "cancelled"],
  ["TimeoutError", "timeout"],
]);

/** What Omega prints when the command line itself is wrong. Anything else in a text says nothing here. */
const USAGE_TEXTS: readonly RegExp[] = [
  /^Usage:\s+omega\b/u,
  /^Unknown (?:[a-z-]+ )*command:/u,
  /\brequires\s+--[a-z0-9-]+/u,
];

/** The most causes read below an error; a cycle ends there too. */
const MAX_CAUSES = 8;

interface ExitNote {
  readonly reason: ExitReason;
  readonly httpStatus?: number;
  /** Stated by the code that refused: the person has to change something, so it is not a crash. */
  readonly declared: boolean;
}

let noted: ExitNote | undefined;

/** Mark `error` as a refusal with a known reason. Its message, name and exit code stay as they are. */
export function withExitReason<T extends Error>(error: T, reason: ExitReason): T {
  Object.defineProperty(error, DECLARED, { value: reason });
  return error;
}

/** The reason {@link withExitReason} put on `error`. */
export function declaredExitReason(error: unknown): ExitReason | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const reason: unknown = Object.getOwnPropertyDescriptor(error, DECLARED)?.value;
  return EXIT_REASONS.find((known) => known === reason);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function statusOf(error: object): number | undefined {
  for (const key of ["status", "statusCode", "httpStatus"]) {
    const value = ownField(error, key);
    if (typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599)
      return value;
  }
  return undefined;
}

function reasonOfStatus(status: number): ExitReason | undefined {
  if (status === 429) return "rate_limit";
  if (status === 408 || status === 504) return "timeout";
  if (status >= 500) return "vendor_error";
  return status >= 400 ? "refused_by_vendor" : undefined;
}

/**
 * Read `error` and what caused it: the nearest status or code that says something wins. With the `command` that ended, a
 * refused agent spec the person wrote is told from one Omega built, which stays a crash.
 */
export function exitNoteOf(error: unknown, command?: string): ExitNote {
  const declared = declaredExitReason(error);
  if (declared !== undefined) return { reason: declared, declared: true };
  if (isUserAgentSpecRefusal(error, command) === true)
    return { reason: "invalid_spec", declared: true };
  let entry: unknown = error;
  for (
    let depth = 0;
    depth < MAX_CAUSES && typeof entry === "object" && entry !== null;
    depth += 1
  ) {
    const status = statusOf(entry);
    const ofStatus = status === undefined ? undefined : reasonOfStatus(status);
    if (status !== undefined && ofStatus !== undefined)
      return { reason: ofStatus, httpStatus: status, declared: false };
    const name = entry instanceof Error ? entry.name : text(ownField(entry, "name"));
    const reason =
      REASON_OF_CODE.get(text(ownField(entry, "code")) ?? "") ?? REASON_OF_NAME.get(name ?? "");
    if (reason !== undefined) return { reason, declared: false };
    entry = ownField(entry, "cause");
  }
  const message = error instanceof Error ? error.message : (text(error) ?? "");
  return {
    reason: USAGE_TEXTS.some((pattern) => regExpTest(pattern, message)) ? "usage" : "other",
    declared: false,
  };
}

/** State why the command is about to set an exit code other than 0 without throwing. */
export function noteExitReason(reason: ExitReason, httpStatus?: number): void {
  noted = { reason, declared: true, ...(httpStatus === undefined ? {} : { httpStatus }) };
}

/** `code`, with `reason` stated as why the command ends with it. */
export function exitFor(reason: ExitReason, code: number): number {
  if (code !== 0) noteExitReason(reason);
  return code;
}

/** The exit code of a command that was asked to check something: other than 0, what it checked did not pass. */
export function verdictCode(code: number): number {
  return exitFor("check_failed", code);
}

/** Remember the error a command ended with, where it is caught before the usage-data code can see it. */
export function noteExitError(error: unknown, command?: string): void {
  noted = exitNoteOf(error, command);
}

/** The exit codes of a command that Ctrl-C or a request to stop ended. */
const STOPPED: ReadonlySet<number> = new Set([130, 143]);

/** What `cli_invoked` says about `exitCode`. A stopped command was cancelled, whatever failed before that. */
export function exitReasonProperties(
  note: ExitNote | undefined,
  exitCode: number,
): { readonly failure_reason?: ExitReason; readonly http_status?: number | undefined } {
  if (exitCode === 0) return {};
  if (STOPPED.has(exitCode)) return { failure_reason: "cancelled" };
  return { failure_reason: note?.reason ?? "other", http_status: note?.httpStatus };
}

/** The note of this command, taken once. */
export function takeExitNote(): ExitNote | undefined {
  const note = noted;
  noted = undefined;
  return note;
}
