import { randomUUID } from "node:crypto";
/**
 * @module telemetry/queue
 *
 * Bounded offline event queue in the Omega home directory: the files whose names start with
 * `telemetry-queue.json` (mode 0600). Enforces event count, total byte size, and age limits so disk
 * usage stays tightly bounded even on permanently air-gapped or offline machines.
 *
 * Commands that end together share it without a lock: each write makes a file of its own, a written file never
 * changes, and it is deleted only when its events were delivered or are in another file. So a process can die at any
 * moment, and every event is still in a file that the next command sends.
 */
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { ownField, regExpTest } from "../own-fields.js";
import { omegaHomeDirectory } from "./config.js";
import { cleanStoredCrash } from "./crash-scrub.js";
import {
  isTelemetryEventName,
  sanitizeTelemetryProperties,
  type TelemetryEventName,
  type TelemetryPrimitive,
} from "./schema.js";
import { TELEMETRY_UUID } from "./value-kinds.js";

export const MAX_TELEMETRY_QUEUE_EVENTS = 500;
export const MAX_TELEMETRY_QUEUE_BYTES = 256 * 1024;
export const MAX_TELEMETRY_EVENT_AGE_MS = 7 * 24 * 60 * 60 * 1_000;
/** More queue files than this are joined into one. */
export const MAX_TELEMETRY_QUEUE_FILES = 20;

export interface QueuedTelemetryEvent {
  /**
   * Random id made when the event is recorded and kept across resends, so PostHog drops the copies when a batch it
   * stored is sent again (its reply was late or lost). Absent on events an older version queued.
   */
  readonly uuid?: string;
  readonly event: TelemetryEventName;
  readonly distinct_id: string;
  readonly timestamp: string;
  readonly properties: Readonly<Record<string, TelemetryPrimitive | boolean>>;
}

/** The queue file of older versions. This version sends and deletes it, and gives its own files longer names. */
export function telemetryQueuePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(omegaHomeDirectory(env), "telemetry-queue.json");
}

/**
 * Follows `telemetry-queue.json` in the names of this version's files. Older versions name a queue this way while they
 * send it, and their background flusher also sends and deletes the ones a killed process left. So they still send these
 * files after a person goes back to one of them, but not under pid 1 (a container): there they start no flusher and read
 * only `telemetry-queue.json`. These files then wait, within the age limit, for a command of this version. An older
 * `omega telemetry off` deletes them everywhere.
 */
const QUEUE_FILE_MARKER = ".sending.";
/** The same for a file still being written, which is not a queue file yet, so that nobody takes it half written. */
const UNFINISHED_FILE_MARKER = ".tmp.";
let filesWritten = 0;

/** A name no other write uses. The names sort in the order the files were written. */
function newQueueFilePath(env: NodeJS.ProcessEnv): string {
  filesWritten += 1;
  const count = String(filesWritten).padStart(6, "0");
  return `${telemetryQueuePath(env)}${QUEUE_FILE_MARKER}${Date.now()}.${count}.${randomUUID()}`;
}

function queueFiles(env: NodeJS.ProcessEnv): string[] {
  return filesNamed(env, QUEUE_FILE_MARKER);
}

/** The queue file of older versions, and the files whose names go on with `marker` after it. */
function filesNamed(env: NodeJS.ProcessEnv, marker: string): string[] {
  const shared = telemetryQueuePath(env);
  const name = path.basename(shared);
  try {
    return readdirSync(path.dirname(shared))
      .filter((entry) => entry === name || entry.startsWith(`${name}${marker}`))
      .sort()
      .map((entry) => path.join(path.dirname(shared), entry));
  } catch {
    return [];
  }
}

/**
 * Give the queue file of an older version, which may still add to it, a name of its own. Then write it again without
 * the texts that version kept and this one does not.
 */
function takeOverOlderQueueFile(env: NodeJS.ProcessEnv, nowMs: number): void {
  const taken = newQueueFilePath(env);
  try {
    renameSync(telemetryQueuePath(env), taken);
  } catch {
    return; // there is none
  }
  const events = readQueueFile(taken);
  if (events !== undefined && saveTelemetryQueue(events, env, nowMs)) deleteTelemetryQueueFiles([taken]);
}

/** The queue files that never change again. */
function finishedQueueFiles(env: NodeJS.ProcessEnv, nowMs: number): string[] {
  takeOverOlderQueueFile(env, nowMs);
  const shared = telemetryQueuePath(env);
  return queueFiles(env).filter((file) => file !== shared);
}

/** Drop events over the age limit, then the oldest ones over the count and size limits. Returns oldest first. */
function pruneEvents(
  events: readonly QueuedTelemetryEvent[],
  nowMs: number,
): QueuedTelemetryEvent[] {
  const cutoff = nowMs - MAX_TELEMETRY_EVENT_AGE_MS;
  const fresh = events
    .filter((item) => {
      const ts = Date.parse(item.timestamp);
      return Number.isFinite(ts) && ts >= cutoff;
    })
    .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  let kept =
    fresh.length > MAX_TELEMETRY_QUEUE_EVENTS
      ? fresh.slice(fresh.length - MAX_TELEMETRY_QUEUE_EVENTS)
      : [...fresh];
  while (
    kept.length > 0 &&
    Buffer.byteLength(JSON.stringify(kept), "utf8") > MAX_TELEMETRY_QUEUE_BYTES
  ) {
    kept = kept.slice(Math.max(1, Math.floor(kept.length / 4)));
  }
  return kept;
}

/**
 * A queue entry rebuilt from what may be sent. Another version of Omega may have written it, under other rules, so its
 * properties pass today's check again. Undefined when it is not an event.
 */
function checkedQueueEntry(entry: unknown): QueuedTelemetryEvent | undefined {
  if (entry === null || typeof entry !== "object") return undefined;
  const record = entry as Record<string, unknown>;
  const uuid = ownField(record, "uuid");
  const event = ownField(record, "event");
  const distinctId = ownField(record, "distinct_id");
  const timestamp = ownField(record, "timestamp");
  const properties = ownField(record, "properties");
  if (!isTelemetryEventName(event)) return undefined;
  if (typeof distinctId !== "string" || !regExpTest(TELEMETRY_UUID, distinctId)) return undefined;
  const held =
    properties !== null && typeof properties === "object"
      ? (properties as Record<string, unknown>)
      : {};
  const isCrash = event === "cli_crash" || event === "tui_crash";
  const at = typeof timestamp === "string" ? Date.parse(timestamp) : Number.NaN;
  if (!Number.isFinite(at)) return undefined;
  return {
    ...(typeof uuid === "string" && regExpTest(TELEMETRY_UUID, uuid) ? { uuid } : {}),
    event,
    distinct_id: distinctId,
    timestamp: new Date(at).toISOString(),
    properties: {
      ...sanitizeTelemetryProperties(event, isCrash ? cleanStoredCrash(held) : held),
      $process_person_profile: false,
    },
  };
}

/** The events in one queue file. Undefined when it cannot be read (gone, or no permission): it must not be deleted. */
function readQueueFile(filePath: string): QueuedTelemetryEvent[] | undefined {
  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed)) return [];
    const valid: QueuedTelemetryEvent[] = [];
    for (const entry of parsed) {
      const event = checkedQueueEntry(entry);
      if (event !== undefined) valid.push(event);
    }
    return valid;
  } catch {
    return [];
  }
}

/**
 * Equal for two copies of one record, whose id was made for that record alone. An event without an id (queued by an
 * older version) has no key and never counts as a copy: two commands can record events that look the same.
 */
function recordKey(item: QueuedTelemetryEvent): string | undefined {
  if (typeof item.uuid !== "string") return undefined;
  return `${item.uuid}:${item.event}:${item.timestamp}:${item.distinct_id}`;
}

/** The events that are not a copy of one with these keys. */
function withoutCopies(
  events: readonly QueuedTelemetryEvent[],
  keys: ReadonlySet<string | undefined>,
): QueuedTelemetryEvent[] {
  return events.filter((item) => {
    const key = recordKey(item);
    return key === undefined || !keys.has(key);
  });
}

/** Queue files that could be read, and their events within the limits, oldest first and each record once. */
export interface TakenTelemetryQueue {
  readonly files: readonly string[];
  readonly events: readonly QueuedTelemetryEvent[];
}

function readQueueFiles(files: readonly string[], nowMs: number): TakenTelemetryQueue {
  const read: string[] = [];
  const events: QueuedTelemetryEvent[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    const items = readQueueFile(file);
    if (items === undefined) continue;
    read.push(file);
    for (const item of items) {
      const key = recordKey(item);
      if (key !== undefined) {
        if (seen.has(key)) continue;
        seen.add(key);
      }
      events.push(item);
    }
  }
  return { files: read, events: pruneEvents(events, nowMs) };
}

/** Whether any queue file is on disk. */
export function hasTelemetryQueue(env: NodeJS.ProcessEnv = process.env): boolean {
  return queueFiles(env).length > 0;
}

/** Every event waiting on disk, oldest first. */
export function loadTelemetryQueue(
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now(),
): QueuedTelemetryEvent[] {
  return [...readQueueFiles(queueFiles(env), nowMs).events];
}

/** Write events to a new queue file. False when that failed. */
export function saveTelemetryQueue(
  events: readonly QueuedTelemetryEvent[],
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now(),
): boolean {
  const pruned = pruneEvents(events, nowMs);
  if (pruned.length === 0) return true;
  const shared = telemetryQueuePath(env);
  const tmpPath = `${shared}${UNFINISHED_FILE_MARKER}${process.pid}.${randomUUID()}`;
  try {
    mkdirSync(path.dirname(shared), { recursive: true, mode: 0o700 });
    writeFileSync(tmpPath, JSON.stringify(pruned), { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(tmpPath, 0o600);
    } catch {
      // ignore on platforms without POSIX chmod
    }
    renameSync(tmpPath, newQueueFilePath(env));
    return true;
  } catch {
    // Queue I/O errors must never affect CLI stability.
    deleteTelemetryQueueFiles([tmpPath]);
    return false;
  }
}

/** Add events to the disk queue, skipping any already there (a crash is persisted before it is buffered). */
export function appendToTelemetryQueue(
  events: readonly QueuedTelemetryEvent[],
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now(),
): void {
  if (events.length === 0) return;
  takeOverOlderQueueFile(env, nowMs);
  const queued = new Set(loadTelemetryQueue(env, nowMs).map(recordKey));
  saveTelemetryQueue(withoutCopies(events, queued), env, nowMs);
}

/** The queue, to send or to join. The files stay until {@link deleteTelemetryQueueFiles}. */
export function takeTelemetryQueue(
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now(),
): TakenTelemetryQueue {
  return readQueueFiles(finishedQueueFiles(env, nowMs), nowMs);
}

/** Delete queue files whose events were delivered or saved again. False when one could not be deleted. */
export function deleteTelemetryQueueFiles(files: readonly string[]): boolean {
  let deleted = true;
  for (const file of files) {
    try {
      rmSync(file, { force: true });
    } catch {
      deleted = false;
    }
  }
  return deleted;
}

/**
 * Drop delivered events (a crash is persisted when it is captured) from the disk queue. A file that also holds other
 * events stays: what was delivered goes out again with them, under the same id.
 */
export function removeFromTelemetryQueue(
  events: readonly QueuedTelemetryEvent[],
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now(),
): void {
  if (events.length === 0) return;
  const sent = new Set(events.map(recordKey));
  deleteTelemetryQueueFiles(
    finishedQueueFiles(env, nowMs).filter((file) => {
      const items = readQueueFile(file) ?? [];
      return items.length > 0 && withoutCopies(items, sent).length === 0;
    }),
  );
}

/** Whether the queue files are too many, or together over the size limit, and should be joined. */
export function telemetryQueueNeedsJoin(env: NodeJS.ProcessEnv = process.env): boolean {
  const files = queueFiles(env);
  let bytes = 0;
  for (const file of files) {
    try {
      bytes += statSync(file).size;
    } catch {
      // delivered meanwhile
    }
  }
  return files.length > MAX_TELEMETRY_QUEUE_FILES || bytes > MAX_TELEMETRY_QUEUE_BYTES;
}

/**
 * Join the queue files into one that keeps the limits and holds only what may be sent, which a file an older version
 * renamed may not. For the holder of the flusher lock only.
 */
export function joinTelemetryQueue(
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now(),
): void {
  const { files, events } = takeTelemetryQueue(env, nowMs);
  if (saveTelemetryQueue(events, env, nowMs)) deleteTelemetryQueueFiles(files);
}

/** Delete every queued event (`omega telemetry off`): also a batch being sent, and what a killed write left. */
export function clearTelemetryQueue(env: NodeJS.ProcessEnv = process.env): void {
  deleteTelemetryQueueFiles([...queueFiles(env), ...filesNamed(env, UNFINISHED_FILE_MARKER)]);
}
