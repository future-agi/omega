// Direct callbacks opt in separately with OMEGA_RUN_CALLBACK_ORIGINS and OMEGA_RUN_CALLBACK_SECRET_FILE;
// they are exclusive with the legacy central wiring described below and never borrow its credential.
// The run events wiring: one concern, reading what a deployment gives `omega serve` to send run events. The events
// address (OMEGA_RUN_EVENTS_URL) is the only switch: without it the server queues and sends nothing, and refuses a
// run that names a webhook. With it, every attempt's final state is written with its run notice, which the sender
// posts to that address with the run events credential: a key id (OMEGA_RUN_EVENTS_KEY_ID, read once) and a secret
// read once from a one-shot file (OMEGA_RUN_EVENTS_SECRET_FILE) that is removed right after. The secret stays in
// this process's memory only. Neither the key id, the file's path nor the secret stays in the environment, reaches
// the worker running the project's code, or appears in a log line or in /health. Every way the wiring can be wrong
// fails closed, and /health says which (`run_events`).

import { readFileSync, unlinkSync } from "node:fs";
import type { StudioRunEventsOptions } from "@omega/studio";

export const RUN_EVENTS_URL_ENV = "OMEGA_RUN_EVENTS_URL";
export const RUN_EVENTS_KEY_ID_ENV = "OMEGA_RUN_EVENTS_KEY_ID";
export const RUN_EVENTS_SECRET_FILE_ENV = "OMEGA_RUN_EVENTS_SECRET_FILE";
/** The retired wiring that put the secret itself in the environment: refused. */
export const RUN_EVENTS_SECRET_ENV = "OMEGA_RUN_EVENTS_SECRET";
/** The four names a deployment reserves for the run events wiring (deploy/protocol.ts lists them too). */
export const RUN_EVENTS_ENV_NAMES: readonly string[] = [RUN_EVENTS_URL_ENV, RUN_EVENTS_KEY_ID_ENV, RUN_EVENTS_SECRET_FILE_ENV, RUN_EVENTS_SECRET_ENV];

const CALLBACK_HEADERS_FILE_ENV = "OMEGA_RUN_CALLBACK_HEADERS_FILE";
const CALLBACK_ENV_NAMES = ["OMEGA_RUN_CALLBACK_ORIGINS", "OMEGA_RUN_CALLBACK_SECRET_FILE", CALLBACK_HEADERS_FILE_ENV] as const;
const ENVIRONMENT = /^[a-z][a-z0-9-]{0,31}$/;

function callbackOrigins(value: string | undefined): readonly string[] {
  const origins = value?.split(",").map((origin) => origin.trim()) ?? [];
  if (origins.length < 1 || origins.length > 32 || origins.some((origin) => {
    try { return origin.length > 2048 || new URL(origin).protocol !== "https:" || new URL(origin).origin !== origin; }
    catch { return true; }
  })) throw new Error("Direct callbacks require 1 to 32 exact HTTPS origins in OMEGA_RUN_CALLBACK_ORIGINS.");
  return origins;
}

/**
 * `off`: no events address. `on`: notices are queued and sent. `no_secret` (no secret file: a restart inside the
 * same container), `no_key_id`, `secret_not_removed` (the file could not be removed) and `secret_in_env_refused`
 * (the retired wiring): notices are queued and wait, unsent, for a server that has the credential. `check_run`,
 * `invalid_revision` and `invalid_environment`: nothing is queued, and a run that names a webhook is refused.
 */
export type ServeRunEventsState =
  | "off" | "on" | "no_secret" | "no_key_id" | "secret_not_removed" | "secret_in_env_refused" | "check_run" | "invalid_revision" | "invalid_environment";

/** Where and how notices are sent. Kept in memory only. */
export interface ServeRunEventsCredential {
  readonly directOrigins?: readonly string[];
  readonly directHeaders?: Readonly<Record<string, string>>;
  readonly url: string;
  readonly keyId: string;
  readonly secret: string;
}

export interface ServeRunEvents {
  readonly state: ServeRunEventsState;
  /** Set when the store queues notices: the revision and environment every notice carries. */
  readonly notices?: StudioRunEventsOptions;
  /** Set when notices can be sent now. */
  readonly credential?: ServeRunEventsCredential;
}

export interface ServeRunEventsReadOptions {
  /** Told one line when the retired wiring is found: it names the variable, never a value. */
  readonly warn?: (line: string) => void;
  /** Removes one-shot credential files (tests); default: node:fs unlinkSync. */
  readonly unlink?: (file: string) => void;
}

/**
 * Reads the run events wiring from `env` (the server's environment, as the deployment set it). The secret file is
 * read and removed whenever it is named, and the credential names are deleted from `env` and from process.env, before
 * anything else is decided, so no outcome leaves the secret on disk or the names in the environment.
 */
export function readServeRunEvents(env: NodeJS.ProcessEnv, options: ServeRunEventsReadOptions = {}): ServeRunEvents {
  const url = env[RUN_EVENTS_URL_ENV]?.trim();
  const keyId = env[RUN_EVENTS_KEY_ID_ENV]?.trim();
  const file = env[RUN_EVENTS_SECRET_FILE_ENV]?.trim();
  const retired = env[RUN_EVENTS_SECRET_ENV] !== undefined;
  const secret = file === undefined || file === "" ? { kind: "missing" as const } : consumeSecretFile(file, options.unlink ?? unlinkSync);
  const origins = env.OMEGA_RUN_CALLBACK_ORIGINS;
  const callbackFile = env.OMEGA_RUN_CALLBACK_SECRET_FILE;
  const direct = origins !== undefined || callbackFile !== undefined;
  const callbackSecret = callbackFile ? consumeSecretFile(callbackFile, options.unlink ?? unlinkSync) : { kind: "missing" as const };
  const headersFile = env[CALLBACK_HEADERS_FILE_ENV];
  const headersRead = headersFile === undefined ? undefined : consumeSecretFile(headersFile, options.unlink ?? unlinkSync);
  for (const target of [env, process.env]) {
    delete target[RUN_EVENTS_KEY_ID_ENV];
    delete target[RUN_EVENTS_SECRET_FILE_ENV];
    delete target[RUN_EVENTS_SECRET_ENV];
    for (const name of CALLBACK_ENV_NAMES) delete target[name];
  }
  if (headersRead !== undefined && !direct) throw new Error(`${CALLBACK_HEADERS_FILE_ENV} requires direct callback mode.`);
  if (direct && (url || keyId || file || retired)) throw new Error("Central run events and direct callbacks are exclusive; remove the other mode's configuration.");
  const directHeaders = headersRead === undefined ? undefined : callbackHeaders(headersRead);
  const directOrigins = direct ? callbackOrigins(origins) : undefined;
  if (direct && callbackSecret.kind !== "read") throw new Error("Direct callback signing secret must be supplied in a removable OMEGA_RUN_CALLBACK_SECRET_FILE on every startup.");
  if (!direct && (url === undefined || url === "")) return { state: "off" };
  if (env.OMEGA_RUN_SOURCE === "check") return { state: "check_run" };
  const revision = Number(env.OMEGA_DEPLOY_REVISION);
  if (env.OMEGA_DEPLOY_REVISION === undefined || env.OMEGA_DEPLOY_REVISION.trim() === "" || !Number.isSafeInteger(revision) || revision < 1) {
    return { state: "invalid_revision" };
  }
  const environment = env.OMEGA_DEPLOY_ENV ?? "production";
  if (!ENVIRONMENT.test(environment)) return { state: "invalid_environment" };
  const notices: StudioRunEventsOptions = { environment, revision, ...(directOrigins === undefined ? {} : { directOrigins }) };
  if (directOrigins !== undefined && callbackSecret.kind === "read") {
    return { state: "on", notices, credential: {
      url: "", keyId: "", secret: callbackSecret.value, directOrigins, ...(directHeaders === undefined ? {} : { directHeaders })
    } };
  }
  if (retired) {
    options.warn?.(`omega serve: ${RUN_EVENTS_SECRET_ENV} is set; run events stay off until the deployment gives the secret as a file instead.`);
    return { state: "secret_in_env_refused", notices };
  }
  if (secret.kind === "not_removed") return { state: "secret_not_removed", notices };
  if (keyId === undefined || keyId === "") return { state: "no_key_id", notices };
  if (secret.kind === "missing") return { state: "no_secret", notices };
  return { state: "on", notices, credential: { url: url!, keyId, secret: secret.value } };
}

/** A copy of `env` without run events or callback credential names: the environment the project's code runs with. */
export function withoutRunEventsCredential(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy = { ...env };
  for (const name of [...RUN_EVENTS_ENV_NAMES, ...CALLBACK_ENV_NAMES]) delete copy[name];
  return copy;
}

type SecretRead = { readonly kind: "missing" } | { readonly kind: "not_removed" } | { readonly kind: "read"; readonly value: string };

/** Reads the one-shot secret file, then removes it. A file that cannot be removed fails closed: its value is dropped. */
function consumeSecretFile(file: string, unlink: (file: string) => void): SecretRead {
  let value: string;
  try {
    value = readFileSync(file, "utf8").replace(/\r?\n$/, "");
  } catch {
    return { kind: "missing" };
  }
  try {
    unlink(file);
  } catch {
    return { kind: "not_removed" };
  }
  return value === "" ? { kind: "missing" } : { kind: "read", value };
}

/** Validate only after consumption and environment stripping; never expose parse errors or header values. */
function callbackHeaders(read: SecretRead): Readonly<Record<string, string>> {
  const invalid = (reason: string, name?: string): Error =>
    new Error(`${CALLBACK_HEADERS_FILE_ENV}: ${reason}${name === undefined ? "" : ` (${JSON.stringify(name)})`}.`);
  if (read.kind !== "read") throw invalid("requires a readable, removable JSON file on every startup");
  let body: unknown;
  try { body = JSON.parse(read.value) as unknown; }
  catch { throw invalid("requires a JSON object of header names to strings"); }
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw invalid("requires a JSON object of header names to strings");
  const entries: [string, unknown][] = Object.entries(body);
  if (entries.length < 1 || entries.length > 32) throw invalid("requires 1 to 32 headers");
  // JSON.parse overwrites identical keys. Scan top-level key tokens too, including escaped spellings.
  // Syntax is already validated; skip whole strings so values and nested keys never become error names.
  const seen = new Set<string>();
  let depth = 0;
  for (let i = 0; i < read.value.length; i++) {
    const char = read.value[i];
    if (char === "{" || char === "[") depth++;
    else if (char === "}" || char === "]") depth--;
    else if (char === '"') {
      const start = i;
      for (i++; i < read.value.length && read.value[i] !== '"'; i++) if (read.value[i] === "\\") i++;
      if (depth !== 1 || !read.value.slice(i + 1).trimStart().startsWith(":")) continue;
      const name = JSON.parse(read.value.slice(start, i + 1)) as string;
      const lower = name.toLowerCase();
      if (seen.has(lower)) throw invalid("duplicate header name", name);
      seen.add(lower);
    }
  }
  const tokenChars = "!#$%&'*+-.^_`|~0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  const reserved = new Set([
    "content-type", "content-length", "host", "user-agent", "idempotency-key", "x-omega-signature",
    "connection", "transfer-encoding", "expect", "upgrade", "te", "trailer", "keep-alive", "proxy-authorization"
  ]);
  const headers = new Map<string, string>();
  let bytes = 0;
  for (const [name, value] of entries) {
    const lower = name.toLowerCase();
    if (name.length < 1 || name.length > 64 || [...name].some((char) => !tokenChars.includes(char))) throw invalid("invalid header name", name);
    if (reserved.has(lower) || lower.startsWith("x-omega-")) throw invalid("reserved header name", name);
    if (typeof value !== "string") throw invalid("header value must be a string", name);
    if (/[^\t\x20-\x7e]/.test(value)) throw invalid("header value must contain only visible ASCII or TAB", name);
    const size = Buffer.byteLength(value, "utf8");
    if (size > 4096) throw invalid("header value exceeds 4096 bytes", name);
    bytes += Buffer.byteLength(name, "utf8") + size;
    if (bytes > 16384) throw invalid("headers exceed 16384 bytes in total", name);
    headers.set(lower, value);
  }
  return Object.freeze(Object.fromEntries(headers));
}

// Held notices. A wiring that gives the server an events address but no credential it can use (no key id, a secret file
// it could not remove, the secret in the environment, or no secret file after a restart inside the container) still has
// the store queue notices and the server accept a run that names a webhook; a restart with a credential it can use sends
// them, within their 72-hour window. Until then each such run says why its notices are held and what to do next. Each
// sentence names settings by name only, never a value, and ends with what the person does next. "Within 72 hours of the
// run's end" is a sufficient condition: a notice's window starts when it is recorded, at or after the run's end.
const HELD: Partial<Readonly<Record<ServeRunEventsState, string>>> = {
  no_key_id: `Run events are held: this server started without a run events key id (${RUN_EVENTS_KEY_ID_ENV}). The run's notices wait in the deployment's store and are sent if the server starts with one within 72 hours of the run's end. Restart the deployment so that its server is given the key id.`,
  secret_not_removed: `Run events are held: this server read its run events secret file (${RUN_EVENTS_SECRET_FILE_ENV}) but could not remove it, so it does not use the secret. The run's notices wait in the deployment's store and are sent if the server starts with a secret file it can remove within 72 hours of the run's end. Give the secret in a file the server can remove, and restart the deployment.`,
  secret_in_env_refused: `Run events are held: the deployment gives the run events secret in ${RUN_EVENTS_SECRET_ENV}, which this server refuses. The run's notices wait in the deployment's store and are sent if the server starts with the secret in a file instead within 72 hours of the run's end. Remove ${RUN_EVENTS_SECRET_ENV}, give the secret in the file ${RUN_EVENTS_SECRET_FILE_ENV} names, and restart the deployment.`,
  no_secret: `Run events are held: this server started without its run events secret file (${RUN_EVENTS_SECRET_FILE_ENV}), as it does after a restart inside its container. The run's notices wait in the deployment's store and are sent if the server starts with a new secret file within 72 hours of the run's end. If the deployment does not restart on its own, restart it.`
};

/** Why a server in this run events state holds the notices it queues, or undefined when it does not hold them. */
export function heldRunEventsSentence(state: ServeRunEventsState): string | undefined {
  return HELD[state];
}
