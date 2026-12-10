/**
 * The keys and OAuth tokens saved in the connect store, read when a typed value is echoed back, so
 * the echo can mask a key that was saved there and never exported to the environment.
 */
import { readFileSync, statSync, type Stats } from "node:fs";
import { ownField } from "../own-fields.js";
import { connectStorePath } from "./store.js";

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

/** The last store read: its identity (path, inode, size, times) and what was taken from it. */
let lastRead: { readonly identity: string; readonly result: StoredSecretValuesRead } | undefined;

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
  const home = process.platform === "win32" ? env.USERPROFILE : env.HOME;
  if (!env.OMEGA_HOME?.trim() && !home?.trim()) return NO_STORE;
  let file: string;
  let info: Stats;
  try {
    file = connectStorePath(env);
    info = statSync(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "ENOENT" || code === "ENOTDIR" ? NO_STORE : unreadable("not readable");
  }
  let parsed: unknown = undefined;
  let identity = "";
  try {
    if (!info.isFile()) return unreadable("not a regular file");
    if (info.size > STORE_MAX_BYTES) return unreadable("larger than 1 MiB");
    identity = storeIdentityOf(file, info);
    if (lastRead?.identity === identity) return lastRead.result;
    const text = readFileSync(file, "utf8");
    try { parsed = JSON.parse(text); } catch { return unreadable("not JSON"); }
  } catch {
    return unreadable("not readable");
  }
  try {
    const credentials = typeof parsed === "object" && parsed !== null ? ownField(parsed, "credentials") : undefined;
    if (credentials === undefined) return remember(identity, { values: [], unreadable: false });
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
    return remember(identity, truncated ? { values: [...values], unreadable: true, reason: "too many or too long saved values" } : { values: [...values], unreadable: false });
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
export function connectStoreIdentity(env: NodeJS.ProcessEnv = process.env): string {
  const home = process.platform === "win32" ? env.USERPROFILE : env.HOME;
  if (!env.OMEGA_HOME?.trim() && !home?.trim()) return "none";
  try {
    const file = connectStorePath(env);
    return storeIdentityOf(file, statSync(file));
  } catch (error) {
    return `none:${(error as NodeJS.ErrnoException | undefined)?.code ?? "error"}`;
  }
}

function remember(identity: string, result: StoredSecretValuesRead): StoredSecretValuesRead {
  lastRead = { identity, result };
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
