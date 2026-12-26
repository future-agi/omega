/**
 * The keys and OAuth tokens saved in the connect store, read when a typed value is echoed back, so
 * the echo can mask a key that was saved there and never exported to the environment.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, type Stats } from "node:fs";
import { ownField } from "../own-fields.js";
import { lstat, stat } from "node:fs/promises";
import path from "node:path";
import { connectBaseHomeDir, connectStorePath, savedProfileHomeDir } from "./store.js";

/** A stored value under 16 characters is never masked by its exact value. */
const STORED_VALUE_FLOOR = 16;
/** A connect store larger than this is not read for masking: a real one holds a few short records. */
const STORE_MAX_BYTES = 1024 * 1024;
/**
 * At most this many values are taken from one store (more fails closed). A value of any length (the store is at most
 * 1 MiB) is taken: the output masker protects one longer than 8192 bytes as segments, and fails closed past its total
 * admission bound (fw107b r23; fi-security (a), review R21-OPS-SAVED-OVERLENGTH-DROPPED).
 */
const STORED_VALUES_MAX = 512;

/** The last read of each store: its identity (path, inode, size, times) and what was taken from it. */
const lastReads = new Map<string, { readonly identity: string; readonly result: StoredSecretValuesRead }>();

/**
 * Every key, OAuth access token and refresh token of 16 characters or more saved in the connect store `env` points at
 * (`connect.json` under `$OMEGA_HOME` or `~/.omega`, scoped by `$OMEGA_PROFILE`: connectStorePath), read now. Only the
 * maskers in environment-variable-name.ts and cli-main.ts's output boundary call it, as a typed value is echoed, an
 * error is printed or output shows a run a key could be; nothing reads the store at start. It only masks, so unlike
 * OmegaConnectStore.load it takes a group-readable file as it is. {@link readStoredSecretValues} also says whether the
 * store could be read.
 */
export function storedSecretValuesNow(env: NodeJS.ProcessEnv = process.env): string[] {
  return [...readStoredSecretValues(env).values];
}

/** What a read of the connect store found: its keys, and whether a store is there that could not be read. */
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
}

/** Why a store that is there could not be read for masking. */
export type StoredSecretValuesUnreadableReason = "not a regular file" | "larger than 1 MiB" | "not readable" | "not JSON" | "unexpected contents" | "too many or too long saved values";

/**
 * Reads the connect store for masking. Local and non-interactive: one `stat` and, for a
 * regular file of at most 1 MiB, one `readFile` of that path; no keychain, no prompt, no network, no child process.
 * Bounded: a FIFO, device or directory is never opened, so nothing blocks; at most 512 values of at most
 * 8192 characters are taken; a file whose path, inode, size and times are unchanged since the last read is not read
 * again, so a store written since (by this process or another) is read afresh. With `OMEGA_HOME` and
 * the home variable (`HOME`, or `USERPROFILE` on Windows) both unset or blank there is no store. Never throws.
 */
export function readStoredSecretValues(env: NodeJS.ProcessEnv = process.env): StoredSecretValuesRead {
  const [first = NO_STORE, second] = storeFiles(env).map(readStoreFile);
  if (second === undefined) return first;
  const reason = first.reason ?? second.reason;
  return { values: [...new Set([...first.values, ...second.values])], unreadable: first.unreadable || second.unreadable, ...(reason !== undefined ? { reason } : {}) };
}

/** The stores whose keys Omega sends: the one `env` points at, and the one of a profile saved with `omega profiles use`. */
function storeFiles(env: NodeJS.ProcessEnv): string[] {
  const home = process.platform === "win32" ? env.USERPROFILE : env.HOME;
  if (!env.OMEGA_HOME?.trim() && !home?.trim()) return [];
  const file = connectStorePath(env), saved = savedProfileHomeDir(env);
  return saved === undefined ? [file] : [file, path.join(saved, path.basename(file))];
}

function readStoreFile(file: string): StoredSecretValuesRead {
  let info: Stats;
  try {
    info = lstatSync(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "ENOENT" || code === "ENOTDIR" ? NO_STORE : unreadable("not readable");
  }
  let parsed: unknown = undefined;
  let identity = "";
  try {
    if (info.isSymbolicLink() || !info.isFile()) return unreadable("not a regular file");
    if (info.size > STORE_MAX_BYTES) return unreadable("larger than 1 MiB");
    identity = storeIdentityOf(file, info);
    const last = lastReads.get(file); if (last?.identity === identity) return last.result;
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    let fd: number;
    try {
      fd = openSync(file, flags);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ELOOP") return unreadable("not a regular file");
      return unreadable("not readable");
    }
    let text: string;
    try {
      const finfo = fstatSync(fd);
      if (!finfo.isFile()) return unreadable("not a regular file");
      if (finfo.size > STORE_MAX_BYTES) return unreadable("larger than 1 MiB");
      text = readFileSync(fd, "utf8");
    } finally {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    try { parsed = JSON.parse(text); } catch { return unreadable("not JSON"); }
  } catch {
    return unreadable("not readable");
  }
  try {
    const credentials = typeof parsed === "object" && parsed !== null ? ownField(parsed, "credentials") : undefined;
    if (credentials === undefined) return remember(file, identity, { values: [], unreadable: false });
    if (typeof credentials !== "object" || credentials === null) return unreadable("unexpected contents");
    const values = new Set<string>();
    let truncated = false;
    for (const entry of Object.values(credentials)) {
      if (typeof entry !== "object" || entry === null) continue;
      for (const value of [ownField(entry, "secret"), ownField(entry, "refreshToken")]) {
        if (typeof value !== "string" || value.length < STORED_VALUE_FLOOR) continue;
        if (values.size >= STORED_VALUES_MAX) truncated = true;
        else values.add(value);
      }
    }
    return remember(file, identity, truncated ? { values: [...values], unreadable: true, reason: "too many or too long saved values" } : { values: [...values], unreadable: false });
  } catch {
    return unreadable("unexpected contents");
  }
}

const NO_STORE: StoredSecretValuesRead = { values: [], unreadable: false };

function unreadable(reason: StoredSecretValuesUnreadableReason): StoredSecretValuesRead {
  return { values: [], unreadable: true, reason };
}

function storeIdentityOf(file: string, info: Stats): string {
  return [file, info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join("\0");
}

/**
 * The store's identity now (path, inode, size, times), or "none": one stat, nothing read. The output boundary checks it
 * on each write after its read, so a store replaced or changed since (atomically, by this process or another) is read
 * again before the next text is masked (fi-security: no freshness claimed beyond what this stat detects).
 */
export function connectStoreIdentity(env: NodeJS.ProcessEnv = process.env, files = storeFiles(env)): string {
  const identities = files.map((file) => {
    try {
      return storeIdentityOf(file, lstatSync(file));
    } catch (error) {
      return noStoreBecause(error);
    }
  });
  return joined(identities);
}

const noStoreBecause = (error: unknown): string => `none:${(error as NodeJS.ErrnoException | undefined)?.code ?? "error"}`;
const joined = (identities: readonly string[]): string => (identities.length === 0 ? "none" : identities.join("\0\0"));

/** While something is written, the store is looked at beside the writes at most this often. */
const BESIDE_MS = 1_000;

/**
 * {@link connectStoreIdentity} for an output boundary that must not hold each write until the disk answers. `atOnce`:
 * asked now, for a text that shows something a saved key could be. Every other text is written with the identity known
 * last, and starts a look that it does not wait for. So a value without the look of a key (letters only, or one that was
 * already shown), saved by another process, is hidden from the next write after such a look: nobody looks while nothing
 * is written. A look that never comes back keeps the later ones of this kind from starting, because each would hold one
 * of the few threads for files; a text that looks like a key still asks. A store that this process writes is known at
 * once (`connectStoreWriteCount`).
 */
export function connectStoreIdentityBesideWrites(env: NodeJS.ProcessEnv = process.env): (atOnce?: boolean) => string {
  let files: readonly string[] = [];
  let identity: string | undefined;
  let profiles: string | undefined;
  let askedAt = Number.NEGATIVE_INFINITY;
  let isAsking = false;
  const askNow = (): string => {
    files = storeFiles(env);
    identity = connectStoreIdentity(env, [...files]);
    return identity;
  };
  const askBeside = async (): Promise<void> => {
    const chosen = path.join(connectBaseHomeDir(env), "profiles.json");
    const [saved, ...stores] = await Promise.all([
      stat(chosen).then((info) => storeIdentityOf(chosen, info), noStoreBecause),
      ...files.map((file) => lstat(file).then((info) => storeIdentityOf(file, info), noStoreBecause))
    ]);
    // Another profile may have another store. The disk has just answered, so it is asked for that here.
    if (saved !== profiles) askNow();
    else identity = joined(stores);
    profiles = saved;
  };
  return (atOnce = true) => {
    if (atOnce || identity === undefined) return askNow();
    const now = performance.now();
    if (!isAsking && now - askedAt >= BESIDE_MS) {
      askedAt = now;
      isAsking = true;
      void askBeside()
        .catch(() => undefined)
        .then(() => (isAsking = false));
    }
    return identity;
  };
}

function remember(file: string, identity: string, result: StoredSecretValuesRead): StoredSecretValuesRead {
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
