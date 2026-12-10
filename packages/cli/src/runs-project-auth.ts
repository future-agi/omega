import { AsyncLocalStorage } from "node:async_hooks";
import { closeSync, constants, fstatSync, openSync, readSync, statSync } from "node:fs";
import { maskKnownSecretSpellings, maskKnownSecretSpellingsInJson, secretValueSpellings, type JsonValue } from "@omega/core";
import { ownField, regExpTest } from "./own-fields.js";

/**
 * The user credential an `omega runs` command sends to a server with project authentication, in the header the agent
 * server hands to the project's authenticate hook (packages/agent-server/src/serve/front-server.ts PROJECT_AUTHORIZATION_HEADER).
 * The serve bearer identifies the endpoint only; this header identifies the user. Like the bearer, the credential is read
 * from a file, not from argv: `--project-auth-file <path>` with the `--server`/`--token-file` pair, or
 * OMEGA_RUNS_PROJECT_AUTH_FILE with the OMEGA_RUNS_SERVER/OMEGA_RUNS_TOKEN_FILE pair. Sources do not mix, and a profile
 * connection sends none.
 */
export const PROJECT_AUTH_FLAG = "--project-auth-file";
export const PROJECT_AUTH_ENV = "OMEGA_RUNS_PROJECT_AUTH_FILE";
export const PROJECT_AUTH_HEADER = "x-omega-project-authorization";
/** The agent server refuses a longer header value (front-server.ts CREDENTIAL_HEADER_BYTES). */
const MAX_BYTES = 8192;
/** Shorter values cannot be masked in output (secretValueSpellings keeps spellings of 8 characters or more). */
const MIN_LENGTH = 8;

export class ProjectAuthUsageError extends Error {}

interface ProjectAuthState {
  /** The `--project-auth-file` path typed on this command. */
  readonly flagFile: string | undefined;
  credential: string | undefined;
  spellings: readonly string[];
  /** Where the credential came from: the option or the environment variable, for messages. */
  from: string | undefined;
}

const storage = new AsyncLocalStorage<ProjectAuthState>();

function env(key: string): string | undefined { return Object.hasOwn(process.env, key) ? ownField(process.env, key) : undefined; }

/**
 * `args` without `--project-auth-file <path>`, and the path. Refused: a repeated option, a missing value, the `=` form, and
 * the option without `--server` and `--token-file` on the same command.
 */
export function takeProjectAuthFlag(args: readonly string[]): { args: string[]; file: string | undefined } {
  const rest: string[] = [];
  let file: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg.startsWith(`${PROJECT_AUTH_FLAG}=`)) throw new ProjectAuthUsageError(`Give ${PROJECT_AUTH_FLAG} its path as a separate argument.`);
    if (arg !== PROJECT_AUTH_FLAG) { rest.push(arg); continue; }
    if (file !== undefined) throw new ProjectAuthUsageError(`${PROJECT_AUTH_FLAG} must not be repeated.`);
    const value = args[index + 1];
    if (value === undefined || value.length === 0 || value.startsWith("--")) throw new ProjectAuthUsageError(`Missing value for ${PROJECT_AUTH_FLAG}.`);
    file = value; index++;
  }
  if (file !== undefined && !(rest.some((arg) => arg === "--server") && rest.some((arg) => arg === "--token-file"))) {
    throw new ProjectAuthUsageError(`${PROJECT_AUTH_FLAG} goes with --server and --token-file on the same command; with OMEGA_RUNS_SERVER, set ${PROJECT_AUTH_ENV} instead.`);
  }
  return { args: rest, file };
}

/** Runs `work` with the `--project-auth-file` path of this command; the credential is read when the connection is chosen. */
export function withProjectAuth<T>(flagFile: string | undefined, work: () => Promise<T>): Promise<T> {
  return storage.run({ flagFile, credential: undefined, spellings: [], from: undefined }, work);
}

/** A bounded read of the credential file: does not echo the path, an OS error or the contents. */
function readCredential(path: string, from: string): string {
  const refusal = () => new ProjectAuthUsageError(`Could not read ${from}: use a readable regular file holding one user credential on one line: ${MIN_LENGTH} to ${MAX_BYTES} visible ASCII characters or spaces.`);
  let source: string;
  try {
    const before = statSync(path);
    if (!before.isFile() || before.size > MAX_BYTES + 2) throw refusal();
    const handle = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const opened = fstatSync(handle);
      if (!opened.isFile() || opened.size > MAX_BYTES + 2) throw refusal();
      const buffer = Buffer.alloc(MAX_BYTES + 3);
      let length = 0;
      while (length < buffer.length) {
        const read = readSync(handle, buffer, length, buffer.length - length, null);
        if (read === 0) break;
        length += read;
      }
      if (length > MAX_BYTES + 2) throw refusal();
      source = buffer.toString("utf8", 0, length);
    } finally { closeSync(handle); }
  } catch { throw refusal(); }
  // One trailing line break is allowed, as an editor writes it; the agent server refuses control characters in the header.
  const credential = source.endsWith("\r\n") ? source.slice(0, -2) : source.endsWith("\n") ? source.slice(0, -1) : source;
  // An HTTP header value carries bytes: only visible ASCII and spaces pass through every client and proxy as sent.
  if (credential.trim() !== credential || credential.length < MIN_LENGTH || credential.length > MAX_BYTES
    || !regExpTest(/^[\x20-\x7e]+$/, credential)) throw refusal();
  return credential;
}

/**
 * Chooses the project credential for the connection `selectPair` picked: the option with the flag pair, the environment
 * variable with the environment pair, none with a profile (the variable does not follow a server from another source).
 * Called before any request, and only inside `withProjectAuth`: other commands that share `selectPair` send no credential.
 */
export function resolveProjectAuth(source: "flags" | "environment" | "profile"): void {
  const state = storage.getStore();
  if (state === undefined) return;
  state.credential = undefined; state.spellings = []; state.from = undefined;
  if (state.flagFile !== undefined && source !== "flags") {
    throw new ProjectAuthUsageError(`${PROJECT_AUTH_FLAG} goes with --server and --token-file on the same command; with OMEGA_RUNS_SERVER, set ${PROJECT_AUTH_ENV} instead.`);
  }
  const from = source === "flags" ? PROJECT_AUTH_FLAG : PROJECT_AUTH_ENV;
  const file = source === "flags" ? state.flagFile : source === "environment" ? env(PROJECT_AUTH_ENV) : undefined;
  if (file === undefined) return;
  if (file.length === 0) throw new ProjectAuthUsageError(`${from} is empty: name a file holding one user credential.`);
  const credential = readCredential(file, from);
  state.credential = credential; state.spellings = secretValueSpellings([credential]); state.from = from;
}

/** The header that carries the chosen credential, or none. */
export function projectAuthHeaders(): Record<string, string> {
  const credential = storage.getStore()?.credential;
  return credential === undefined ? {} : { [PROJECT_AUTH_HEADER]: credential };
}

/** Where the credential sent with this command came from (`--project-auth-file` or the environment variable), or undefined when none was sent. */
export function projectAuthSource(): string | undefined {
  const state = storage.getStore();
  return state?.credential === undefined ? undefined : state.from;
}

/** ` --project-auth-file <path>` for a next-step command when this command's credential came from that option, else "". */
export function projectAuthFlag(word: (value: string) => string): string {
  const state = storage.getStore();
  return state?.credential !== undefined && state.from === PROJECT_AUTH_FLAG && state.flagFile !== undefined ? ` ${PROJECT_AUTH_FLAG} ${word(state.flagFile)}` : "";
}

/**
 * A parsed server answer with every string leaf masked for the chosen credential, and a scalar leaf that spells it replaced
 * by the marker string, so JSON output stays valid and a later cut for display cannot leave part of the credential.
 */
export function maskProjectAuthJson(value: unknown): unknown {
  const state = storage.getStore();
  return state === undefined || state.spellings.length === 0 ? value : maskKnownSecretSpellingsInJson(value as JsonValue, state.spellings);
}

/** Runs `write` outside this command's credential scope, so a callback that starts another command does not inherit it. */
export function outsideProjectAuth(write: () => void): void { storage.exit(write); }

/** `text` with every spelling of the chosen credential replaced by `[redacted]`. */
export function maskProjectAuth(text: string): string {
  const state = storage.getStore();
  return state === undefined || state.spellings.length === 0 ? text : maskKnownSecretSpellings(text, state.spellings);
}

/**
 * What to send after an HTTP 401 from a server: with no credential sent, how to send one; with one sent, what to check.
 * `connection` says how the command was connected, so the option or the variable named matches it.
 */
export function projectAuthHint(connection: "flags" | "environment" | "profile", code?: string): string | undefined {
  // invalid_token names the bearer as the problem: the project credential was not what the server refused.
  if (code === "invalid_token") return undefined;
  const from = projectAuthSource();
  if (from !== undefined) return `A server with project authentication refused the user credential from ${from}: check that the project's authenticate hook accepts it, and that the bearer token file is this server's.`;
  const send = connection === "flags" ? `${PROJECT_AUTH_FLAG} <file>` : connection === "environment" ? `${PROJECT_AUTH_ENV}=<file>` : `--server, --token-file and ${PROJECT_AUTH_FLAG} <file>`;
  return `On a server with project authentication, keep the bearer and send a user credential for the project's authenticate hook with ${send}; the file holds the value the hook reads from ${PROJECT_AUTH_HEADER}.`;
}
