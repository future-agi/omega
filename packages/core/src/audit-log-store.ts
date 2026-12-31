import { constants } from "node:buffer";
import { mkdir, open, readFile, rename, stat, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { withAuditFileLock } from "./audit-file-lock.js";
import { readAuditChainAnchor, writeAuditChainAnchor, type OmegaAuditChainAnchor } from "./audit-chain-anchor.js";
import { syncDirectory } from "./audit-chain-anchor-internal.js";
import { OMEGA_AUDIT_CHAIN_BREAK_NO_ENTRY, auditChainExtendsAnchor, hashAuditEntry, verifyOmegaAuditLogChain, type OmegaAuditLogChainVerification } from "./audit-chain-verify.js";
import type { OmegaAuthorizationDecision, OmegaOperationAuthorization } from "./operation-authorization.js";

// The chain verifier, its break shapes and the signed height anchor are re-exported here so every
// existing `@omega/core` import keeps resolving; the implementations live in their own modules.
export * from "./audit-chain-anchor.js";
export {
  auditChainExtendsAnchor,
  hashAuditEntry,
  OMEGA_AUDIT_CHAIN_BREAK_NO_ENTRY,
  OMEGA_AUDIT_CHAIN_BREAK_REASONS,
  verifyOmegaAuditLogChain,
  type OmegaAuditLogChainBreak,
  type OmegaAuditLogChainVerification,
  type OmegaAuditLogChainVerifyOptions
} from "./audit-chain-verify.js";

/**
 * Durable audit ledger for authorization decisions. `authorizeOmegaOperation` already produces a
 * complete, fingerprinted decision record (matched role + grant + reasons); this store persists
 * those as an APPEND-ONLY ledger so every decision (allow AND deny) is queryable for enterprise
 * audit/retention — not discarded by the caller. Append-only: identical decisions at different
 * times are distinct entries (the decision fingerprint omits the timestamp), so we never dedup.
 */
export interface OmegaAuditLogEntry {
  readonly entryId: string;
  readonly recordedAt: string;
  readonly authorization: OmegaOperationAuthorization;
  /**
   * SHA-256 of the previous entry's `hash` (hex), or null for the first entry.
   * Forms a tamper-evident chain: altering any entry breaks all downstream hashes.
   * Absent on legacy entries written before the hash-chain was added.
   */
  readonly previousHash?: string | null;
  /**
   * The chain digest over the stable-JSON of this entry (excluding the `hash` field itself), covering
   * entryId + recordedAt + authorization + previousHash. Absent on legacy entries.
   *
   * When `alg` is `"hmac-sha256"` this is an HMAC keyed by a WRITER-HELD secret the tamperer cannot read —
   * so an insider with filesystem write access CANNOT recompute a valid chain after editing an entry
   * (genuine tamper-EVIDENCE, not just typo-detection). Plain `"sha256"` (or absent) is legacy/unkeyed and
   * only detects accidental corruption; verification with a key treats an unkeyed entry as unverifiable.
   */
  readonly hash?: string;
  /** Chain algorithm. Absent/`"sha256"` = legacy unkeyed; `"hmac-sha256"` = keyed + insider-tamper-evident. */
  readonly alg?: "sha256" | "hmac-sha256";
  /**
   * Set by a store that maintains a signed height anchor beside the ledger. It is INSIDE the signed
   * payload, so it cannot be stripped: its presence makes the anchor mandatory at verification, which
   * is what turns "delete the anchor file" from a bypass into a reported break.
   */
  readonly anchored?: true;
}

export interface OmegaAuditLogRecordOptions {
  /**
   * Override the ledger timestamp (defaults to now). Useful for deterministic tests. Must be an ISO 8601
   * date-time with a zone (`Z` or `+hh:mm`); anything else throws a TypeError. Stored exactly as given.
   */
  readonly recordedAt?: string;
}

/** Narrows `OmegaAuditLogStore.list`. Each field set must match exactly. */
export interface OmegaAuditLogFilter {
  /** Only entries for this principal (the user or agent that asked). */
  readonly principalId?: string;
  /** Only entries with this decision: `"allow"` or `"deny"`. */
  readonly decision?: OmegaAuthorizationDecision;
  /** Only entries for this kind of resource. */
  readonly resource?: string;
  /** Only entries for this action. */
  readonly action?: string;
  /** Only entries for this resource id. */
  readonly resourceId?: string;
  /** Cap the number of entries returned (most-recent first). */
  readonly limit?: number;
}

/** An append-only, hash-chained log of authorization decisions. */
export interface OmegaAuditLogStore {
  /** Appends one decision and returns its entry, chained to the previous entry's hash. `recordedAt` defaults to now. */
  record(authorization: OmegaOperationAuthorization, options?: OmegaAuditLogRecordOptions): Promise<OmegaAuditLogEntry>;
  /** The entry with this id, or `undefined`. */
  get(entryId: string): Promise<OmegaAuditLogEntry | undefined>;
  /** The entries that match `filter`, newest first (by `recordedAt`, ties broken by entry id), cut to `filter.limit`. */
  list(filter?: OmegaAuditLogFilter): Promise<OmegaAuditLogEntry[]>;
  /**
   * Verify the chain of the DURABLE ledger (re-read from the backing store, NOT an in-memory cache), so an
   * integrity check detects an on-disk tamper made at runtime — not only on the next reload. Verifies with the
   * store's own signing key and height anchor when it was keyed. Optional so back-compat stores still satisfy
   * the interface.
   */
  verifyChain?(): Promise<OmegaAuditLogChainVerification>;
}

/**
 * Return the `hash` of the last entry in the array, or null if empty.
 * Defensively handles legacy entries (loaded from disk before chain was added) that
 * have no `hash` field at runtime despite the type saying `string`.
 */
function headHash(entries: readonly OmegaAuditLogEntry[]): string | null {
  if (entries.length === 0) return null;
  const last = entries[entries.length - 1]!;
  // `hash` is typed as string but may be absent on legacy disk entries.
  const h = (last as { hash?: string }).hash;
  return typeof h === "string" ? h : null;
}

// ---------------------------------------------------------------------------

interface OmegaAuditLogPayload {
  readonly version: 1;
  readonly entries: readonly OmegaAuditLogEntry[];
}

function entryMatchesFilter(entry: OmegaAuditLogEntry, filter?: OmegaAuditLogFilter): boolean {
  if (!filter) {
    return true;
  }
  const a = entry.authorization;
  if (filter.principalId !== undefined && a.principalId !== filter.principalId) return false;
  if (filter.decision !== undefined && a.decision !== filter.decision) return false;
  if (filter.resource !== undefined && a.resource !== filter.resource) return false;
  if (filter.action !== undefined && a.action !== filter.action) return false;
  if (filter.resourceId !== undefined && a.resourceId !== filter.resourceId) return false;
  return true;
}

// An ISO 8601 date-time (date, `T`, time, optional fraction, then `Z` or an offset). The hash chain covers
// `recordedAt`, so a valid value is stored exactly as given; only the shape is checked.
const ISO_8601_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** Throws a TypeError unless `value` is an ISO 8601 date-time with a zone that names a real instant. */
export function assertAuditRecordedAt(value: string): string {
  if (typeof value !== "string" || !ISO_8601_DATE_TIME.test(value) || !isRealCalendarTime(value)) {
    throw new TypeError(`recordedAt must be an ISO 8601 date-time with a zone (for example 2026-09-25T09:00:00.000Z); got ${JSON.stringify(value)}`);
  }
  return value;
}

function isRealCalendarTime(value: string): boolean {
  if (!Number.isFinite(Date.parse(value))) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const hour = Number(value.slice(11, 13));
  const minute = Number(value.slice(14, 16));
  if (month < 1 || month > 12 || hour > 23 || minute > 59) return false;
  return day >= 1 && day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
}

// Sort key: the instant when the stored text parses (entries written before validation may not), else NaN.
function recordedInstant(entry: OmegaAuditLogEntry): number {
  return Date.parse(entry.recordedAt);
}

// Most-recent first (by recordedAt instant, falling back to text for unparseable legacy values, then
// entryId for stable ties), then capped.
export function selectEntries(entries: readonly OmegaAuditLogEntry[], filter?: OmegaAuditLogFilter): OmegaAuditLogEntry[] {
  const matched = entries
    .filter((entry) => entryMatchesFilter(entry, filter))
    .slice()
    .sort((left, right) => {
      const leftAt = recordedInstant(left);
      const rightAt = recordedInstant(right);
      if (Number.isFinite(leftAt) && Number.isFinite(rightAt) && leftAt !== rightAt) return leftAt < rightAt ? 1 : -1;
      if (left.recordedAt !== right.recordedAt) return left.recordedAt < right.recordedAt ? 1 : -1;
      return left.entryId < right.entryId ? 1 : -1;
    });
  const limit = filter?.limit;
  return limit !== undefined && limit >= 0 ? matched.slice(0, limit) : matched;
}

export function makeEntry(
  authorization: OmegaOperationAuthorization,
  index: number,
  options?: OmegaAuditLogRecordOptions,
  previousHash: string | null = null,
  key?: Buffer,
  /** Mark the entry as covered by a signed height anchor. Only a store that actually writes one may pass true. */
  anchored = false
): OmegaAuditLogEntry {
  const recordedAt = options?.recordedAt === undefined ? new Date().toISOString() : assertAuditRecordedAt(options.recordedAt);
  // Append-position id keeps the ledger immutable + reproducible across reloads (append-only).
  const entryId = `audit-${String(index).padStart(12, "0")}-${authorization.fingerprint.slice(0, 12)}`;
  const alg: "sha256" | "hmac-sha256" = key !== undefined ? "hmac-sha256" : "sha256";
  // The marker is omitted (not `false`) when unanchored, so an unanchored entry hashes exactly as it did
  // before anchoring existed and every pre-existing ledger keeps verifying.
  const entryWithoutHash: Omit<OmegaAuditLogEntry, "hash"> = anchored
    ? { entryId, recordedAt, authorization, previousHash, alg, anchored: true }
    : { entryId, recordedAt, authorization, previousHash, alg };
  const hash = hashAuditEntry(entryWithoutHash, key);
  return { ...entryWithoutHash, hash };
}

export class InMemoryOmegaAuditLogStore implements OmegaAuditLogStore {
  private readonly entries: OmegaAuditLogEntry[] = [];

  /** `signingKey` keys the chain with HMAC (insider-tamper-evident). Omit for the legacy unkeyed sha256 chain. */
  constructor(private readonly signingKey?: Buffer) {}

  async record(authorization: OmegaOperationAuthorization, options?: OmegaAuditLogRecordOptions): Promise<OmegaAuditLogEntry> {
    const previousHash = headHash(this.entries);
    const entry = makeEntry(authorization, this.entries.length, options, previousHash, this.signingKey);
    this.entries.push(entry);
    return entry;
  }

  async get(entryId: string): Promise<OmegaAuditLogEntry | undefined> {
    return this.entries.find((entry) => entry.entryId === entryId);
  }

  async list(filter?: OmegaAuditLogFilter): Promise<OmegaAuditLogEntry[]> {
    return selectEntries(this.entries, filter);
  }

  /**
   * No height anchor: the array IS the store, so there is no second copy an attacker could shorten
   * behind our back. A process that can mutate this array can mutate the anchor beside it.
   */
  async verifyChain(): Promise<OmegaAuditLogChainVerification> {
    return verifyOmegaAuditLogChain(this.entries, this.signingKey !== undefined ? { key: this.signingKey } : undefined);
  }
}

/** What a file store keeps in memory: the entries as the file holds them. Replaced as a whole, never changed in place. */
interface HeldLedger {
  readonly entries: readonly OmegaAuditLogEntry[];
  /** Set only for a file this store wrote itself and can recognize; without it the next `record` reads the file in full. */
  readonly written?: WrittenLedger;
}

interface WrittenLedger {
  /** The text of the whole file, ready to be written again with one more entry; `size` bytes are used, the rest is room to grow. */
  readonly bytes: Buffer;
  readonly size: number;
  /** The length of that text in characters: a longer one than a string can hold could never be read back. */
  readonly characters: number;
  readonly identity: FileIdentity;
}

/**
 * Tells most changes without reading the file. Not all: a write through a memory map leaves every one of these as it was
 * on a file system in memory (tmpfs), and many file systems stamp a write with a clock that moves only every few
 * milliseconds. So equal values only mean that the content has to be compared.
 */
interface FileIdentity {
  readonly ino: bigint;
  readonly size: bigint;
  readonly ctimeNs: bigint;
  readonly mtimeNs: bigint;
}

/** How much of the file is read at once when its content is compared with the text in memory. */
const COMPARED_AT_ONCE = 1024 * 1024;
const LEDGER_START = '{\n  "version": 1,\n  "entries": [';
const LEDGER_END = "\n  ]\n}\n";

/** The text of a whole ledger file. */
function ledgerText(entries: readonly OmegaAuditLogEntry[]): string {
  const payload: OmegaAuditLogPayload = { version: 1, entries };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

export class FileOmegaAuditLogStore implements OmegaAuditLogStore {
  /**
   * The ledger after the first read, so that a record costs one entry of work and not one for every entry ever made.
   * Undefined before the first read and after a failed write.
   */
  private held: HeldLedger | undefined;
  // Preserve call order within this instance; the file lock serializes independent instances/processes.
  private writeChain: Promise<unknown> = Promise.resolve();
  private flushSeq = 0;
  /**
   * The tallest height THIS instance has committed. Held in memory as well as on disk so that deleting the
   * sidecar mid-run cannot silently lower the bar we will agree to advance from.
   */
  private committedHeight: OmegaAuditChainAnchor | undefined;

  /** `signingKey` keys the chain with HMAC (insider-tamper-evident). Omit for the legacy unkeyed sha256 chain. */
  constructor(private readonly filePath: string, private readonly signingKey?: Buffer) {}

  async record(authorization: OmegaOperationAuthorization, options?: OmegaAuditLogRecordOptions): Promise<OmegaAuditLogEntry> {
    const run = this.writeChain.then(() => withAuditFileLock(this.filePath, async () => {
      // Under the lock: another writer may have advanced the durable head since our last call, or changed the
      // file. The copy in memory counts only while the file still holds, byte for byte, what this store wrote last.
      const before = (await this.heldIfUnchanged()) ?? { entries: await this.readFromDisk() };
      const entry = makeEntry(authorization, before.entries.length, options, headHash(before.entries), this.signingKey, this.signingKey !== undefined);
      try {
        const next = await this.append(before, entry);
        // Keep the lock through the anchor commit; its height must describe this same ledger.
        await this.commitHeight(next.entries);
        this.held = next;
      } catch (error) {
        this.held = undefined; // The file may or may not hold the entry by now: only the file can tell.
        throw error;
      }
      return entry;
    }));
    // Keep the chain alive even if THIS record rejects, so a later record isn't blocked by a prior failure.
    this.writeChain = run.catch(() => undefined);
    return run;
  }

  async get(entryId: string): Promise<OmegaAuditLogEntry | undefined> {
    const found = (await this.load()).find((entry) => entry.entryId === entryId);
    return found && copyOf(found);
  }

  async list(filter?: OmegaAuditLogFilter): Promise<OmegaAuditLogEntry[]> {
    // Copies: whatever the caller does with them, the entries in memory stay those of the file.
    return selectEntries(await this.load(), filter).map((entry) => copyOf(entry));
  }

  /**
   * Verify the chain by re-reading the ledger FRESH from disk — detects a runtime on-disk tamper, not just on
   * reload — and then its height against the signed anchor, which is what makes a truncated tail a BREAK
   * rather than a shorter chain that happens to link to itself.
   */
  async verifyChain(): Promise<OmegaAuditLogChainVerification> {
    let onDisk: OmegaAuditLogEntry[];
    try {
      onDisk = await this.readFromDisk();
    } catch (error) {
      if (!(error instanceof SyntaxError)) {
        throw error;
      }
      // A ledger that no longer parses is tamper or corruption: report it as a break, as documented, never throw.
      return {
        ok: false,
        length: 0,
        firstBreak: {
          index: 0,
          entryId: OMEGA_AUDIT_CHAIN_BREAK_NO_ENTRY,
          reason: "hash_mismatch",
          message: `The ledger file is not valid JSON and cannot be verified: ${error.message}`
        }
      };
    }
    if (this.signingKey === undefined) {
      return verifyOmegaAuditLogChain(onDisk);
    }
    return verifyOmegaAuditLogChain(onDisk, {
      key: this.signingKey,
      anchor: await readAuditChainAnchor(this.filePath, this.signingKey)
    });
  }

  /** Read + validate the ledger entries directly from disk, bypassing the in-memory cache. */
  private async readFromDisk(): Promise<OmegaAuditLogEntry[]> {
    try {
      const raw = parseJsonOfFile(await readFile(this.filePath, "utf8"), this.filePath);
      const records = Array.isArray(raw)
        ? raw
        : raw && typeof raw === "object" && Array.isArray((raw as { entries?: unknown }).entries)
          ? (raw as { entries: unknown[] }).entries
          : [];
      return records.filter(isOmegaAuditLogEntry);
    } catch (error) {
      if (!isMissingFileError(error)) {
        throw error;
      }
      return [];
    }
  }

  private async load(): Promise<readonly OmegaAuditLogEntry[]> {
    if (this.held === undefined) {
      const entries = await this.readFromDisk();
      // A record that ended during the read has set a newer copy, which this one must not replace.
      this.held ??= { entries };
    }
    return this.held.entries;
  }

  /**
   * The copy in memory, when the file is still the one this store wrote last, with the same bytes. Comparing them costs
   * a small part of writing them again, and spares the parsing. Opened, not only looked up by name: on a network file
   * system it is the open that asks the server for the current state.
   */
  private async heldIfUnchanged(): Promise<HeldLedger | undefined> {
    const held = this.held;
    if (held?.written === undefined) return undefined;
    const { bytes, size, identity: known } = held.written;
    let file: FileHandle | undefined;
    try {
      file = await open(this.filePath, "r");
      const now = await file.stat({ bigint: true });
      const same = now.ino === known.ino && now.size === known.size && now.ctimeNs === known.ctimeNs && now.mtimeNs === known.mtimeNs;
      return same && (await holdsExactly(file, bytes.subarray(0, size))) ? held : undefined;
    } catch {
      return undefined; // Missing or unreadable: the full read says what is wrong.
    } finally {
      await file?.close();
    }
  }

  /**
   * Commit the ledger's new height to the signed anchor beside it. Unkeyed stores have nothing to sign with.
   *
   * MONOTONIC, AND THAT IS THE WHOLE POINT. A writer that blindly re-signed the current height would undo
   * this defence on its very next write: truncate the tail, let one more operation land, and the fresh
   * anchor would bless the shortened ledger — which is precisely the re-link the original defect describes.
   * So the new height is only signed when the ledger still EXTENDS the standing commitment. When it does
   * not, the old commitment is left exactly where it is and `verifyChain` keeps reporting the break.
   *
   * The append itself is never refused: an audit store that stopped recording under tamper would convert
   * tamper-EVIDENCE into a denial of service, and the new entries are themselves evidence.
   */
  private async commitHeight(entries: readonly OmegaAuditLogEntry[]): Promise<void> {
    if (this.signingKey === undefined) {
      return;
    }
    const onDisk = await readAuditChainAnchor(this.filePath, this.signingKey);
    if (onDisk.kind === "invalid") {
      return; // A forged or corrupt anchor is evidence. Overwriting it would destroy the evidence.
    }
    const standing = tallestAnchor(this.committedHeight, onDisk.kind === "verified" ? onDisk.anchor : undefined);
    if (standing !== undefined && !auditChainExtendsAnchor(entries, standing)) {
      return;
    }
    const head = entries[entries.length - 1];
    this.committedHeight = await writtenAnchor(this.filePath, this.signingKey, {
      length: entries.length,
      headHash: head?.hash ?? null,
      headEntryId: head?.entryId ?? ""
    });
  }

  /** Writes the ledger with `entry` added. After a full read the whole text is made anew, else only that of the entry. */
  private async append(before: HeldLedger, entry: OmegaAuditLogEntry): Promise<HeldLedger> {
    const alone = ledgerText([entry]);
    // Read back from the text, so the entry in memory is what the file says and shares nothing with the caller's objects.
    const entries = [...before.entries, ...(JSON.parse(alone) as OmegaAuditLogPayload).entries];
    if (before.written === undefined) {
      const text = ledgerText(entries);
      const bytes = Buffer.from(text, "utf8");
      const identity = await this.flush(bytes);
      return identity === undefined ? { entries } : { entries, written: { bytes, size: bytes.length, characters: text.length, identity } };
    }
    const added = `,${alone.slice(LEDGER_START.length)}`;
    const position = before.written.size - LEDGER_END.length;
    const size = position + Buffer.byteLength(added, "utf8");
    const characters = before.written.characters - LEDGER_END.length + added.length;
    if (characters > constants.MAX_STRING_LENGTH) {
      throw new RangeError(
        `The audit ledger ${this.filePath} is full: with this entry it could no longer be read, so the entry was not recorded. ` +
        "Stop all writers, move the ledger and its .anchor file to an archive together, then start them again: a new ledger begins."
      );
    }
    let bytes = before.written.bytes;
    if (size > bytes.length) {
      bytes = Buffer.allocUnsafeSlow(Math.ceil(size * 1.25));
      before.written.bytes.copy(bytes, 0, 0, position);
    }
    bytes.write(added, position, "utf8");
    const identity = await this.flush(bytes.subarray(0, size));
    return identity === undefined ? { entries } : { entries, written: { bytes, size, characters, identity } };
  }

  /** Replaces the file in one step and returns how to recognize it as the one this store wrote. */
  private async flush(bytes: Buffer): Promise<FileIdentity | undefined> {
    const dir = path.dirname(this.filePath);
    await mkdir(dir, { recursive: true });
    // The file lock covers this temp file through rename/fsync and the subsequent anchor commit.
    // The instance counter keeps successive flushes distinct; other instances cannot flush concurrently.
    const tmpPath = `${this.filePath}.${process.pid}.${this.flushSeq += 1}.tmp`;
    // DURABILITY: fsync the temp file before rename so an audit entry that `record()` acknowledged survives a
    // crash (non-repudiation must not lose acknowledged decisions). Then fsync the DIRECTORY so the rename itself
    // is durable — otherwise the file's bytes are on disk but the directory entry pointing at them may not be.
    const fh = await open(tmpPath, "w");
    try {
      await fh.writeFile(bytes);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await rename(tmpPath, this.filePath);
    await syncDirectory(dir).catch(unlessNotPermitted); // the entry is in the ledger by now: see there
    // After the rename, which changes the ctime. Should another file stand there by now, its content will tell.
    return stat(this.filePath, { bigint: true }).catch(() => undefined);
  }
}

/** Whether the first bytes of the file are `expected`. */
async function holdsExactly(file: FileHandle, expected: Buffer): Promise<boolean> {
  const part = Buffer.allocUnsafe(Math.min(COMPARED_AT_ONCE, expected.length));
  let at = 0;
  while (at < expected.length) {
    const { bytesRead } = await file.read(part, 0, Math.min(part.length, expected.length - at), at);
    if (bytesRead === 0 || expected.compare(part, 0, bytesRead, at, at + bytesRead) !== 0) return false;
    at += bytesRead;
  }
  return true;
}

/** A copy of parsed JSON. `structuredClone` takes ten times as long, which a caller that lists a long ledger would feel. */
function copyOf<T>(value: T): T {
  if (typeof value !== "object" || value === null) return value;
  if (Array.isArray(value)) return value.map((item: unknown) => copyOf(item)) as T;
  const copy = { ...value } as Record<string, unknown>;
  for (const name of Object.keys(copy)) {
    const held = copy[name];
    if (typeof held === "object" && held !== null) copy[name] = copyOf(held);
  }
  return copy as T;
}

function isOmegaAuditLogEntry(value: unknown): value is OmegaAuditLogEntry {
  if (
    typeof value !== "object" ||
    value === null ||
    typeof (value as OmegaAuditLogEntry).entryId !== "string" ||
    typeof (value as OmegaAuditLogEntry).recordedAt !== "string" ||
    typeof (value as OmegaAuditLogEntry).authorization !== "object" ||
    (value as OmegaAuditLogEntry).authorization === null
  ) {
    return false;
  }
  // Chain fields: present on entries written by this version; absent on legacy entries.
  // Both cases are structurally valid for the store — verifyOmegaAuditLogChain handles the distinction.
  // `anchored` is deliberately NOT validated here: a corrupted marker must reach the verifier as a hash
  // mismatch that names the entry, not be filtered out into a silent shortening of the ledger.
  const v = value as Partial<OmegaAuditLogEntry>;
  if (v.hash !== undefined && typeof v.hash !== "string") return false;
  if (v.previousHash !== undefined && v.previousHash !== null && typeof v.previousHash !== "string") return false;
  return true;
}

/** The taller of two commitments, so a deleted sidecar cannot lower the bar this process will advance from. */
function tallestAnchor(a?: OmegaAuditChainAnchor, b?: OmegaAuditChainAnchor): OmegaAuditChainAnchor | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return b.length > a.length ? b : a;
}

function isMissingFileError(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: string }).code === "ENOENT";
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { parseJsonOfFile } from "@omega/memory/json-fault";

/**
 * For the sync of a folder after a rename. Windows, and some file systems that are mounted from it, refuse it with EPERM. The
 * file is written, synced and in its place by then, so the caller must not hear that nothing was saved: it would record the
 * decision a second time. Any other error is one.
 */
function unlessNotPermitted(error: unknown): void {
  if (typeof error !== "object" || error === null || (error as { code?: string }).code !== "EPERM") throw error;
}

/** Signs and writes the height. It counts as written, too, when only the sync of its folder was refused and the file holds it. */
async function writtenAnchor(
  filePath: string,
  key: Buffer,
  height: { readonly length: number; readonly headHash: string | null; readonly headEntryId: string }
): Promise<OmegaAuditChainAnchor> {
  try {
    return await writeAuditChainAnchor(filePath, key, height);
  } catch (error) {
    unlessNotPermitted(error);
    // The same code comes from a rename that was refused: then the old height still stands there, and that is a failure.
    const now = await readAuditChainAnchor(filePath, key);
    if (now.kind !== "verified" || now.anchor.length !== height.length || now.anchor.headHash !== height.headHash) throw error;
    return now.anchor;
  }
}
