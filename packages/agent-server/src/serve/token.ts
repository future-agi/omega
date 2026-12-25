// The agent server's bearer token: one concern. `omega serve` never runs without one. It comes from a
// token file (`--token-file`) or the OMEGA_SERVE_TOKEN variable, never from argv (argv is visible to every
// process on the host). The token has the Studio token form (32 random bytes, base64url), so the Studio
// page served with `--studio` can read it from its `#t=` link. Either source may hold the token's SHA-256
// digest (`sha256:<64 hex digits>`) instead: the server only compares digests, so its resolved configuration need not include
// the token at all. Once read, the variable is removed from this process's environment, so the worker that
// runs the project's code does not inherit it. That worker runs as the same user as the server, though, and
// on Linux the server's starting environment stays readable in /proc/<pid>/environ, so only a digest keeps
// the token itself out of the project's reach; `omega deploy` gives its containers the digest.

import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, fsyncSync, lstatSync, openSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { isStudioToken } from "@omega/studio-protocol";

/** The variable `omega serve` reads its token from when no token file is named. */
export const SERVE_TOKEN_ENV = "OMEGA_SERVE_TOKEN";
/** Managed control authentication is separate from the public serve token. */
export const REVISION_CONTROL_DIGEST_ENV = "OMEGA_REVISION_CONTROL_DIGEST";

/** 32 random bytes, base64url, with a prefix that is not a serve-token format. */
export function mintRevisionControlCredential(): string {
  return `revision-control-${randomBytes(32).toString("base64url")}`;
}

export function revisionControlDigest(credential: string): string {
  return serveTokenDigest(credential);
}

export type ServeTokenSource = "file" | "env" | "created";

export interface ServeToken {
  /** The token's digest, `sha256:<64 hex digits>`: what the server checks a presented token against. */
  readonly digest: string;
  /** The token itself, when it was given rather than its digest. */
  readonly token?: string;
  readonly source: ServeTokenSource;
  /** The file it was read from or written to, when there is one. */
  readonly file?: string;
}

const DIGEST_PREFIX = "sha256:";
const DIGEST_PATTERN = /^sha256:[0-9a-fA-F]{64}$/;

/** The digest a server can be given instead of the token: `sha256:` and the SHA-256 of the token in hex. */
export function serveTokenDigest(token: string): string {
  return `${DIGEST_PREFIX}${createHash("sha256").update(token, "utf8").digest("hex")}`;
}

export function isServeTokenDigest(value: string): boolean {
  return DIGEST_PATTERN.test(value);
}

export class ServeTokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ServeTokenError";
  }
}

/** A new token: 32 random bytes, base64url (43 characters). */
export function mintServeToken(): string {
  return randomBytes(32).toString("base64url");
}

export interface ServeTokenOptions {
  /** `--token-file`: read the token from this file. */
  readonly tokenFile?: string;
  /** `--create-token-file`: when the token file does not exist, write a new token to it (0600) first. */
  readonly createTokenFile?: boolean;
  /** The environment to read OMEGA_SERVE_TOKEN from; it is deleted from it once read. */
  readonly env?: NodeJS.ProcessEnv;
}

const HOW = `Give it with --token-file <path> (or --token-file <path> --create-token-file to make one) or the ${SERVE_TOKEN_ENV} variable. ` +
  "A token is 32 random bytes in base64url, for example: node -e \"console.log(require('crypto').randomBytes(32).toString('base64url'))\"";

/** Reads the server token, or throws an actionable error: the server never starts without one. */
export function resolveServeToken(options: ServeTokenOptions = {}): ServeToken {
  const env = options.env ?? process.env;
  const fromEnv = env[SERVE_TOKEN_ENV];
  delete env[SERVE_TOKEN_ENV];
  if (options.tokenFile !== undefined) {
    const file = path.resolve(options.tokenFile);
    const kind = tokenPathKind(file);
    if (kind === "dangling-link") throw new ServeTokenError(`The token file ${file} is a symbolic link to nothing; give the file itself. ${HOW}`);
    if (kind === "missing") {
      if (options.createTokenFile !== true) throw new ServeTokenError(`The token file ${file} does not exist. ${HOW}`);
      // Created exclusively: never through a symlink and never into a file another user made meanwhile (then it is reused).
      if (createServeTokenFile(file, mintServeToken())) return { ...readTokenFile(file), source: "created", file };
      if (tokenPathKind(file) === "dangling-link") throw new ServeTokenError(`The token file ${file} is a symbolic link to nothing; give the file itself. ${HOW}`);
    }
    // An existing file, or a symlink to one (a Kubernetes secret mount is a symlink into ..data), is read as it is.
    return { ...readTokenFile(file), source: "file", file };
  }
  if (options.createTokenFile === true) throw new ServeTokenError("--create-token-file needs --token-file <path>.");
  if (fromEnv === undefined || fromEnv.trim() === "") throw new ServeTokenError(`omega serve needs a bearer token. ${HOW}`);
  const value = tokenOrDigest(fromEnv);
  if (value === undefined) throw new ServeTokenError(`${SERVE_TOKEN_ENV} is not a token. ${HOW}`);
  return { ...value, source: "env" };
}

/** A token (with its digest) or a digest alone, from text that holds either; undefined for anything else. */
function tokenOrDigest(text: string): Pick<ServeToken, "digest" | "token"> | undefined {
  const value = text.trim();
  if (isServeTokenDigest(value)) return { digest: value.toLowerCase() };
  return isStudioToken(value) ? { digest: serveTokenDigest(value), token: value } : undefined;
}

/** Whether a token path is absent, a symlink whose target is absent, or something to read. */
function tokenPathKind(file: string): "missing" | "dangling-link" | "present" {
  let link: boolean;
  try { link = lstatSync(file).isSymbolicLink(); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing"; throw error; }
  if (!link) return "present";
  try { statSync(file); return "present"; } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return "dangling-link"; throw error; }
}

/**
 * Creates a new token file readable by its owner only, exclusively and without following a symlink
 * (O_CREAT | O_EXCL | O_NOFOLLOW): false when something already exists at the path.
 */
function createServeTokenFile(file: string, token: string): boolean {
  if (!isStudioToken(token)) throw new ServeTokenError("A serve token is 32 random bytes in base64url (43 characters).");
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  let fd: number;
  try {
    fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
  try {
    writeFileSync(fd, `${token}\n`);
    fsyncSync(fd);
  } catch (error) {
    // A full disk, for example: an empty or cut file would be read, and refused, by every later start.
    closeSync(fd);
    rmSync(file, { force: true });
    throw error;
  }
  closeSync(fd);
  return true;
}

/** Writes a token file readable by its owner only (an existing file is narrowed to 0600 as well). */
export function writeServeTokenFile(file: string, token: string): void {
  if (!isStudioToken(token)) throw new ServeTokenError("A serve token is 32 random bytes in base64url (43 characters).");
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${token}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}

function readTokenFile(file: string): Pick<ServeToken, "digest" | "token"> {
  if (!statSync(file).isFile()) throw new ServeTokenError(`The token file ${file} is not a file.`);
  const bytes = readFileSync(file);
  const value = tokenOrDigest(bytes.toString("utf8"));
  // Windows PowerShell's `>` writes UTF-16. The other commands read this file as UTF-8, so it is not decoded here either.
  if (value === undefined && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff))) {
    throw new ServeTokenError(`The token file ${file} is saved as UTF-16, as > in Windows PowerShell writes it. Delete it and start omega serve with --token-file <path> --create-token-file: it then writes the file itself.`);
  }
  if (value === undefined) throw new ServeTokenError(`The token file ${file} does not hold a token. ${HOW}`);
  return value;
}

/** The variable that holds the platform credential's digest, `sha256:<64 hex digits>` (set by EE, or by a self-hosted operator). */
export const PLATFORM_CREDENTIAL_DIGEST_ENV = "OMEGA_PLATFORM_CREDENTIAL_DIGEST";

/**
 * Refuses a configured platform credential digest (already trimmed) that is not `sha256:<64 hex digits>`, or that equals
 * another credential digest this server holds (the serve token's, the revision control digest), so one credential cannot
 * pass for both. Both messages are fixed and name no value.
 */
export function checkPlatformCredentialDigest(digest: string, others: readonly string[]): void {
  if (!isServeTokenDigest(digest)) throw new Error(`${PLATFORM_CREDENTIAL_DIGEST_ENV} must be sha256:<64 hex digits>.`);
  if (others.some(other => other.trim().toLowerCase() === digest.toLowerCase())) {
    throw new Error(`${PLATFORM_CREDENTIAL_DIGEST_ENV} must differ from every other credential digest this server holds.`);
  }
}

/**
 * A copy of `env` without the server's own credentials: the serve token, the revision control digest, the platform
 * credential digest, the platform token digest, the dispatch verification keys and the run store mask key (OMEGA_RUN_STORE_MASK_KEY). The project's worker and a manifest Python policy's worker start
 * from this copy (a LangGraph `auth.path` worker drops every OMEGA_* variable instead, auth/langgraph-auth.ts).
 */
export function withoutServerCredentials(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy = { ...env };
  for (const name of Object.keys(copy)) if (name.toUpperCase() === "OMEGA_DISPATCH_PUBLIC_KEYS" || name.toUpperCase() === "OMEGA_RUN_STORE_MASK_KEY" || name.toUpperCase() === SERVE_PLATFORM_TOKEN_DIGEST_ENV) delete copy[name];
  delete copy[SERVE_TOKEN_ENV];
  delete copy[REVISION_CONTROL_DIGEST_ENV];
  delete copy[PLATFORM_CREDENTIAL_DIGEST_ENV];
  return copy;
}

/**
 * Refuses a revision control digest equal to the serve token's digest, so the public bearer cannot pass for the control
 * credential. `serveToken` is what `omega serve` takes: the token (hashed here) or its digest (read in any hex case), as
 * agent-server.ts reads it. The message is fixed and names no value.
 */
export function checkRevisionControlDigest(controlDigest: string, serveToken: string): void {
  const serve = isServeTokenDigest(serveToken) ? serveToken.toLowerCase() : serveTokenDigest(serveToken);
  if (controlDigest.trim().toLowerCase() === serve) throw new Error(`${REVISION_CONTROL_DIGEST_ENV} must differ from the serve token's digest.`);
}

/** The variable that holds the digest of the platform's own token, `sha256:<64 hex digits>`: a second bearer beside the serve token. */
export const SERVE_PLATFORM_TOKEN_DIGEST_ENV = "OMEGA_SERVE_PLATFORM_TOKEN_DIGEST";

/**
 * The digest of the platform's own token from `env`, or undefined when the variable is not set. A value that is empty or
 * not `sha256:<64 hex digits>` is refused, and so is one equal to `others`, the other credential digests this server
 * holds, so one token cannot pass for two callers. Both messages are fixed and name no value.
 */
export function servePlatformTokenDigest(env: Readonly<NodeJS.ProcessEnv>, others: readonly (string | undefined)[]): string | undefined {
  const given = Object.hasOwn(env, SERVE_PLATFORM_TOKEN_DIGEST_ENV) ? env[SERVE_PLATFORM_TOKEN_DIGEST_ENV] : undefined;
  if (given === undefined) return undefined;
  const digest = given.trim().toLowerCase();
  if (!isServeTokenDigest(digest)) {
    throw new ServeTokenError(`${SERVE_PLATFORM_TOKEN_DIGEST_ENV} must be sha256:<64 hex digits>, the digest of the platform's own token. ` +
      "Make one with omega serve token --file <path>, or remove the variable.");
  }
  if (others.some((other) => other?.trim().toLowerCase() === digest)) {
    throw new ServeTokenError(`${SERVE_PLATFORM_TOKEN_DIGEST_ENV} must differ from every other credential digest this server holds. ` +
      "Give the platform a token of its own, or remove the variable.");
  }
  return digest;
}
