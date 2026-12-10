/**
 * @module errors
 *
 * Error mapping for the hosted providers. Every failure surfaces as a {@link HostedSandboxError}, a
 * {@link SandboxError} subclass, so callers that branch on `error.code` keep working whichever
 * provider is configured. The coarse `code` is one of core's existing codes; the finer `reason`
 * says what the service said. Messages never contain request headers or secret values.
 */
import { SandboxError, type SandboxErrorCode } from "@omega/core";

/** What the hosted service reported, in terms a caller can act on. */
export type HostedSandboxFailureReason =
  | "missing_api_key"
  | "unauthorized"
  | "forbidden"
  | "quota_exceeded"
  | "rate_limited"
  | "not_found"
  | "timeout"
  | "unavailable"
  | "bad_request"
  | "api_error";

/** A {@link SandboxError} raised by a hosted provider, with the service's HTTP status when there was one. */
export class HostedSandboxError extends SandboxError {
  /** What went wrong, finer than `code`. */
  readonly reason: HostedSandboxFailureReason;
  /** The HTTP status the service answered with, when it answered. */
  readonly status?: number;
  /** The hosted service, such as `daytona` or `e2b`. */
  readonly service: string;

  constructor(
    code: SandboxErrorCode,
    reason: HostedSandboxFailureReason,
    service: string,
    message: string,
    options?: { status?: number; cause?: unknown }
  ) {
    super(code, message, ownFieldOf(options, "cause") === undefined ? undefined : { cause: ownFieldOf(options, "cause") });
    this.name = "HostedSandboxError";
    this.reason = reason;
    this.service = service;
    if (ownFieldOf(options, "status") !== undefined) setOwn(this, "status", ownFieldOf(options, "status"));
  }
}

/** The error raised before any request when the API key variable is empty. */
export function missingApiKeyError(service: string, variable: string): HostedSandboxError {
  return new HostedSandboxError(
    "spawn_failed",
    "missing_api_key",
    service,
    `${service} sandbox needs an API key: set ${variable} in the environment or pass apiKey.`
  );
}

/** Map one HTTP failure to a typed error. `detail` is the service's own message, already trimmed. */
export function httpFailure(service: string, variable: string, status: number, detail: string, what: string): HostedSandboxError {
  const tail = detail.length > 0 ? `: ${detail}` : "";
  const make = (code: SandboxErrorCode, reason: HostedSandboxFailureReason, text: string): HostedSandboxError =>
    new HostedSandboxError(code, reason, service, `${service} ${what} failed (HTTP ${status}) ${text}${tail}`, { status });
  if (status === 401) return make("spawn_failed", "unauthorized", `- the API key was rejected; check ${variable}`);
  if (status === 403) return make("spawn_failed", "forbidden", `- the API key is not allowed to do this; check ${variable} and your plan`);
  if (status === 404) return make("invalid_workspace", "not_found", "- the sandbox or file does not exist");
  if (status === 402 || status === 507) return make("spawn_failed", "quota_exceeded", "- the account is out of quota or disk");
  if (status === 408 || status === 504) return make("spawn_failed", "timeout", "- the service timed out");
  if (status === 429) return make("spawn_failed", "rate_limited", "- the service is rate limiting this key");
  if (status === 400 || status === 422) return make("invalid_command", "bad_request", "- the service refused the request");
  if (status >= 500) return make("spawn_failed", "unavailable", "- the service is unavailable");
  return make("spawn_failed", "api_error", "");
}
// PPOLL-SANDBOX-b: the constructor's options as the caller set them.
import { setOwn } from "./own-fields.js";
import { ownFieldOf } from "./own-request.js";
