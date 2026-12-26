// Whether this machine wrote a local deployment revision's recorded secret NAMES. The record lives in the project
// (`.omega/deploy/local/<name>/deployment.json`), so a cloned repository can carry revisions this machine never wrote, naming a
// secret of the user's shell (AWS_SECRET_ACCESS_KEY). The Docker ownership proof (local-docker-proof.ts) covers only the LIVE revision,
// and its inputs (the project's real path, the deployment's labels) are predictable from the repository. So every revision entry a
// deploy, env change, scale or rollback writes carries `secretsMac`: an HMAC-SHA256, keyed by a per-user key kept outside every
// project, over a length-prefixed encoding of (the project's real path, the deployment's name, the revision number, its image
// reference, its bundle digest, its sorted recorded secret names, its recorded settings: each NAME and value, sorted by name, and the
// sha-256 of the release command the record held when the entry was written, or none). The
// settings are bound because a rollback, scale or env change runs the revision's proven secrets beside them: an edited record that pointed
// DATABASE_URL elsewhere, or added NODE_OPTIONS, would otherwise hand the user's real secrets to a container the clone configured. A
// revision whose MAC is missing or does not verify is UNPROVEN: its names are never read from the environment and never printed.
// Records written before this field, or under the old input (domain /1, no settings), do not verify: unproven until the deployment is
// deployed again (fail closed).
//
// The key: `local-deploy.key` in the Omega home (`$OMEGA_HOME`, else `~/.omega`, the home store.key uses), 32 random bytes as base64,
// made on first use with O_EXCL at mode 0600 inside a 0700 directory: an existing home directory this user owns that group or others
// can read or enter is made 0700 when the key is made or read (refused when that fails). A key file that is a symlink, not a regular
// file, not owned by this user, or readable or writable by group or others is refused, and so is a home directory that is not this
// user's or that group or others can write: every revision is then unproven, and new revisions are written without a MAC. So is a key
// file inside the project directory, compared by real path (case-insensitively on macOS and Windows, whose filesystems are by default).
// On Windows no file or directory permission (ACL) check is done. OMEGA_LOCAL_DEPLOY_KEY replaces the file, as OMEGA_STORE_KEY does for
// store.key (the test setup uses it so no test writes the user's home). Both take base64 (or base64url) of at least 32 bytes, the whole
// decoded value being the key, or exactly 64 hex characters as 32 bytes; anything else is refused by name.
//
// The ledger: a MAC vouches only that this machine signed an entry ONCE, so an older signed entry for a REUSED revision number (a rollback
// re-signs revision n; a redeploy after teardown restarts the numbering) put back into the project's record would still verify. So each
// signing also records, in `local-deploy-ledger.json` beside the key file (same home, same checks: no symlink, this user's, 0600, a
// private directory, never inside the project), the MAC it made under an HMAC of (project real path, deployment name, revision number):
// the LATEST MAC signed for that revision. A MAC that verifies but differs from the one the ledger names for its revision is unproven; a
// revision the ledger has no entry for is proven by its MAC alone (records signed before the ledger existed, or by another home's
// process). A ledger that is refused or malformed makes every revision unproven, and a signing that cannot record writes no MAC. The
// ledger is kept only when the key comes from the key file or OMEGA_HOME is set: with OMEGA_LOCAL_DEPLOY_KEY and no OMEGA_HOME (the test
// setup) there is no machine-side home to keep it in and the MAC alone decides.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, closeSync, constants as fsConstants, fchmodSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { releaseCommandSha256 } from "./local-docker-buildlog.js";
import { revisionEnvironment, type LocalRevision } from "./local-record.js";

const KEY_BYTES = 32;
const KEY_FILE_NAME = "local-deploy.key";
const LEDGER_FILE_NAME = "local-deploy-ledger.json";
const LEDGER_DOMAIN = "omega-local-revision-ledger/1";
// /2 added the recorded settings to the input: a MAC made over the /1 input (names only) never verifies, so no old MAC vouches for settings.
// /3 added the release command the record held when the entry was written: no /2 MAC vouches for a recorded command.
const DOMAIN = "omega-local-revision-secrets/3";
// O_NOFOLLOW refuses a symlink at the open; O_NONBLOCK keeps a FIFO from blocking it (fstat then refuses it).
const KEY_OPEN_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);

type Env = Readonly<Record<string, string | undefined>>;

/** Why the per-user key cannot be used; the message names the file, never a key. */
export class LocalDeployKeyRefused extends Error {
  constructor(readonly file: string, readonly reason: string) {
    super(`The local deploy key ${file} is refused (${reason}); recorded secret names cannot be verified as written on this machine.`);
    this.name = "LocalDeployKeyRefused";
  }
}

/** `local-deploy.key` in the Omega home: `$OMEGA_HOME`, else `~/.omega` (the home `store.key` uses). */
export function localDeployKeyFile(env: Env = process.env): string {
  const override = env.OMEGA_HOME?.trim();
  return path.join(override ? path.resolve(override) : path.join(homedir(), ".omega"), KEY_FILE_NAME);
}

/**
 * A key as OMEGA_LOCAL_DEPLOY_KEY and the key file take it: exactly 64 hex characters (read first: they are also valid base64) as 32 bytes,
 * else strict base64 or base64url of at least 32 bytes, the whole decoded value being the HMAC key. Strict: one alphabet, no whitespace
 * inside, padding optional but correct when present, and the value must re-encode to itself (Buffer.from alone skips stray characters and
 * ignores a last character's unused bits, so a garbled value would silently become a different, shorter key).
 */
function parseKey(text: string): Buffer | undefined {
  if (/^[0-9a-fA-F]{64}$/.test(text)) return Buffer.from(text, "hex");
  const unpadded = text.replace(/={1,2}$/, ""), alphabet = /^[A-Za-z0-9+/]+$/.test(unpadded) ? "base64" : /^[A-Za-z0-9_-]+$/.test(unpadded) ? "base64url" : undefined;
  if (alphabet === undefined || (text !== unpadded && text !== `${unpadded}${"=".repeat((4 - (unpadded.length % 4)) % 4)}`)) return undefined;
  const key = Buffer.from(unpadded, alphabet);
  return key.length >= KEY_BYTES && key.toString(alphabet).replace(/=+$/, "") === unpadded ? key : undefined;
}

/** Why a key text was refused; never the text itself. */
const KEY_FORMAT = "it must be base64 of at least 32 bytes (standard or URL-safe alphabet), or 64 hex characters";

export const ownedByMe = (uid: number): boolean => typeof process.getuid !== "function" || uid === process.getuid();

/**
 * The key file's directory: refused when it is a symlink, not this user's, or writable by group or others (they could swap the key, or
 * plant one before it is made, so it is never quietly made private). Otherwise it is made 0700 when group or others can read or enter
 * it, as the key's own words promise ("0600 inside a 0700 directory"): mkdirSync's mode applies only to a directory it makes, so an
 * existing Omega home can be 0755. The chmod goes through a descriptor opened without following a link and checked to be the directory
 * lstat saw; when it cannot be done the key is refused. On Windows nothing here is checked: no file or directory permission (ACL) check
 * is done there at all.
 */
export function checkDirectory(directory: string, file: string, refused = (reason: string): Error => new LocalDeployKeyRefused(file, reason),
  privateMode: "tighten" | "require" | "allow-readable" = "tighten"): void {
  if (process.platform === "win32") return;
  let stat;
  try { stat = lstatSync(directory); } catch { throw refused("its directory cannot be read"); }
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw refused("its directory is not a directory");
  if (!ownedByMe(stat.uid)) throw refused("its directory is not owned by this user");
  if ((stat.mode & 0o002) !== 0) throw refused(`its directory is writable by other users; run chmod 700 ${quoted(directory)}`);
  const groupWritable = (stat.mode & 0o020) !== 0;
  if (groupWritable && privateMode === "require") {
    throw refused(`its directory is writable by other users; run chmod 700 ${quoted(directory)}`);
  }
  if (!groupWritable && ((stat.mode & 0o077) === 0 || privateMode === "allow-readable")) return;
  if (privateMode === "require") throw refused(`other users can access its directory; run chmod 700 ${quoted(directory)}`);
  let fd: number | undefined;
  try {
    fd = openSync(directory, fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0) | (fsConstants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(fd);
    if (!opened.isDirectory() || opened.dev !== stat.dev || opened.ino !== stat.ino) throw new Error("the directory changed");
    fchmodSync(fd, 0o700);
  } catch {
    throw refused(
      groupWritable
        ? `its directory is writable by other users and could not be made private; run chmod 700 ${quoted(directory)}`
        : `other users can read its directory and it could not be made private; run chmod 700 ${quoted(directory)}`
    );
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* already closed */ }
  }
}

/** Open the key file once (no symlink followed), check that descriptor, and read the key; undefined when there is none. */
function readKeyFile(file: string): Buffer | undefined {
  if (process.platform !== "win32") {
    // Refuse a symlink by name too (O_NOFOLLOW is missing on some platforms): the key is never read through a link.
    try { if (lstatSync(file).isSymbolicLink()) throw new LocalDeployKeyRefused(file, "it is a symbolic link"); } catch (error) {
      if (error instanceof LocalDeployKeyRefused) throw error;
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw new LocalDeployKeyRefused(file, "it cannot be read");
    }
  }
  let fd: number;
  try { fd = openSync(file, KEY_OPEN_FLAGS); } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    throw new LocalDeployKeyRefused(file, code === "ELOOP" || code === "EMLINK" ? "it is a symbolic link" : "it cannot be read");
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new LocalDeployKeyRefused(file, "it is not a regular file");
    if (process.platform !== "win32") {
      if (!ownedByMe(stat.uid)) throw new LocalDeployKeyRefused(file, "it is not owned by this user");
      if ((stat.mode & 0o077) !== 0) throw new LocalDeployKeyRefused(file, `other users can read or write it; run chmod 600 ${quoted(file)}`);
    }
    checkDirectory(path.dirname(file), file);
    const key = parseKey(readFileSync(fd, "utf8").trim());
    if (key === undefined) throw new LocalDeployKeyRefused(file, KEY_FORMAT);
    return key;
  } catch (error) {
    if (error instanceof LocalDeployKeyRefused) throw error;
    throw new LocalDeployKeyRefused(file, "it cannot be read");
  } finally {
    try { closeSync(fd); } catch { /* already closed */ }
  }
}

/** Write a new key to a private temporary file (O_EXCL, 0600), then link it into place: a concurrent creator's key is never replaced. */
function createKeyFile(file: string): void {
  const directory = path.dirname(file), temporary = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    checkDirectory(directory, file);
    const fd = openSync(temporary, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
    try { writeSync(fd, `${randomBytes(KEY_BYTES).toString("base64")}\n`); } finally { closeSync(fd); }
    if (process.platform !== "win32") chmodSync(temporary, 0o600);
    try { linkSync(temporary, file); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  } catch (error) {
    if (error instanceof LocalDeployKeyRefused) throw error;
    throw new LocalDeployKeyRefused(file, "it could not be created");
  } finally {
    try { unlinkSync(temporary); } catch { /* not created, or already gone */ }
  }
}

/**
 * The per-user key: OMEGA_LOCAL_DEPLOY_KEY, else the key file (made when `create` and it is missing). Throws LocalDeployKeyRefused when
 * the configured key or the file cannot be trusted; undefined only when there is no key file and `create` is false. `platform` picks the
 * case rule of the inside-the-project check (process.platform except in tests).
 */
export function localDeployKey(options: { readonly create: boolean; readonly env?: Env; readonly projectRoot?: string; readonly platform?: NodeJS.Platform }): Buffer | undefined {
  const env = options.env ?? process.env, configured = env.OMEGA_LOCAL_DEPLOY_KEY?.trim();
  if (configured) {
    const key = parseKey(configured);
    if (key === undefined) throw new LocalDeployKeyRefused("OMEGA_LOCAL_DEPLOY_KEY", KEY_FORMAT);
    return key;
  }
  const file = localDeployKeyFile(env);
  // The key is kept outside every project: one inside this project (a relative or project-local OMEGA_HOME) could be a file the clone carries.
  if (options.projectRoot !== undefined && insideProject(file, options.projectRoot, options.platform)) throw new LocalDeployKeyRefused(file, "it is inside the project directory");
  const existing = readKeyFile(file);
  if (existing !== undefined || !options.create) return existing;
  createKeyFile(file);
  return readKeyFile(file);
}

/**
 * A path's real path: realpathSync.native of its nearest existing ancestor with the missing rest joined on, so an Omega home not yet made
 * under a link into the project is still seen there; path.resolve when no ancestor's real path can be taken.
 */
function realPath(target: string): string {
  const resolved = path.resolve(target);
  for (let existing = resolved, rest: string[] = []; ; rest.unshift(path.basename(existing)), existing = path.dirname(existing)) {
    try { return path.join(realpathSync.native(existing), ...rest); } catch { if (path.dirname(existing) === existing) return resolved; }
  }
}

/**
 * Whether `file` lies in `projectRoot`, both by real path. On darwin and win32 the filesystem is (by default) case-insensitive, so the paths
 * are compared lowercased there: OMEGA_HOME=/Work/Proj/.omega is inside a project named /work/proj. On linux the comparison stays
 * case-sensitive. `platform` is process.platform except in tests.
 */
export function insideProject(file: string, projectRoot: string, platform: NodeJS.Platform = process.platform): boolean {
  const fold = platform === "darwin" || platform === "win32" ? (value: string): string => value.toLowerCase() : (value: string): string => value;
  const root = fold(realPath(projectRoot));
  const within = (candidate: string): boolean => { const relative = path.relative(root, fold(candidate)); return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)); };
  return within(path.resolve(file)) || within(realPath(file));
}

/** Why the ledger cannot be used; the message names the file, never a MAC. */
class LedgerRefused extends Error {
  constructor(readonly file: string, readonly reason: string) {
    super(`The local deploy ledger ${file} is refused (${reason}); which signed entry is the latest for a revision cannot be told.`);
    this.name = "LedgerRefused";
  }
}

/** The ledger file, or undefined when there is no machine-side home to keep it in (OMEGA_LOCAL_DEPLOY_KEY without OMEGA_HOME). */
function ledgerFile(env: Env, projectRoot: string): string | undefined {
  if (env.OMEGA_LOCAL_DEPLOY_KEY?.trim() && !env.OMEGA_HOME?.trim()) return undefined;
  const file = path.join(path.dirname(localDeployKeyFile(env)), LEDGER_FILE_NAME);
  if (insideProject(file, projectRoot)) throw new LedgerRefused(file, "it is inside the project directory");
  return file;
}

/** The ledger's entries (slot -> latest MAC); {} when there is no file. Refused like the key file: a symlink, not a regular file, not this user's, readable by others. */
function readLedger(file: string): Record<string, string> {
  if (process.platform !== "win32") {
    try { if (lstatSync(file).isSymbolicLink()) throw new LedgerRefused(file, "it is a symbolic link"); } catch (error) {
      if (error instanceof LedgerRefused) throw error;
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw new LedgerRefused(file, "it cannot be read");
    }
  }
  let fd: number;
  try { fd = openSync(file, KEY_OPEN_FLAGS); } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return {};
    throw new LedgerRefused(file, code === "ELOOP" || code === "EMLINK" ? "it is a symbolic link" : "it cannot be read");
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new LedgerRefused(file, "it is not a regular file");
    if (process.platform !== "win32") {
      if (!ownedByMe(stat.uid)) throw new LedgerRefused(file, "it is not owned by this user");
      if ((stat.mode & 0o077) !== 0) throw new LedgerRefused(file, `other users can read or write it; run chmod 600 ${quoted(file)}`);
    }
    checkDirectory(path.dirname(file), file);
    const parsed: unknown = JSON.parse(readFileSync(fd, "utf8"));
    const entries = own(parsed, "entries");
    if (own(parsed, "version") !== 1 || entries === null || typeof entries !== "object" || Array.isArray(entries)) throw new LedgerRefused(file, "it is malformed");
    const result: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const [slot, value] of Object.entries(entries)) {
      if (!/^[0-9a-f]{64}$/.test(slot) || typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) throw new LedgerRefused(file, "it is malformed");
      result[slot] = value;
    }
    return result;
  } catch (error) {
    if (error instanceof LedgerRefused || error instanceof LocalDeployKeyRefused) throw error;
    throw new LedgerRefused(file, "it cannot be read");
  } finally {
    try { closeSync(fd); } catch { /* already closed */ }
  }
}

/** The ledger slot of one revision of one deployment of one project: an HMAC under the key, so the file names no project or deployment. */
function ledgerSlot(key: Buffer, projectRoot: string, name: string, revision: number): string {
  const parts: Buffer[] = [];
  for (const value of [LEDGER_DOMAIN, realpathSync(projectRoot), name, String(revision)]) { const bytes = Buffer.from(value, "utf8"); parts.push(Buffer.from(`${bytes.length}:`, "ascii"), bytes); }
  return createHmac("sha256", key).update(Buffer.concat(parts)).digest("hex");
}

/** Record `signed` as the latest MAC of its slot: a private temporary file (O_EXCL, 0600) renamed over the ledger. */
function recordInLedger(file: string, slot: string, signed: string): void {
  const directory = path.dirname(file), temporary = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    checkDirectory(directory, file);
    const entries = readLedger(file);
    entries[slot] = signed;
    const fd = openSync(temporary, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
    try { writeSync(fd, `${JSON.stringify({ version: 1, entries: { ...entries } })}\n`); } finally { closeSync(fd); }
    if (process.platform !== "win32") chmodSync(temporary, 0o600);
    renameSync(temporary, file);
  } catch (error) {
    if (error instanceof LedgerRefused || error instanceof LocalDeployKeyRefused) throw error;
    throw new LedgerRefused(file, "it could not be written");
  } finally {
    try { unlinkSync(temporary); } catch { /* renamed, or not created */ }
  }
}

/** What the MAC binds: the revision's identity, its recorded secret names (sorted, as recordedEnvironment keeps them) and its recorded settings. */
export interface RevisionSecretsBinding {
  readonly projectRoot: string;
  readonly name: string;
  readonly revision: number;
  readonly image: string;
  /** Absent on a revision deployed from a caller's image (no bundle): encoded as absent, never as "". */
  readonly bundleSha256: string | undefined;
  readonly secrets: readonly string[];
  /** The recorded settings (environment.env, NAME -> value), bound sorted by name; undefined when the revision records no environment (encoded apart from {}). */
  readonly settings: Readonly<Record<string, string>> | undefined;
  /** The sha-256 (hex) of the release command the record held when the entry was written (entry.releaseCommandSha256); undefined when none (encoded apart from any digest). */
  readonly releaseCommandSha256: string | undefined;
}

/** Each field as `<byte length>:<bytes>`, a list as its count then its items: no two different bindings encode the same. */
function canonical(binding: RevisionSecretsBinding): Buffer {
  const parts: Buffer[] = [];
  const field = (value: string): void => { const bytes = Buffer.from(value, "utf8"); parts.push(Buffer.from(`${bytes.length}:`, "ascii"), bytes); };
  field(DOMAIN);
  field(realpathSync(binding.projectRoot));
  field(binding.name);
  field(String(binding.revision));
  field(binding.image);
  if (binding.bundleSha256 === undefined) field("-"); else { field("+"); field(binding.bundleSha256); }
  const names = [...binding.secrets].sort();
  field(String(names.length));
  for (const key of names) field(key);
  // No recorded environment is "-", a recorded one "+" then its count and each name, value: {} and absent never encode the same.
  if (binding.settings === undefined) field("-"); else {
    const pairs = Object.entries(binding.settings).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    field("+"); field(String(pairs.length));
    for (const [key, value] of pairs) { field(key); field(value); }
  }
  // No recorded release command is "-", one "+" then its sha-256: the record's command (not only its timeout) is what a later deploy re-runs.
  if (binding.releaseCommandSha256 === undefined) field("-"); else { field("+"); field(binding.releaseCommandSha256); }
  return Buffer.concat(parts);
}

function mac(key: Buffer, binding: RevisionSecretsBinding): string {
  return createHmac("sha256", key).update(canonical(binding)).digest("hex");
}

/**
 * The `secretsMac` field for a revision entry this machine is writing, made with the per-user key (created on first use). When the key
 * is refused, nothing: the entry is written without a MAC, so its names stay unproven, and `warn` is told why (once per call).
 */
export function revisionSecretsMacField(binding: RevisionSecretsBinding, warn?: (line: string) => void, env?: Env): { readonly secretsMac?: string } {
  let key: Buffer | undefined;
  try { key = localDeployKey({ create: true, projectRoot: binding.projectRoot, ...(env === undefined ? {} : { env }) }); } catch (error) {
    warn?.(`Warning: ${error instanceof Error ? error.message : String(error)} Revision ${binding.revision} is recorded without a secrets MAC, so its secret names will not be read from the environment or printed later.`);
    return {};
  }
  if (key === undefined) return {};
  const signed = mac(key, binding);
  try {
    const file = ledgerFile(env ?? process.env, binding.projectRoot);
    if (file !== undefined) recordInLedger(file, ledgerSlot(key, binding.projectRoot, binding.name, binding.revision), signed);
  } catch (error) {
    warn?.(`Warning: ${error instanceof Error ? error.message : String(error)} Revision ${binding.revision} is recorded without a secrets MAC, so its secret names will not be read from the environment or printed later.`);
    return {};
  }
  return { secretsMac: signed };
}

/** A revision entry with its `secretsMac` replaced by one for this entry (or removed when the key is refused). */
export function withSecretsMac<T extends LocalRevision>(entry: T, projectRoot: string, name: string, warn?: (line: string) => void, env?: Env): T {
  const { secretsMac: _old, ...rest } = entry as T & { readonly secretsMac?: unknown };
  // The names and settings of the entry as it is written: a rollback's or env change's entry is signed for the environment it records now.
  const secrets = entry.environment?.secrets ?? [], settings = entry.environment === undefined ? undefined : entry.environment.env;
  const bound = (entry as { readonly releaseCommandSha256?: unknown }).releaseCommandSha256;
  return { ...rest, ...revisionSecretsMacField({ projectRoot, name, revision: entry.revision, image: entry.image,
    bundleSha256: typeof entry.bundleSha256 === "string" ? entry.bundleSha256 : undefined, secrets, settings,
    releaseCommandSha256: typeof bound === "string" ? bound : undefined }, warn, env) } as T;
}

/**
 * A revision entry naming the release command the record will hold once this entry is written (`command`; undefined for none) as its
 * `releaseCommandSha256`, which withSecretsMac then binds. Every writer of a signed entry passes it, so a copied entry (a rollback's
 * `{ ...back }`) never keeps a digest of a command the record no longer holds.
 */
export function withReleaseBinding<T extends LocalRevision>(entry: T, command: string | undefined): T {
  const { releaseCommandSha256: _old, ...rest } = entry as T & { readonly releaseCommandSha256?: unknown };
  return (command === undefined ? rest : { ...rest, releaseCommandSha256: releaseCommandSha256(command) }) as T;
}

/** An own data property of a parsed record value, or undefined (never a getter, never inherited). */
function own(value: unknown, key: string): unknown {
  if (value === null || typeof value !== "object") return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor !== undefined && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
}

/**
 * The recorded settings exactly as the record holds them, read as own data only: undefined when the revision records no environment,
 * "malformed" when the environment, its `env` or a value is a getter, inherited, hidden (non-enumerable) or not a string, or `env` is not a
 * plain object. A value a getter would return could differ from the one the MAC was checked over, so none is ever read.
 */
function recordedSettings(entry: unknown): Readonly<Record<string, string>> | undefined | "malformed" {
  if (entry === null || typeof entry !== "object") return "malformed";
  const environmentDescriptor = Object.getOwnPropertyDescriptor(entry, "environment");
  if (environmentDescriptor === undefined) return undefined;
  if (!Object.hasOwn(environmentDescriptor, "value")) return "malformed";
  const environment: unknown = environmentDescriptor.value;
  if (environment === undefined) return undefined;
  if (environment === null || typeof environment !== "object" || Array.isArray(environment)) return "malformed";
  const envDescriptor = Object.getOwnPropertyDescriptor(environment, "env");
  if (envDescriptor === undefined || !Object.hasOwn(envDescriptor, "value")) return "malformed";
  const env: unknown = envDescriptor.value;
  if (env === null || typeof env !== "object" || Array.isArray(env)) return "malformed";
  const prototype: unknown = Object.getPrototypeOf(env);
  if (prototype !== Object.prototype && prototype !== null) return "malformed";
  const pairs: [string, string][] = [];
  for (const key of Reflect.ownKeys(env)) {
    const descriptor = typeof key === "string" ? Object.getOwnPropertyDescriptor(env, key) : undefined;
    if (descriptor === undefined || !Object.hasOwn(descriptor, "value") || descriptor.enumerable !== true || typeof descriptor.value !== "string") return "malformed";
    pairs.push([key as string, descriptor.value]);
  }
  // fromEntries defines each pair as own data (a "__proto__" name stays a name, never a prototype).
  return Object.fromEntries(pairs);
}

/**
 * True only when `revision` carries a `secretsMac` (own data) that verifies, under this user's key, over this project's real path,
 * the deployment's name and the revision's own number, image, bundle digest, recorded secret names and recorded settings. Missing,
 * malformed or mismatched MAC, a malformed recorded environment (a setting that is not an own string data property included), no key, a refused key: false. Never creates the key. Compared in constant time.
 */
export function revisionSecretsProven(options: { readonly projectRoot: string; readonly name: string; readonly revision: LocalRevision; readonly env?: Env }): boolean {
  try {
    const entry = options.revision, stored = own(entry, "secretsMac"), number = own(entry, "revision"), image = own(entry, "image"), bundle = own(entry, "bundleSha256");
    if (typeof stored !== "string" || !/^[0-9a-f]{64}$/.test(stored)) return false;
    if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1 || typeof image !== "string" || image === "") return false;
    if (bundle !== undefined && typeof bundle !== "string") return false;
    const releaseBound = own(entry, "releaseCommandSha256");
    if (Object.hasOwn(entry, "releaseCommandSha256") && (typeof releaseBound !== "string" || !/^[0-9a-f]{64}$/.test(releaseBound))) return false;
    const secrets = revisionEnvironment(entry)?.secrets ?? [], settings = recordedSettings(entry);
    if (settings === "malformed") return false;
    const key = localDeployKey({ create: false, projectRoot: options.projectRoot, ...(options.env === undefined ? {} : { env: options.env }) });
    if (key === undefined) return false;
    const expected = Buffer.from(mac(key, { projectRoot: options.projectRoot, name: options.name, revision: number, image, bundleSha256: bundle, secrets, settings, releaseCommandSha256: releaseBound as string | undefined }), "hex");
    const given = Buffer.from(stored, "hex");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return false;
    // A verified MAC that is not the latest this machine signed for its revision number is a replayed older entry.
    const ledger = ledgerFile(options.env ?? process.env, options.projectRoot);
    if (ledger === undefined) return true;
    const latest = readLedger(ledger)[ledgerSlot(key, options.projectRoot, options.name, number)];
    return latest === undefined || (latest.length === stored.length && timingSafeEqual(Buffer.from(latest, "hex"), given));
  } catch { return false; }
}

/** A folder or file in a command to copy, for sh: as it is when it is plain, else whole in quotes. Nothing here is said on Windows. */
export function quoted(name: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(name) ? name : `'${name.replaceAll("'", "'\\''")}'`;
}
