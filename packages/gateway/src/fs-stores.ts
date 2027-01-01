/**
 * Filesystem-backed persistence + config for the gateway, shared by the SERVER daemon (issues codes, resolves
 * links) and the CLI (`omega gateway connect/approve`, run out-of-band). Both use the same files under the Omega
 * home, so a code the CLI approves takes effect in the running daemon on the next message (read-through `load()`).
 *
 * Files (under `$OMEGA_HOME` or `~/.omega`, all 0600):
 *   gateway.json           — per-platform config: bot tokens + webhook secrets (owner-provisioned)
 *   gateway-pairing.json   — pending pairing records (salted-hash codes; daemon writes, CLI claims)
 *   gateway-identity.json  — platform-user → account links (CLI writes, daemon reads-through)
 *   gateway-salt           — per-install pairing salt, created once and shared by daemon and CLI (`gatewayPairingSalt`)
 *   gateway-dedupe.json    — bounded inbound message claims of the local `omega gateway` (`createFsGatewayDedupeStore`)
 *   gateway-replies.json   — the replies on their way out, each until it is delivered (the same store)
 */
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { homedir, hostname } from "node:os";
import path from "node:path";
import { createPairingStore, type PairingPersistence, type PairingRecord, type PairingStore, type PairingStoreOptions } from "./pairing.js";
import { createGatewayIdentityStore, type GatewayIdentityStore, type IdentityLink, type IdentityPersistence } from "./identity-store.js";
import type { GatewayDedupeState, GatewayDedupeStore, GatewayReplyRecord } from "./runner.js";

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

/** The Omega home (mirrors the connect store's base): `$OMEGA_HOME` if set, else `~/.omega`. */
export function gatewayHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.OMEGA_HOME?.trim();
  return override ? path.resolve(override) : path.join(homedir(), ".omega");
}

function ensureDir(dir: string): void {
  const made = mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  try { if (made !== undefined || isOwnFolder(dir)) chmodSync(dir, DIR_MODE); } catch { /* best-effort tighten */ }
}

/** Read a JSON value from a file, or a fallback when it is missing/unreadable/malformed (fail-soft). */
function readJson<T>(file: string, fallback: T): T {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    // Only a plain object is a usable store file: `null`, numbers, strings and arrays read as the fallback.
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as T) : fallback;
  } catch {
    return fallback;
  }
}

/** Atomically write a JSON value (temp + rename), 0600 in a 0700 dir. */
function writeJson(file: string, value: unknown): void {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid.toString(36)}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: FILE_MODE });
  renameSync(tmp, file);
  try { chmodSync(file, FILE_MODE); } catch { /* best-effort */ }
}

/** A read-through array persistence over one JSON file (load reads fresh each call — supports cross-process). */
function jsonArrayPersistence<T>(file: string): { load(): readonly T[]; save(rows: readonly T[]): void } {
  return {
    load: () => {
      const parsed = readJson<{ rows?: readonly T[] }>(file, {});
      // Rows that are not objects (null, a string) are dropped so one bad row cannot throw in every lookup.
      return Array.isArray(parsed.rows) ? parsed.rows.filter((r): r is T => typeof r === "object" && r !== null) : [];
    },
    save: (rows) => writeJson(file, { rows })
  };
}

/** Fs-backed pairing persistence under the gateway home. */
export function createFsPairingPersistence(env: NodeJS.ProcessEnv = process.env): PairingPersistence {
  return jsonArrayPersistence<PairingRecord>(path.join(gatewayHomeDir(env), "gateway-pairing.json"));
}

/** Serialize a filesystem store mutation, not just its final atomic rename. */
function withFileLock<T>(file: string, label: string, action: () => T, waitMs = 5000): T {
  ensureDir(path.dirname(file));
  const lockFile = `${file}.lock`;
  const deadline = performance.now() + waitMs;
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  let fd: number;
  for (;;) {
    try {
      fd = openSync(lockFile, "wx", FILE_MODE);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") { throw error; }
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        // Never steal by age: a paused live owner could still commit a stale snapshot.
        // A crash leaves a lock behind; bound the wait and require quiescent recovery.
        throw new Error(`Timed out waiting for ${label} lock ${lockFile}; remove an abandoned lock only after stopping all gateway writers`);
      }
      Atomics.wait(sleeper, 0, 0, Math.min(10, remaining));
    }
  }
  try {
    return action();
  } finally {
    try { closeSync(fd); } finally { unlinkSync(lockFile); }
  }
}

function withIdentityLock<T>(file: string, action: () => T): T {
  return withFileLock(file, "identity store", action);
}

/**
 * Fs-backed identity persistence under the gateway home. Store mutations hold an exclusive file lock
 * across load and save. An abandoned lock times out after five seconds; remove it only with all
 * gateway writers stopped. Reads remain lock-free and see either complete atomic file version.
 */
export function createFsIdentityPersistence(env: NodeJS.ProcessEnv = process.env): IdentityPersistence {
  const file = path.join(gatewayHomeDir(env), "gateway-identity.json");
  return { ...jsonArrayPersistence<IdentityLink>(file), withLock: (action) => withIdentityLock(file, action) };
}

/** How many claims `gateway-dedupe.json` keeps by default. */
const DEFAULT_GATEWAY_DEDUPE_CAP = 4096;
/** How long `finish` and `release` wait for the file lock. */
const RELEASE_LOCK_WAIT_MS = 1000;
/** How often a process says that it is still answering its messages. */
const DEDUPE_RENEW_MS = 5_000;
/** A message whose process has not said so for this long is taken over, unless that process is known to be alive. */
const DEDUPE_SILENT_MS = 30_000;
/** How often a message is begun. When its process ended each time, it is given up: it may be what ends the process. */
const DEDUPE_MAX_STARTS = 3;

/** Options for `createFsGatewayDedupeStore`. */
export interface GatewayDedupeStoreOptions {
  /** How many claims the file keeps, for all scopes together; the oldest go first. Default 4096. */
  readonly cap?: number;
  /** The clock for claim timestamps. Default `Date.now`. */
  readonly now?: () => number;
  /**
   * The bot whose claims these are, such as `telegram:<bot id>`. Message ids are only unique per bot, so two
   * bots sharing one Omega home need different scopes or one would drop the other's messages as duplicates.
   */
  readonly scope?: string;
}

/** The process that answers a message. Its pid and start time mean something only in the same `place`. */
interface GatewayDedupeOwner {
  readonly id: string;
  readonly pid: number;
  /** Only known on Linux. */
  readonly start?: string;
  readonly place: string;
}

interface GatewayDedupeRecord {
  readonly key: string;
  /** When it was recorded. While the message is being answered: when its process last said so. */
  readonly claimedAt: number;
  /** Who is answering the message. Absent once it is answered, and in a plain claim. */
  readonly owner?: GatewayDedupeOwner;
  /** How often the message was begun; kept while it is being answered. */
  readonly starts?: number;
  /** The message was begun too often, or its reply could not be delivered. It is not run again; this marks it as unanswered. */
  readonly gaveUp?: true;
}

/** When a process started, in clock ticks since the boot. Undefined when it has ended, or cannot be read (only Linux tells). */
function processStart(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" "); // the name before it can hold anything
    return fields[0] === "Z" || fields[0] === "X" ? undefined : fields[19];
  } catch {
    return undefined;
  }
}

let thisProcess: GatewayDedupeOwner | undefined;
function dedupeOwner(): GatewayDedupeOwner {
  if (thisProcess === undefined) {
    let linux = "";
    try { linux = `${readlinkSync("/proc/self/ns/pid")} ${readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()}`; } catch { /* not Linux */ }
    const start = processStart(process.pid);
    thisProcess = { id: randomUUID(), pid: process.pid, ...(start !== undefined ? { start } : {}), place: `${hostname()} ${linux}`.trim() };
  }
  return thisProcess;
}

/**
 * Whether the process that was answering this message has ended. Without start times a pid that is there proves
 * nothing, since the system gives it out again, and a process of another machine or container cannot be looked up:
 * then its silence decides.
 */
function dedupeOwnerGone(row: GatewayDedupeRecord, at: number): boolean {
  const self = dedupeOwner(), owner: Partial<GatewayDedupeOwner> = row.owner ?? {};
  if (owner.id === self.id) return false;
  if (typeof owner.pid === "number" && owner.place === self.place) {
    if (self.start !== undefined && owner.start !== undefined) return processStart(owner.pid) !== owner.start;
    if (owner.pid === self.pid) return true;
    try {
      process.kill(owner.pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
    }
  }
  return Math.abs(at - row.claimedAt) > DEDUPE_SILENT_MS;
}

/** How many undelivered replies are kept, and for how long: a platform sends a message again for some days at the most. */
const KEPT_REPLIES_CAP = 256;
const KEPT_REPLY_MS = 7 * 24 * 60 * 60 * 1000;

interface KeptReplyRow { readonly key: string; readonly at: number; readonly reply: GatewayReplyRecord }

/** A row whose parts can be sent and whose marks can be read. Any other one is dropped: the message is then answered anew. */
function isKeptReplyRow(value: unknown): value is KeptReplyRow {
  if (typeof value !== "object" || value === null) return false;
  const { key, at, reply } = value as Partial<KeptReplyRow>;
  if (typeof key !== "string" || typeof at !== "number" || typeof reply !== "object" || reply === null) return false;
  const { reply: text, parts, draft, accepted, open } = reply as Partial<GatewayReplyRecord>;
  const isPart = (part: unknown): boolean => Number.isInteger(part) && Array.isArray(parts) && (part as number) >= 0 && (part as number) < parts.length;
  return typeof text === "string" && Array.isArray(parts) && parts.length > 0 && parts.every((part) => typeof part === "string")
    && (draft === undefined || typeof draft === "string") && Array.isArray(open) && open.every(isPart) && Array.isArray(accepted)
    && accepted.every((one: unknown) => typeof one === "object" && one !== null && isPart((one as { part?: unknown }).part));
}

function isGatewayDedupeRecord(value: unknown): value is GatewayDedupeRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Partial<GatewayDedupeRecord>;
  return typeof record.key === "string" && record.key.length > 0
    && typeof record.claimedAt === "number" && Number.isFinite(record.claimedAt);
}

/**
 * The durable dedupe store of the local `omega gateway`, in `gateway-dedupe.json` under the gateway home. Each
 * claim holds a file lock across load, check and atomic rename, so of two overlapping processes only one runs a
 * message. A message whose process ended while answering it can be begun again: at once when that process ran on this
 * machine, in this container, and is seen to be gone, else once it has been silent for 30 seconds. After three such
 * ends `begin` returns `given-up`. A damaged file reads as empty; an abandoned lock makes `claim` and `begin` throw
 * after five seconds, `finish` and `release` after one, since a stop waits for them.
 *
 * The reply to a begun message stands in `gateway-replies.json` from before its first part is sent until `finish`, readable
 * by its owner only, so a process that takes the message over sends what is left of it and nothing twice.
 */
export function createFsGatewayDedupeStore(
  env: NodeJS.ProcessEnv = process.env,
  options: GatewayDedupeStoreOptions = {}
): GatewayDedupeStore {
  const file = path.join(gatewayHomeDir(env), "gateway-dedupe.json");
  const cap = typeof options.cap === "number" && Number.isFinite(options.cap) && options.cap > 0
    ? Math.max(1, Math.floor(options.cap))
    : DEFAULT_GATEWAY_DEDUPE_CAP;
  const now = options.now ?? (() => Date.now());
  const scope = Object.hasOwn(options, "scope") ? options.scope : undefined;
  const prefix = scope ? `${encodeURIComponent(scope)}/` : "";
  const load = (): GatewayDedupeRecord[] => {
    const parsed = readJson<{ rows?: readonly unknown[] }>(file, {});
    const rows = Array.isArray(parsed.rows) ? parsed.rows.filter(isGatewayDedupeRecord) : [];
    return rows.length > cap ? rows.slice(-cap) : rows;
  };
  const save = (rows: readonly GatewayDedupeRecord[]): void => writeJson(file, { version: 1, rows });
  const locked = <T>(action: () => T, waitMs?: number): T => withFileLock(file, "gateway dedupe store", action, waitMs);
  const put = (rows: readonly GatewayDedupeRecord[], row: GatewayDedupeRecord): void => save([...rows, row].slice(-cap));
  const claim = (key: string, owner?: GatewayDedupeOwner): GatewayDedupeState => locked(() => {
    const rows = load(), known = rows.find((row) => row.key === key);
    if (known !== undefined && known.owner === undefined) return "answered";
    if (known !== undefined && !dedupeOwnerGone(known, now())) return "running";
    const starts = known === undefined ? 1 : (typeof known.starts === "number" ? known.starts : 1) + 1;
    const gaveUp = owner !== undefined && starts > DEDUPE_MAX_STARTS;
    put(rows.filter((row) => row !== known), { key, claimedAt: now(), ...(owner !== undefined ? { owner, starts } : {}), ...(gaveUp ? { gaveUp } : {}) });
    return gaveUp ? "given-up" : "started";
  });

  const repliesFile = path.join(gatewayHomeDir(env), "gateway-replies.json");
  const loadReplies = (): KeptReplyRow[] => {
    const parsed = readJson<{ rows?: readonly unknown[] }>(repliesFile, {});
    return Array.isArray(parsed.rows) ? parsed.rows.filter(isKeptReplyRow).filter(({ at }) => Math.abs(now() - at) <= KEPT_REPLY_MS) : [];
  };
  const changeReplies = (change: (rows: readonly KeptReplyRow[]) => readonly KeptReplyRow[], waitMs?: number): void =>
    withFileLock(repliesFile, "gateway reply store", () => writeJson(repliesFile, { version: 1, rows: change(loadReplies()) }), waitMs);
  /** The messages whose reply stands in the file, as far as this process knows. */
  const withReply = new Set<string>();

  /** The messages this process is answering. */
  const answering = new Set<string>();
  let renewing: ReturnType<typeof setInterval> | undefined;
  const renew = (): void => {
    const own = (row: GatewayDedupeRecord): boolean => answering.has(row.key) && row.owner?.id === dedupeOwner().id;
    try {
      locked(() => save(load().map((row) => (own(row) ? { ...row, claimedAt: now() } : row))), 0);
    } catch { /* the next one is due in five seconds */ }
  };
  let settleWaitMs = RELEASE_LOCK_WAIT_MS;
  const settle = (key: string, change: (others: readonly GatewayDedupeRecord[], known: GatewayDedupeRecord | undefined) => void): void => {
    answering.delete(key);
    if (answering.size === 0) {
      clearInterval(renewing);
      renewing = undefined;
    }
    const waitMs = settleWaitMs;
    settleWaitMs = 0; // one stop may release several messages: once the lock timed out, the next ones try it once
    locked(() => {
      const rows = load();
      change(rows.filter((row) => row.key !== key), rows.find((row) => row.key === key));
    }, waitMs);
    settleWaitMs = RELEASE_LOCK_WAIT_MS;
  };

  return {
    claim: (id) => claim(prefix + id) === "started",
    begin(id): GatewayDedupeState {
      const key = prefix + id;
      const state = claim(key, dedupeOwner());
      if (state === "started" || state === "given-up") {
        answering.add(key);
        renewing ??= setInterval(renew, DEDUPE_RENEW_MS).unref();
      }
      return state;
    },
    finish(id, gaveUp = false): void {
      const key = prefix + id;
      settle(key, (others, known) => put(others, { key, claimedAt: now(), ...(gaveUp || known?.gaveUp === true ? { gaveUp: true } : {}) }));
      if (withReply.delete(key)) changeReplies((rows) => rows.filter((row) => row.key !== key), RELEASE_LOCK_WAIT_MS); // only now: the message is on record as answered
    },
    reply(id): GatewayReplyRecord | undefined {
      const row = loadReplies().find(({ key }) => key === prefix + id);
      if (row !== undefined) withReply.add(row.key);
      return row?.reply;
    },
    keepReply(id, reply): void {
      const key = prefix + id;
      changeReplies((rows) => [...rows.filter((row) => row.key !== key), { key, at: now(), reply }].slice(-KEPT_REPLIES_CAP));
      withReply.add(key);
    },
    // A message that was given up stays that: if the notice was not sent, the next process sends it.
    release: (id) => settle(prefix + id, (others, known) => save(known?.gaveUp === true ? [...others, known] : others))
  };
}

/**
 * A STABLE per-install pairing salt, read from (or created once in) `<home>/gateway-salt`. Critical for
 * cross-process pairing: the daemon that ISSUES a code and the CLI that CLAIMS it must hash with the same
 * salt, so the salt cannot be per-process-random — it is persisted here and shared by both.
 */
export function gatewayPairingSalt(env: NodeJS.ProcessEnv = process.env): string {
  const file = path.join(gatewayHomeDir(env), "gateway-salt");
  try {
    const existing = readFileSync(file, "utf8").trim();
    if (existing.length > 0) { return existing; }
  } catch { /* create below */ }
  const salt = randomBytes(16).toString("hex");
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid.toString(36)}`;
  writeFileSync(tmp, salt, { mode: FILE_MODE });
  renameSync(tmp, file);
  try { chmodSync(file, FILE_MODE); } catch { /* best-effort */ }
  return salt;
}

/**
 * The pending (unexpired) pairing records in `gateway-pairing.json`, read WITHOUT the salt, so a read-only
 * caller (`omega gateway status`) never creates `gateway-salt` or any other file. Raw codes are never stored,
 * so nothing here can be claimed.
 */
export function listPendingGatewayPairings(env: NodeJS.ProcessEnv = process.env, now: number = Date.now()): readonly PairingRecord[] {
  return createFsPairingPersistence(env).load().filter((r) => typeof r.expiresAt === "number" && r.expiresAt > now);
}

/**
 * The fs-backed pairing store both the daemon and the CLI construct — same persistence + same PERSISTED
 * salt, so a code issued by one is claimable by the other. Extra `opts` (e.g. a deterministic `generate`
 * in tests) override the defaults.
 */
export function createFsPairingStore(env: NodeJS.ProcessEnv = process.env, opts: PairingStoreOptions = {}): PairingStore {
  return createPairingStore({ persistence: createFsPairingPersistence(env), salt: gatewayPairingSalt(env), ...opts });
}

/** The fs-backed identity store both the daemon and the CLI construct. */
export function createFsIdentityStore(env: NodeJS.ProcessEnv = process.env): GatewayIdentityStore {
  return createGatewayIdentityStore({ persistence: createFsIdentityPersistence(env) });
}

// --- Per-platform config (bot tokens + webhook secrets), owner-provisioned via `omega gateway connect`. ---

/** One platform's owner-provisioned credentials. */
export interface GatewayPlatformConfig {
  /** Outbound API token (Telegram bot token · Slack bot token · WhatsApp access token). */
  readonly botToken?: string;
  /** Inbound webhook signing secret / secret-token / signing secret / app secret. Absent ⇒ long-poll (dev). */
  readonly webhookSecret?: string;
  /** GET-handshake verify token (WhatsApp/Meta's `hub.verify_token`). */
  readonly verifyToken?: string;
  /** Outbound routing id (WhatsApp business phone-number id). */
  readonly phoneNumberId?: string;
}

/** The gateway config stored in `gateway.json`. */
export interface GatewayConfig {
  /** Each platform's credentials, by platform id. */
  readonly platforms: Readonly<Record<string, GatewayPlatformConfig>>;
}

function configPath(env: NodeJS.ProcessEnv): string {
  return path.join(gatewayHomeDir(env), "gateway.json");
}

/**
 * Load the owner-provisioned gateway config (empty when unset).
 *
 * @param env - The environment, for `OMEGA_HOME`. Defaults to `process.env`.
 * @returns The config, or an empty one when the file is missing or unreadable.
 *
 * @remarks Security: `gateway.json` holds bot tokens and webhook secrets in plain text. The file is
 * written with mode 0600 in a 0700 directory; protect the Omega home accordingly.
 */
export function loadGatewayConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const parsed = readJson<Partial<GatewayConfig>>(configPath(env), {});
  // Only a plain object is a platform table; a string or array from a damaged or hand-edited file would
  // otherwise be spread into the saved config as indexed junk.
  const table = parsed.platforms;
  return { platforms: typeof table === "object" && table !== null && !Array.isArray(table) ? table : {} };
}

/** Upsert one platform's config (merging with any existing fields) and persist. Returns the new config. */
export function saveGatewayPlatform(
  platform: string,
  patch: GatewayPlatformConfig,
  env: NodeJS.ProcessEnv = process.env
): GatewayConfig {
  const current = loadGatewayConfig(env);
  const existing: unknown = current.platforms[platform];
  const base = typeof existing === "object" && existing !== null && !Array.isArray(existing) ? (existing as GatewayPlatformConfig) : {};
  const merged: GatewayPlatformConfig = { ...base, ...patch };
  const next: GatewayConfig = { platforms: { ...current.platforms, [platform]: merged } };
  writeJson(configPath(env), next);
  return next;
}

/** Remove one platform's config and persist. Returns whether it existed. */
export function removeGatewayPlatform(platform: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const current = loadGatewayConfig(env);
  if (current.platforms[platform] === undefined) {
    return false;
  }
  const platforms = { ...current.platforms };
  delete platforms[platform];
  writeJson(configPath(env), { platforms });
  return true;
}

/**
 * Whether a folder that was there before is Omega's own: a `.omega` of this user, or a folder in one. Only such a one
 * is closed to other users. Any other may serve others too, so it keeps its rights, and only the files are private.
 */
function isOwnFolder(dir: string): boolean {
  const info = lstatSync(dir);
  return info.isDirectory() && info.uid === process.getuid?.() && realpathSync(dir).split(path.sep).includes(".omega");
}
