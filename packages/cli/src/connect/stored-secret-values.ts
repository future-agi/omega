/**
 * The keys and OAuth tokens saved on this machine (the connect store, provider accounts, sign-ins and key files), read
 * when text is masked, so a key that was saved there and never exported to the environment is masked too.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, statSync, type Stats } from "node:fs";
import path from "node:path";
import { ownField } from "../own-fields.js";
import { connectStorePath, savedProfileHomeDir } from "./store.js";

/** A stored value under 16 characters is not hidden in an answer or by the output boundary; errors and saved text hide one of 8 or more. */
export const STORED_VALUE_FLOOR = 16;
export const SAVED_VALUE_FLOOR = 8;
/** A connect store larger than this is not read for masking: a real one holds a few short records. */
const STORE_MAX_BYTES = 1024 * 1024;
/**
 * At most this many values are taken from one store (more fails closed). A value of any length (the store is at most
 * 1 MiB) is taken: the output masker protects one longer than 8192 bytes as segments, and fails closed past its total
 * admission bound (fw107b r23; fi-security (a), review R21-OPS-SAVED-OVERLENGTH-DROPPED).
 */
const STORED_VALUES_MAX = 512;

/** The last read of each file: its identity (path, inode, size, times) and what was taken from it. */
const lastReads = new Map<string, { readonly identity: string; readonly result: StoredSecretValuesRead }>();
const LAST_READS_MAX = 512;

/**
 * Every key, OAuth access token and refresh token of 16 characters or more saved in the stores `env` points at
 * ({@link readStoredSecretValues}), read now. Only the
 * maskers in environment-variable-name.ts and cli-main.ts's output boundary call it, as a typed value is echoed, an
 * error is printed or output shows a run a key could be; nothing reads the store at start. It only masks, so unlike
 * OmegaConnectStore.load it takes a group-readable file as it is. {@link readStoredSecretValues} also says whether the
 * store could be read.
 */
export function storedSecretValuesNow(env: NodeJS.ProcessEnv = process.env): string[] {
  return [...readStoredSecretValues(env).values];
}

/** What a read of the stores found: their keys, and whether a store is there that could not be read. */
export interface StoredSecretValuesRead {
  readonly values: readonly string[];
  /**
   * True when a store is there but its keys could not all be taken (fail closed): it is not
   * a regular file (a directory, a FIFO), it is over 1 MiB, it cannot be read (permissions), it is not JSON, its
   * `credentials` is not an object, or it holds more than 512 values. False when there is no store (no home, or no
   * file), or the store holds no keys: nothing to mask.
   */
  readonly unreadable: boolean;
  /** Why it could not be read, in fixed words (no path, no error text): for the one-line notice. */
  readonly reason?: StoredSecretValuesUnreadableReason;
  /** Which store `reason` is about, when it is not the connect store. */
  readonly store?: SecretStoreName;
}

/** Why a store that is there could not be read for masking. */
export type StoredSecretValuesUnreadableReason = "not a regular file" | "larger than 1 MiB" | "not readable" | "not JSON" | "unexpected contents" | "too many or too long saved values";

/** The files a provider key or sign-in is read from. The first is the connect store; {@link StoredSecretValuesRead.store}. */
export type SecretStoreName = "connect.json" | "providers.json" | "auth.json" | "a saved key file";

/**
 * Reads every store a provider key can come from, for masking: `connect.json`, `providers.json` (`omega providers add`,
 * or the file `OMEGA_PROVIDERS_FILE` names), `auth.json` and the `<provider>.key` files beside them. Local and
 * non-interactive: a few `stat`s and, for a regular file of at most 1 MiB, one `readFile`; no keychain, no prompt, no
 * network, no child process. Bounded: a FIFO, device or directory is never opened, so nothing blocks; at most 512
 * values are taken; a file whose path, inode, size and times are unchanged since the last read is not read
 * again, so a store written since (by this process or another) is read afresh. With `OMEGA_HOME` and
 * the home variable (`HOME`, or `USERPROFILE` on Windows) both unset or blank there is no store. Never throws.
 *
 * A connect store that cannot be read fails closed. Any other file that is not readable or not what Omega writes is one
 * Omega takes no key from either, so it adds nothing; one it could still use but this reader cannot take whole (over
 * 1 MiB, more than 512 values) fails closed too.
 */
export function readStoredSecretValues(env: NodeJS.ProcessEnv = process.env): StoredSecretValuesRead {
  const found = readStores(env);
  if (lastOutputRead?.from !== found) {
    const values = found.values.filter((value) => value.length >= STORED_VALUE_FLOOR);
    lastOutputRead = { from: found, result: values.length === found.values.length ? found : { ...found, values } };
  }
  return lastOutputRead.result;
}

/** {@link readStoredSecretValues} with the values of 8 to 15 characters too, for text that is saved (saved-text-masking.ts). */
export function savedSecretValues(env: NodeJS.ProcessEnv = process.env): string[] {
  return [...readStores(env).values];
}

/** The last results, given again while no file changed, so a caller can keep what it derived from one. */
let lastOutputRead: { readonly from: StoredSecretValuesRead; readonly result: StoredSecretValuesRead } | undefined;
let lastRead: { readonly parts: readonly StoredSecretValuesRead[]; readonly result: StoredSecretValuesRead } | undefined;

function readStores(env: NodeJS.ProcessEnv): StoredSecretValuesRead {
  const files = [...secretStoreFiles(env)];
  const parts = files.map(readStoreFile);
  const named = readCredentialVariables(env);
  if (named.values.length > 0) { files.push({ store: "connect.json", file: "" }); parts.push(named); } // never unreadable, so its name is not shown
  if (files.length === 0) return NO_STORE;
  if (lastRead === undefined || lastRead.parts.length !== parts.length || parts.some((part, index) => part !== lastRead!.parts[index])) {
    lastRead = { parts, result: joined(files, parts) };
  }
  return lastRead.result;
}

/** What the files hold together. The first that could not be taken whole is the one named. */
function joined(files: readonly SecretStoreFile[], parts: readonly StoredSecretValuesRead[]): StoredSecretValuesRead {
  const values = [...new Set(parts.flatMap((part) => part.values))];
  const at = parts.findIndex((part) => part.unreadable);
  const named = (index: number): Partial<StoredSecretValuesRead> => (files[index]!.store === "connect.json" ? {} : { store: files[index]!.store });
  if (at !== -1) return { ...parts[at]!, values: values.slice(0, STORED_VALUES_MAX), ...named(at) };
  if (values.length <= STORED_VALUES_MAX) return { values, unreadable: false };
  const fullest = parts.reduce((best, part, index) => (part.values.length > parts[best]!.values.length ? index : best), 0);
  return { values: values.slice(0, STORED_VALUES_MAX), unreadable: true, reason: "too many or too long saved values", ...named(fullest) };
}

interface SecretStoreFile {
  readonly store: SecretStoreName;
  readonly file: string;
}

/** The files to read, the connect store first; none when there is no home to find them in. A profile saved with `omega profiles use` has its own. */
function secretStoreFiles(env: NodeJS.ProcessEnv): readonly SecretStoreFile[] {
  const omegaHome = env.OMEGA_HOME?.trim();
  const home = (process.platform === "win32" ? env.USERPROFILE : env.HOME)?.trim();
  if (!omegaHome && !home) return [];
  const providers = env.OMEGA_PROVIDERS_FILE?.trim();
  let dir: string, saved: string | undefined;
  try { dir = path.dirname(connectStorePath(env)); saved = savedProfileHomeDir(env); } catch { return []; }
  return [
    { store: "connect.json", file: connectStorePath(env) },
    { store: "providers.json", file: providers ? path.resolve(providers) : path.join(dir, "providers.json") }, // as providerStorePath
    { store: "auth.json", file: path.join(omegaHome ? path.resolve(omegaHome) : path.join(path.resolve(home!), ".omega"), "auth.json") }, // as resolveGatewayAuthPath: not scoped by profile
    ...keyFilesIn(dir),
    ...(saved === undefined ? [] : [
      { store: "connect.json" as const, file: path.join(saved, path.basename(connectStorePath(env))) },
      { store: "providers.json" as const, file: path.join(saved, "providers.json") },
      ...keyFilesIn(saved)
    ])
  ];
}

/** At most this many `*.key` files are read, and none larger than this (connect/key-file.ts takes no larger one). */
const KEY_FILES_MAX = 128;
const KEY_FILE_MAX_BYTES = 16_384;

const keyFilesIn = (dir: string): SecretStoreFile[] => keyFileNames(dir).map((name) => ({ store: "a saved key file", file: path.join(dir, name) }));

/** By directory: Omega's home and that of the saved profile. */
const keyFileNamesByDirectory = new Map<string, { readonly identity: string; readonly names: readonly string[] }>();

/** The `*.key` names in `dir` (connect/key-file.ts), listed again only when the directory changed. */
function keyFileNames(dir: string): readonly string[] {
  try {
    const identity = storeIdentityOf(dir, lstatSync(dir));
    let lastKeyFileNames = keyFileNamesByDirectory.get(dir);
    if (lastKeyFileNames?.identity !== identity) {
      lastKeyFileNames = { identity, names: readdirSync(dir).filter((name) => /^[a-z0-9][a-z0-9-]*\.key$/u.test(name)).sort().slice(0, KEY_FILES_MAX) };
      if (keyFileNamesByDirectory.size >= 32) keyFileNamesByDirectory.clear();
      keyFileNamesByDirectory.set(dir, lastKeyFileNames);
    }
    return lastKeyFileNames.names;
  } catch {
    return [];
  }
}

/** Omega reads providers.json and auth.json through a link; it refuses one for the connect store and key files. */
function mayBeLink(store: SecretStoreName): boolean {
  return store === "providers.json" || store === "auth.json";
}

function statOf({ store, file }: SecretStoreFile): Stats {
  return mayBeLink(store) ? statSync(file) : lstatSync(file);
}

function readStoreFile(entry: SecretStoreFile): StoredSecretValuesRead {
  const connect = entry.store === "connect.json";
  const file = entry.file;
  /** Not readable, or not what Omega writes: the connect store fails closed; Omega takes no key from any other such file. */
  const unusable = (reason: StoredSecretValuesUnreadableReason): StoredSecretValuesRead => (connect ? unreadable(reason) : NO_STORE);
  let info: Stats;
  try {
    info = statOf(entry);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "ENOENT" || code === "ENOTDIR" ? NO_STORE : unusable("not readable");
  }
  let identity = "";
  let text: string;
  try {
    if (info.isSymbolicLink() || !info.isFile()) return unusable("not a regular file");
    if (entry.store === "a saved key file" && info.size > KEY_FILE_MAX_BYTES) return NO_STORE;
    if (info.size > STORE_MAX_BYTES) return unreadable("larger than 1 MiB");
    identity = storeIdentityOf(file, info);
    const last = lastReads.get(file);
    if (last?.identity === identity) return last.result;
    const flags = constants.O_RDONLY | (mayBeLink(entry.store) ? 0 : constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    let fd: number;
    try {
      fd = openSync(file, flags);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      return unusable(code === "ELOOP" ? "not a regular file" : "not readable");
    }
    try {
      const finfo = fstatSync(fd);
      if (!finfo.isFile()) return unusable("not a regular file");
      if (finfo.size > STORE_MAX_BYTES) return unreadable("larger than 1 MiB");
      text = readFileSync(fd, "utf8");
    } finally {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  } catch {
    return unusable("not readable");
  }
  try {
    let found: readonly unknown[];
    if (entry.store === "a saved key file") found = [text.trim()];
    else {
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch { return unusable("not JSON"); }
      const taken = secretsIn(entry.store, parsed);
      if (taken === undefined) return unusable("unexpected contents");
      found = taken;
    }
    const values = new Set<string>();
    let truncated = false;
    for (const value of found) {
      if (typeof value !== "string" || value.length < SAVED_VALUE_FLOOR) continue;
      if (values.size >= STORED_VALUES_MAX) truncated = true;
      else values.add(value);
    }
    return remember(file, identity, truncated ? { values: [...values], unreadable: true, reason: "too many or too long saved values" } : { values: [...values], unreadable: false });
  } catch {
    return unusable("unexpected contents");
  }
}

/** The values a store file's JSON holds as secrets, or undefined when it is not laid out as Omega writes it. */
function secretsIn(store: SecretStoreName, parsed: unknown): readonly unknown[] | undefined {
  const root = typeof parsed === "object" && parsed !== null ? parsed : undefined;
  const entriesOf = (field: string, names: readonly string[]): readonly unknown[] | undefined => {
    const held = root === undefined ? undefined : ownField(root, field);
    if (held === undefined) return [];
    if (typeof held !== "object" || held === null) return undefined;
    return Object.values(held).flatMap((entry: unknown) => (typeof entry !== "object" || entry === null ? [] : names.map((name) => ownField(entry, name))));
  };
  if (store === "connect.json") return entriesOf("credentials", ["secret", "refreshToken"]);
  if (store === "providers.json") return entriesOf("secrets", ["secret", "access", "refresh"]);
  const signIns = entriesOf("providers", ["accessToken", "refreshToken"]);
  return signIns === undefined || root === undefined ? signIns : [ownField(root, "accessToken"), ownField(root, "refreshToken"), ...signIns];
}

const NO_STORE: StoredSecretValuesRead = { values: [], unreadable: false };

function unreadable(reason: StoredSecretValuesUnreadableReason): StoredSecretValuesRead {
  return { values: [], unreadable: true, reason };
}

function storeIdentityOf(file: string, info: Stats): string {
  return [file, info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join("\0");
}

/**
 * The stores' identity now (path, inode, size, times of each), or "none": a few stats, nothing read. The output boundary
 * checks it on each write after its read, so a store replaced or changed since (atomically, by this process or another) is
 * read again before the next text is masked (fi-security: no freshness claimed beyond what this stat detects).
 */
export function connectStoreIdentity(env: NodeJS.ProcessEnv = process.env): string {
  const files = secretStoreFiles(env);
  const named = credentialVariableNames.size === 0 ? "" : `variables:${credentialVariableNames.size}`;
  if (files.length === 0) return named === "" ? "none" : named;
  return named + files.map((entry) => {
    try {
      return storeIdentityOf(entry.file, statOf(entry));
    } catch (error) {
      return `none:${(error as NodeJS.ErrnoException | undefined)?.code ?? "error"}`;
    }
  }).join("\0\0");
}

function remember(file: string, identity: string, result: StoredSecretValuesRead): StoredSecretValuesRead {
  if (lastReads.size >= LAST_READS_MAX && !lastReads.has(file)) lastReads.delete(lastReads.keys().next().value!);
  lastReads.set(file, { identity, result });
  return result;
}

let storeWrites = 0;

/** Called after this process writes the connect store (OmegaConnectStore), so the output boundary reads it again. */
export function noteConnectStoreWritten(): void {
  storeWrites += 1;
}

/** How many times this process has written the connect store (the output boundary's gated version). */
export function connectStoreWriteCount(): number {
  return storeWrites;
}

const credentialVariableNames = new Set<string>();
let lastVariables: StoredSecretValuesRead = NO_STORE;

/**
 * Says that a provider's definition reads its credential from these environment variables (chat/custom-providers.ts), so
 * their values are known ones whatever the variables are called.
 */
export function registerCredentialVariables(names: Iterable<string>): void {
  for (const name of names) if (name !== "") credentialVariableNames.add(name);
}

/** The values of those variables, as a store's: the same result while they are the same. */
function readCredentialVariables(env: NodeJS.ProcessEnv): StoredSecretValuesRead {
  if (credentialVariableNames.size === 0) return NO_STORE;
  const values = [...credentialVariableNames].map((name) => env[name]?.trim() ?? "").filter((value) => value.length >= SAVED_VALUE_FLOOR);
  if (values.length !== lastVariables.values.length || values.some((value, index) => value !== lastVariables.values[index])) lastVariables = { values, unreadable: false };
  return lastVariables;
}

/** Those variables' values as they are set, untrimmed, for credential-environment-values.ts. */
export function registeredCredentialValues(env: NodeJS.ProcessEnv): string[] {
  return [...credentialVariableNames].flatMap((name) => env[name] ?? []);
}

/** The key files Omega makes for itself, in the folder of the provider key files. No provider has one of these names. */
export const OWN_KEY_FILES: ReadonlySet<string> = new Set(
  ["approval-rules", "directory-trust", "local-deploy", "local-diagnostics", "mcp-surface", "pairing", "profiles", "session-handoff", "session-receipt-signing", "skill-signing", "skills-journal", "store", "studio", "world-import"].map((name) => `${name}.key`)
);

/** What {@link OWN_KEY_FILES} hold; {@link readStoredSecretValues} has these values too. */
export function ownKeyFileValues(env: NodeJS.ProcessEnv = process.env): string[] {
  return secretStoreFiles(env).filter(({ store, file }) => store === "a saved key file" && OWN_KEY_FILES.has(path.basename(file))).flatMap((entry) => [...readStoreFile(entry).values]);
}
