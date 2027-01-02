/**
 * @module verified-candidate-checkpoint
 *
 * Keeps the best verified version of one artifact on disk, so that a loop which goes on after it has a working result cannot
 * lose it.
 *
 * An agent that optimizes a file often has a version that passes its check early on. A later turn then breaks the file, or
 * the run's time ends in the middle of an edit, and what is left is worse than what was already verified. A
 * {@link VerifiedCandidateCheckpoint} is a small, optional helper for whoever runs such a loop: `save` a version when its
 * check has passed, and `restore` it when the final state is worse or unknown.
 *
 * - **Atomic.** The artifact is written first, under its SHA-256, and only then the record that names it. A process that is
 *   killed at any point leaves the version before or the new one, whole.
 * - **Checked.** `load` compares size and SHA-256 with the record. When the newest version is damaged or missing, it gives
 *   the one before it and says so.
 * - **Never backwards.** A version with a lower score does not replace a better one, and the sequence number and the time of
 *   the kept record only grow.
 * - **Shared.** Saves from several processes take a file lock. `load` and `restore` take none, so a lock that a killed
 *   process left cannot hold up a recovery.
 *
 * It knows nothing about what the artifact is, how it was checked or what a score means.
 */
import { createHash } from "node:crypto";
import { chmodSync, constants } from "node:fs";
import { mkdir, open, readdir, readFile, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { withFileLock } from "./file-lock.js";
import { writeBytesAtomicSync } from "./harness-os/runtime/persistence.js";
import { ownField } from "./own-fields.js";
import type { JsonObject } from "./types.js";

/** The format of a checkpoint record; a record of another format is not read. */
export const OMEGA_VERIFIED_CANDIDATE_PROTOCOL = "omega-verified-candidate/v1" as const;

/** The result of the check a candidate went through. */
export interface VerifiedCandidateVerification {
  /** Whether the check passed. A candidate whose check did not pass is not saved. */
  readonly passed: boolean;
  /** What checked it, for the reader of the record: a command, or the name of a test suite. */
  readonly check: string;
  /** How good it is, higher being better, when the check measures that. */
  readonly score?: number;
  /** Anything else worth keeping with the record. */
  readonly details?: JsonObject;
}

/** What is known about a kept candidate. */
export interface VerifiedCandidateRecord {
  readonly protocol: typeof OMEGA_VERIFIED_CANDIDATE_PROTOCOL;
  /** The checkpoint's name. */
  readonly name: string;
  /** 1 for the first candidate kept; each one kept after it has the next number. */
  readonly sequence: number;
  /** SHA-256 of the artifact, in hex. */
  readonly sha256: string;
  readonly bytes: number;
  /** The permission bits of the file it was saved from; absent when it was saved from memory. */
  readonly mode?: number;
  /** When it was kept (epoch milliseconds); never before the record it replaced. */
  readonly verifiedAtMs: number;
  readonly verification: Omit<VerifiedCandidateVerification, "passed">;
}

/** The artifact to save: a file, or its content. */
export type VerifiedCandidateSource =
  { readonly path: string } | { readonly content: string | Uint8Array };

/** What {@link VerifiedCandidateCheckpoint.save} did. */
export type VerifiedCandidateSaveResult =
  | { readonly saved: true; readonly record: VerifiedCandidateRecord }
  /** `not_verified`: its check did not pass. `not_better`: the kept one, in `record`, is better. */
  | {
      readonly saved: false;
      readonly reason: "not_verified" | "not_better";
      readonly record?: VerifiedCandidateRecord;
    };

/** What {@link VerifiedCandidateCheckpoint.load} found. */
export type VerifiedCandidateLoadResult =
  | { readonly status: "ok"; readonly record: VerifiedCandidateRecord; readonly content: Buffer }
  /** The newest candidate is damaged or gone, as `problem` says; this is the one kept before it. */
  | {
      readonly status: "recovered";
      readonly record: VerifiedCandidateRecord;
      readonly content: Buffer;
      readonly problem: string;
    }
  /** No candidate was saved. */
  | { readonly status: "missing" }
  /** Candidates were saved, but none can be read back whole. */
  | { readonly status: "corrupt"; readonly problem: string };

/** What {@link VerifiedCandidateCheckpoint.restore} did. */
export type VerifiedCandidateRestoreResult =
  | {
      readonly restored: true;
      readonly status: "ok" | "recovered";
      readonly record: VerifiedCandidateRecord;
      readonly problem?: string;
    }
  /** The file already holds the kept candidate; it was not touched. */
  | {
      readonly restored: false;
      readonly status: "unchanged";
      readonly record: VerifiedCandidateRecord;
    }
  /** There is nothing to restore; the file was not touched. */
  | { readonly restored: false; readonly status: "missing" | "corrupt"; readonly problem?: string };

/** Where a {@link VerifiedCandidateCheckpoint} keeps its files, and which candidate wins. */
export interface VerifiedCandidateCheckpointOptions {
  /** The run's state directory. The checkpoint keeps its files in `verified-candidates/<name>` below it, created on the first save. */
  readonly stateDir: string;
  /** Tells several artifacts of one run apart: letters, digits, `.`, `_` and `-`. @default "candidate" */
  readonly name?: string;
  /**
   * Whether `next` replaces `kept`. By default it does unless its score is lower, or it has no score and the kept one has.
   */
  readonly isBetter?: (
    next: VerifiedCandidateVerification,
    kept: VerifiedCandidateRecord,
  ) => boolean;
  /** The largest artifact accepted, in bytes. @default 67108864 */
  readonly maxBytes?: number;
  /** Clock seam for tests. */
  readonly now?: () => number;
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const SHA256 = /^[0-9a-f]{64}$/u;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const MAX_RECORD_CHARS = 256 * 1024;

/** See the module comment. */
export class VerifiedCandidateCheckpoint {
  /** Where this checkpoint keeps its files. */
  readonly directory: string;
  private readonly name: string;
  private readonly maxBytes: number;
  private readonly isBetter: (
    next: VerifiedCandidateVerification,
    kept: VerifiedCandidateRecord,
  ) => boolean;
  private readonly now: () => number;

  /** @throws TypeError - For an empty `stateDir`, a `name` with other characters, or a `maxBytes` that is not a positive integer. */
  constructor(options: VerifiedCandidateCheckpointOptions) {
    if (typeof options.stateDir !== "string" || options.stateDir === "")
      throw new TypeError("VerifiedCandidateCheckpoint needs a stateDir.");
    this.name = options.name ?? "candidate";
    if (!NAME.test(this.name))
      throw new TypeError(
        "VerifiedCandidateCheckpoint name must start with a letter or a digit and hold only letters, digits, '.', '_' and '-'.",
      );
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    if (!Number.isSafeInteger(this.maxBytes) || this.maxBytes <= 0)
      throw new TypeError("VerifiedCandidateCheckpoint maxBytes must be a positive integer.");
    this.directory = path.resolve(options.stateDir, "verified-candidates", this.name);
    this.isBetter = options.isBetter ?? notWorse;
    this.now = options.now ?? Date.now;
  }

  /**
   * Keeps `candidate` when its check passed and it is not worse than the kept one. The file is read once, before the lock.
   *
   * @throws Error - When the file cannot be read, is not a regular file or is larger than `maxBytes`, or the state directory
   *   cannot be written. What was kept before stays as it is.
   */
  async save(
    candidate: VerifiedCandidateSource,
    verification: VerifiedCandidateVerification,
  ): Promise<VerifiedCandidateSaveResult> {
    if (verification.passed !== true) return { saved: false, reason: "not_verified" };
    if (typeof verification.check !== "string")
      throw new TypeError("verification.check must be a string.");
    if (verification.score !== undefined && !Number.isFinite(verification.score))
      throw new RangeError("verification.score must be a finite number.");
    const { content, mode } = await this.bytesOf(candidate);
    const sha256 = sha256Of(content);
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    return withFileLock(path.join(this.directory, ".lock"), async () => {
      const before = await this.load();
      const kept = "record" in before ? before.record : undefined;
      if (kept !== undefined && !this.isBetter(verification, kept))
        return { saved: false, reason: "not_better", record: kept };
      // Also the number and the time of a record whose artifact is damaged, so that neither ever goes back.
      const known = (
        await Promise.all([this.readRecord("current"), this.readRecord("previous")])
      ).flatMap((read) => ("record" in read ? [read.record] : []));
      const record: VerifiedCandidateRecord = {
        protocol: OMEGA_VERIFIED_CANDIDATE_PROTOCOL,
        name: this.name,
        sequence: Math.max(0, ...known.map((entry) => entry.sequence)) + 1,
        sha256,
        bytes: content.byteLength,
        ...(mode !== undefined ? { mode } : {}),
        verifiedAtMs: Math.max(this.now(), ...known.map((entry) => entry.verifiedAtMs)),
        verification: {
          check: verification.check,
          ...(verification.score !== undefined ? { score: verification.score } : {}),
          ...(verification.details !== undefined ? { details: verification.details } : {}),
        },
      };
      const text = `${JSON.stringify(record, null, 2)}\n`;
      if (text.length > MAX_RECORD_CHARS)
        throw new RangeError("verification.details is too large for a checkpoint record.");
      writeBytesAtomicSync(this.artifactPath(sha256), content, { durable: true });
      // A damaged record must not push out the good one before it.
      writeBytesAtomicSync(this.recordPath("current"), Buffer.from(text, "utf8"), {
        durable: true,
        ...(before.status === "ok" ? { keepPreviousAs: this.recordPath("previous") } : {}),
      });
      await this.prune();
      return { saved: true, record };
    });
  }

  /** The kept candidate, compared with its record, or what is wrong with it. Never throws for a missing or damaged file. */
  async load(): Promise<VerifiedCandidateLoadResult> {
    for (let attempt = 0; ; attempt += 1) {
      const current = await this.readRecord("current");
      const newest = "record" in current ? await this.readArtifact(current.record) : current;
      if ("content" in newest && "record" in current)
        return { status: "ok", record: current.record, content: newest.content };
      // Another process may have kept a newer candidate, and removed this one, since the record was read.
      const again = await this.readRecord("current");
      if (
        attempt < 3 &&
        "record" in again &&
        (!("record" in current) || again.record.sequence !== current.record.sequence)
      )
        continue;
      const problem = "problem" in newest ? newest.problem : "the record is missing";
      const previous = await this.readRecord("previous");
      if ("record" in previous) {
        const older = await this.readArtifact(previous.record);
        if ("content" in older)
          return { status: "recovered", record: previous.record, content: older.content, problem };
      }
      return "absent" in current && "absent" in previous
        ? { status: "missing" }
        : { status: "corrupt", problem };
    }
  }

  /** The kept candidate's record, or undefined when there is none that can be read back whole. */
  async record(): Promise<VerifiedCandidateRecord | undefined> {
    const kept = await this.load();
    return "record" in kept ? kept.record : undefined;
  }

  /** Whether the file at `target` holds exactly the kept candidate. False when either cannot be read. */
  async matches(target: string): Promise<boolean> {
    const record = await this.record();
    return record !== undefined && (await this.holds(target, record));
  }

  /**
   * Puts the kept candidate at `target`, in one step: a reader sees the old file or the whole new one. A link is followed,
   * and the file it points to is replaced. A file that already holds the candidate is not touched.
   *
   * @throws Error - When `target` cannot be written.
   */
  async restore(target: string): Promise<VerifiedCandidateRestoreResult> {
    const kept = await this.load();
    if (kept.status === "missing") return { restored: false, status: "missing" };
    if (kept.status === "corrupt")
      return { restored: false, status: "corrupt", problem: kept.problem };
    const file = await realpath(target).catch(() => path.resolve(target));
    if (await this.holds(file, kept.record))
      return { restored: false, status: "unchanged", record: kept.record };
    const mode = kept.record.mode ?? (await modeOf(file)) ?? 0o644;
    writeBytesAtomicSync(file, kept.content, { durable: true });
    chmodSync(file, mode);
    return {
      restored: true,
      status: kept.status,
      record: kept.record,
      ...(kept.status === "recovered" ? { problem: kept.problem } : {}),
    };
  }

  /** Removes every candidate of this checkpoint. */
  async clear(): Promise<void> {
    await rm(this.directory, { recursive: true, force: true });
  }

  private recordPath(which: "current" | "previous"): string {
    return path.join(this.directory, `${which}.json`);
  }

  private artifactPath(sha256: string): string {
    return path.join(this.directory, `${sha256}.bin`);
  }

  private async bytesOf(
    candidate: VerifiedCandidateSource,
  ): Promise<{ readonly content: Buffer; readonly mode?: number }> {
    if ("path" in candidate) return readRegularFile(candidate.path, this.maxBytes);
    const content =
      typeof candidate.content === "string"
        ? Buffer.from(candidate.content, "utf8")
        : Buffer.from(candidate.content);
    if (content.byteLength > this.maxBytes)
      throw new RangeError(
        `The candidate has ${content.byteLength} bytes, more than the ${this.maxBytes} this checkpoint takes.`,
      );
    return { content };
  }

  private async holds(target: string, record: VerifiedCandidateRecord): Promise<boolean> {
    try {
      const { content } = await readRegularFile(target, record.bytes);
      return content.byteLength === record.bytes && sha256Of(content) === record.sha256;
    } catch {
      return false;
    }
  }

  private async readRecord(
    which: "current" | "previous",
  ): Promise<
    | { readonly record: VerifiedCandidateRecord }
    | { readonly problem: string }
    | { readonly absent: true }
  > {
    let text: string;
    try {
      text = await readFile(this.recordPath(which), "utf8");
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT"
        ? { absent: true }
        : {
            problem: `the record cannot be read (${(error as NodeJS.ErrnoException).code ?? "unknown"})`,
          };
    }
    const record = parseRecord(text, this.name);
    return record === undefined ? { problem: "the record is damaged" } : { record };
  }

  private async readArtifact(
    record: VerifiedCandidateRecord,
  ): Promise<{ readonly content: Buffer } | { readonly problem: string }> {
    let content: Buffer;
    try {
      ({ content } = await readRegularFile(this.artifactPath(record.sha256), record.bytes));
    } catch (error) {
      return {
        problem:
          (error as NodeJS.ErrnoException).code === "ENOENT"
            ? "the artifact is missing"
            : "the artifact cannot be read, or its size is wrong",
      };
    }
    if (content.byteLength !== record.bytes || sha256Of(content) !== record.sha256)
      return { problem: "the artifact does not match its SHA-256" };
    return { content };
  }

  /** Removes artifacts that neither record names. Only tidying: a failure leaves them for the next save. */
  private async prune(): Promise<void> {
    const named = new Set<string>();
    for (const which of ["current", "previous"] as const) {
      const read = await this.readRecord(which);
      if ("record" in read) named.add(`${read.record.sha256}.bin`);
    }
    for (const entry of await readdir(this.directory).catch(() => [])) {
      if (entry.endsWith(".bin") && !named.has(entry))
        await rm(path.join(this.directory, entry), { force: true }).catch(() => undefined);
    }
  }
}

function notWorse(next: VerifiedCandidateVerification, kept: VerifiedCandidateRecord): boolean {
  const best = kept.verification.score;
  return best === undefined || (next.score !== undefined && next.score >= best);
}

function sha256Of(content: Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

/** Reads a regular file of at most `maxBytes`, through one descriptor. A pipe or a device is refused and never waited for. */
async function readRegularFile(
  file: string,
  maxBytes: number,
): Promise<{ readonly content: Buffer; readonly mode: number }> {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`${file} is not a regular file.`);
    if (info.size > maxBytes)
      throw new RangeError(`${file} has ${info.size} bytes, more than the ${maxBytes} allowed.`);
    const content = await handle.readFile();
    if (content.byteLength > maxBytes)
      throw new RangeError(`${file} grew past the ${maxBytes} bytes allowed while it was read.`);
    return { content, mode: info.mode & 0o777 };
  } finally {
    await handle.close();
  }
}

/** The permission bits of a file that is there, or undefined. */
async function modeOf(file: string): Promise<number | undefined> {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)).catch(
    () => undefined,
  );
  try {
    return handle === undefined ? undefined : (await handle.stat()).mode & 0o777;
  } finally {
    await handle?.close();
  }
}

/** The record a file holds, or undefined when it is not a whole record of this checkpoint. */
function parseRecord(text: string, name: string): VerifiedCandidateRecord | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  const isObject = (entry: unknown): entry is object =>
    entry !== null && typeof entry === "object" && !Array.isArray(entry);
  if (!isObject(value)) return undefined;
  const natural = (key: string, least: number): number | undefined => {
    const field = ownField(value, key);
    return typeof field === "number" && Number.isSafeInteger(field) && field >= least
      ? field
      : undefined;
  };
  const sha256 = ownField(value, "sha256");
  const [sequence, bytes, verifiedAtMs, mode] = [
    natural("sequence", 1),
    natural("bytes", 0),
    natural("verifiedAtMs", 0),
    natural("mode", 0),
  ];
  const verification = ownField(value, "verification");
  if (!isObject(verification)) return undefined;
  const check = ownField(verification, "check");
  const score = ownField(verification, "score");
  const details = ownField(verification, "details");
  if (
    ownField(value, "protocol") !== OMEGA_VERIFIED_CANDIDATE_PROTOCOL ||
    ownField(value, "name") !== name ||
    typeof sha256 !== "string" ||
    !SHA256.test(sha256) ||
    sequence === undefined ||
    bytes === undefined ||
    verifiedAtMs === undefined ||
    typeof check !== "string" ||
    (score !== undefined && (typeof score !== "number" || !Number.isFinite(score)))
  )
    return undefined;
  return {
    protocol: OMEGA_VERIFIED_CANDIDATE_PROTOCOL,
    name,
    sequence,
    sha256,
    bytes,
    ...(mode !== undefined ? { mode } : {}),
    verifiedAtMs,
    verification: {
      check,
      ...(typeof score === "number" ? { score } : {}),
      ...(isObject(details) ? { details: details as JsonObject } : {}),
    },
  };
}
