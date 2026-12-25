/**
 * `repairMemoryEventLog`: the non-destructive repair for an event log whose load verification failed.
 *
 * It finds the last event whose chain link and anchor both verify, then makes the log end there. Nothing is deleted:
 * a file log is copied whole to `<file>.pre-repair-<timestamp>` first (and its anchor beside it), and a SQLite or
 * Postgres store moves the rows after that event to a `*_quarantine` table in the same transaction that rewrites the
 * anchor. One record naming the dropped sequence range and the backup goes to `<file>.repairs.jsonl` (files) or the
 * `*_repairs` table (stores). A healthy log is left exactly as it is; `dryRun` only reports.
 */

import { copyFileSync, constants, existsSync, rmSync } from "node:fs";
import path from "node:path";
import type { HeldStoreDirectory, StoreDirectoryPin } from "../store-file-write.js";

import { anchorFilePath, anchorFor, readAnchorFile, verifyAgainstAnchor, writeAnchorFile, type MemoryEventLogAnchor } from "./anchor.js";
import { fail } from "./errors.js";
import type { MemoryEventStore } from "./event-log.js";
import { computeEventHash, verifyChainLinks, type MemoryChainLink, type MemoryChainVerification } from "./hash-chain.js";
import { appendEventLogRepairSync, eventLogStateSync, holdEventLogDirectorySync, hydrateMemoryLog, pinEventLogDirectory, replaceEventLogFileSync } from "./persistence.js";
import type { MemoryEvent } from "./types.js";
import { createId, nowIso } from "../internal/id.js";
import { ownField } from "../internal/own-fields.js";

/** Options for {@link repairMemoryEventLog}. Pass exactly one of `filePath` and `eventStore`. */
export interface MemoryEventLogRepairOptions {
  /** The JSONL log to repair. */
  readonly filePath?: string;
  /** The SQLite or Postgres store to repair. It must support `repair` (the built-in stores do). */
  readonly eventStore?: MemoryEventStore;
  /** Report what a repair would do and change nothing. @default false */
  readonly dryRun?: boolean;
  /** A clock returning an ISO-8601 timestamp. Defaults to the system clock. */
  readonly now?: () => string;
  /** Check the anchor too, and rewrite it. Pass `false` for a log opened with `anchor: false`. @default true */
  readonly anchor?: boolean;
  /** Called with the rewritten anchor, as `anchorSink` is on append. A throw never fails the repair. */
  readonly anchorSink?: (anchor: MemoryEventLogAnchor) => void;
  /** Flush the rewritten file and anchor to disk. @default true */
  readonly fsync?: boolean;
}

/** What {@link repairMemoryEventLog} found and did. */
export interface MemoryEventLogRepairResult {
  /** `healthy`: nothing to do. `repaired`: the log was cut back and the anchor rewritten. `would_repair`: a dry run found a repair. */
  readonly status: "healthy" | "repaired" | "would_repair";
  readonly dryRun: boolean;
  /** The chain and anchor verification before the repair. */
  readonly before: MemoryChainVerification;
  /** The verification after the repair, when one was made. */
  readonly after?: MemoryChainVerification;
  /** `seq` of the last event kept, or `-1` when none is. */
  readonly keptThroughSeq: number;
  /** The events the log no longer holds; they stay in the backup or the quarantine table. */
  readonly dropped: { readonly events: number; readonly fromSeq?: number; readonly toSeq?: number };
  /** The full copy of the file made before the repair (files only). */
  readonly backupPath?: string;
  /** The copy of the anchor file made before the repair, when there was one (files only). */
  readonly anchorBackupPath?: string;
  /** The table the dropped rows moved to (stores only). */
  readonly quarantineTable?: string;
}

/** The record a repair leaves in `<file>.repairs.jsonl` or the store's `*_repairs` table. */
export interface MemoryEventLogChainRepairRecord {
  readonly kind: "chain_truncated";
  readonly at: string;
  readonly reason?: string;
  readonly brokenAtSeq?: number;
  readonly keptThroughSeq: number;
  readonly droppedEvents: number;
  readonly droppedFromSeq?: number;
  readonly droppedToSeq?: number;
  readonly droppedBytes?: number;
  readonly backupPath?: string;
  readonly anchorBackupPath?: string;
  readonly previousAnchor?: MemoryEventLogAnchor | null;
}

/** What a repair keeps of an event while it reads a log: the content itself, which can be larger than the memory of the process, is let go line by line. */
interface Link extends MemoryChainLink {
  /** The hash of its content, or the event itself when that can not be hashed: the check then fails as it does for any reader, if it comes that far. */
  readonly content: string | MemoryEvent;
}

function linkOf(event: MemoryEvent): Link {
  const { id, seq, prevEventHash, eventHash } = event;
  let content: string | MemoryEvent = event;
  try { content = computeEventHash(event); } catch { /* kept */ }
  return { id, seq, prevEventHash, eventHash, content };
}

interface Plan {
  readonly before: MemoryChainVerification;
  readonly kept: readonly Link[];
  readonly dropped: readonly Link[];
  readonly previousAnchor: MemoryEventLogAnchor | null | undefined;
}

/**
 * Cut a log whose verification failed back to its last verified event, without deleting anything. See the module
 * comment. Throws `MEV_INVALID_PERSISTENCE` unless exactly one of `filePath` and `eventStore` is given.
 */
export function repairMemoryEventLog(options: MemoryEventLogRepairOptions): MemoryEventLogRepairResult {
  const filePath = ownField(options, "filePath");
  const eventStore = ownField(options, "eventStore");
  if ((filePath === undefined) === (eventStore === undefined)) {
    fail("MEV_INVALID_PERSISTENCE", "repairMemoryEventLog needs exactly one of filePath and eventStore.");
  }
  const clock = ownField(options, "now");
  const now = typeof clock === "function" ? (clock as () => string) : nowIso;
  const sink = ownField(options, "anchorSink");
  const run = {
    dryRun: ownField(options, "dryRun") === true,
    useAnchor: ownField(options, "anchor") !== false,
    doFsync: ownField(options, "fsync") !== false,
    now,
    sink: typeof sink === "function" ? (sink as (anchor: MemoryEventLogAnchor) => void) : undefined
  };
  return filePath !== undefined ? repairFile(filePath, run) : repairStore(eventStore as MemoryEventStore, run);
}

interface Run {
  readonly dryRun: boolean;
  readonly useAnchor: boolean;
  readonly doFsync: boolean;
  readonly now: () => string;
  readonly sink: ((anchor: MemoryEventLogAnchor) => void) | undefined;
}

/** The longest verified prefix of `events`: the chain first, then the anchor. */
function planRepair(events: readonly Link[], anchor: MemoryEventLogAnchor | null | undefined, useAnchor: boolean): Plan {
  const ordered = [...events].sort((a, b) => a.seq - b.seq);
  const chain = verifyChainLinks(ordered, ({ content }) => (typeof content === "string" ? content : computeEventHash(content)));
  const anchorResult = chain.ok && useAnchor ? verifyAgainstAnchor(ordered, anchor) : undefined;
  const before = anchorResult ?? chain;
  let kept = chain.ok ? ordered : ordered.slice(0, chain.checkedEvents);
  if (useAnchor && anchor !== undefined && anchor !== null) {
    const verdict = verifyAgainstAnchor(kept, anchor);
    if (verdict?.reason === "anchor_mismatch") {
      kept = kept.slice(0, anchor.seq); // the event at the anchored sequence is not the one the anchor recorded
    }
  }
  return { before, kept, dropped: ordered.slice(kept.length), previousAnchor: useAnchor ? anchor : undefined };
}

function describeDropped(plan: Plan): MemoryEventLogRepairResult["dropped"] {
  const first = plan.dropped[0], last = plan.dropped.at(-1); // in the order of `seq`
  return first === undefined || last === undefined ? { events: 0 } : { events: plan.dropped.length, fromSeq: first.seq, toSeq: last.seq };
}

function keptThrough(plan: Plan): number {
  return plan.kept.at(-1)?.seq ?? -1;
}

/** The events of the log at `at`, without their content. */
function readLinks(at: string, own?: StoreDirectoryPin): readonly Link[] {
  const links: Link[] = [];
  if (existsSync(at)) {
    hydrateMemoryLog(at, false, (event) => void links.push(linkOf(event)), () => links.length, true, own); // a link at the log name is refused before a byte is read or backed up
  }
  return links;
}

/** What a file log and its anchor verify to, and what a repair of them keeps. */
interface FileLog {
  readonly base: Pick<MemoryEventLogRepairResult, "dryRun" | "before" | "keptThroughSeq" | "dropped">;
  readonly keptIds: ReadonlySet<string>;
  readonly head: Link | undefined;
  readonly previousAnchor: MemoryEventLogAnchor | null | undefined;
}

/** Read a file log and its anchor. `at` is the log's path, or its name in a held directory. */
function readFileLog(at: string, filePath: string, run: Run, own?: StoreDirectoryPin): FileLog {
  const previousAnchor = run.useAnchor ? readAnchorFile(at) : undefined;
  if (!existsSync(at) && previousAnchor === undefined) {
    fail("MEV_INVALID_PERSISTENCE", `No memory event log at ${filePath}.`, { filePath });
  }
  const plan = planRepair(readLinks(at, own), previousAnchor, run.useAnchor);
  return {
    base: { dryRun: run.dryRun, before: plan.before, keptThroughSeq: keptThrough(plan), dropped: describeDropped(plan) },
    keptIds: new Set(plan.kept.map((event) => event.id)),
    head: plan.kept.at(-1),
    previousAnchor
  };
}

function repairFile(filePath: string, run: Run): MemoryEventLogRepairResult {
  const own = pinEventLogDirectory(filePath); // a repair opens the log: it works on the directory that is there now, and stays in it
  const { base } = readFileLog(filePath, filePath, run, own);
  if (base.before.ok) {
    return { status: "healthy", ...base };
  }
  if (run.dryRun) {
    return { status: "would_repair", ...base };
  }
  // The repair reads the log again, in the log's pinned directory, and stays there: a directory exchanged meanwhile is not read, backed up or cut.
  const held = holdEventLogDirectorySync(filePath, own);
  try { return repairHeldFile(held, filePath, run, own); } finally { held.closeSync(); }
}

function repairHeldFile(held: HeldStoreDirectory, filePath: string, run: Run, own: StoreDirectoryPin | undefined): MemoryEventLogRepairResult {
  const heldLog = held.entry(path.basename(filePath));
  const state = eventLogStateSync(heldLog);
  const original = existsSync(heldLog) ? storeFileDigestSync(heldLog) : undefined; // taken before the log is read: the copy below must be what the plan was made from
  const { base, keptIds, head, previousAnchor } = readFileLog(heldLog, filePath, run);
  if (base.before.ok) {
    return { status: "healthy", ...base };
  }
  const dropped = base.dropped;
  const at = run.now();
  const stamp = at.replace(/[:/\\]/g, "-");
  const backupPath = original !== undefined ? backUp(held, filePath, stamp, original) : undefined;
  const heldAnchor = anchorFilePath(heldLog);
  const anchorBackupPath = run.useAnchor && existsSync(heldAnchor) ? backUp(held, anchorFilePath(filePath), stamp, storeFileDigestSync(heldAnchor)) : undefined;

  let keptBytes = 0;
  if (backupPath !== undefined) {
    const heldBackup = held.entry(path.basename(backupPath)); // read from the copy, which was just confirmed and which nobody writes to
    keptBytes = keptPrefix(readStoreFileLinesSync(heldBackup), keptIds);
    replaceEventLogFileSync(filePath, (write) => { for (const block of readStoreFileBlocksSync(heldBackup, keptBytes)) write(block); }, run.doFsync, () => {
      // One writer for a file is assumed. Another one that added an event all the same must not lose it.
      if (eventLogStateSync(heldLog) !== state) {
        fail("MEV_CORRUPT_PERSISTENCE", `The memory event log changed while it was repaired, so it was left as it was. Stop what writes to it, then run the repair again. A copy made before is at ${backupPath}.`, { filePath, backupPath });
      }
    }, undefined, own); // a temp in the pinned log directory, flushed, then renamed over the log; a link is refused
  }
  // The log is cut now, and it stays cut whatever comes of the rest: an error from here on says so and names the backup.
  const newAnchor = run.useAnchor && head !== undefined ? anchorFor(head, at) : undefined;
  const record: MemoryEventLogChainRepairRecord = {
    kind: "chain_truncated",
    at,
    ...(base.before.reason === undefined ? {} : { reason: base.before.reason }),
    ...(base.before.brokenAtSeq === undefined ? {} : { brokenAtSeq: base.before.brokenAtSeq }),
    keptThroughSeq: base.keptThroughSeq,
    droppedEvents: dropped.events,
    ...(dropped.fromSeq === undefined ? {} : { droppedFromSeq: dropped.fromSeq }),
    ...(dropped.toSeq === undefined ? {} : { droppedToSeq: dropped.toSeq }),
    droppedBytes: (original?.size ?? 0) - keptBytes,
    ...(backupPath === undefined ? {} : { backupPath }),
    ...(anchorBackupPath === undefined ? {} : { anchorBackupPath }),
    ...(previousAnchor === undefined ? {} : { previousAnchor })
  };
  afterCut(base, backupPath, "Its anchor or the record of the repair could not be written, so run the repair again", () => {
    if (newAnchor !== undefined) {
      writeAnchorFile(filePath, newAnchor, run.doFsync, own);
    } else if (run.useAnchor) {
      rmSync(heldAnchor, { force: true });
    }
    appendEventLogRepairSync(filePath, `${JSON.stringify(record)}\n`, own);
  });
  if (newAnchor !== undefined) {
    try {
      run.sink?.(newAnchor);
    } catch {
      // The repair stands; a sink that throws is the caller's to notice.
    }
  }

  const after = afterCut(base, backupPath, "Only the last check of it did not run", () =>
    planRepair(readLinks(heldLog), run.useAnchor ? readAnchorFile(heldLog) : undefined, run.useAnchor).before);
  if (!after.ok) {
    fail("MEV_CORRUPT_PERSISTENCE", `The repaired log at ${filePath} still fails verification (${after.reason ?? "unknown"}). The original is at ${backupPath ?? "(no file)"}.`, { filePath });
  }
  return {
    status: "repaired",
    ...base,
    after,
    ...(backupPath === undefined ? {} : { backupPath }),
    ...(anchorBackupPath === undefined ? {} : { anchorBackupPath })
  };
}

/** Run `step`, which comes after the log was cut. An error of it says first what was done and where the backup is, then what is `missing` and why; it never says that nothing was changed. */
function afterCut<T>(base: FileLog["base"], backupPath: string | undefined, missing: string, step: () => T): T {
  try {
    return step();
  } catch (error) {
    if (backupPath !== undefined && error instanceof Error) { // without a backup there was no log to cut, only an anchor
      const end = base.keptThroughSeq < 0 ? "it holds no event now" : `it ends at seq ${base.keptThroughSeq} now`;
      const cause = error.message.replace(/ (?:Nothing was (?:changed|read|written)|No event was written|The file was left as it was)\./g, "");
      error.message = `The memory event log was repaired: ${end}, and ${base.dropped.events} event(s) were dropped. The log as it was before is at ${backupPath}. ${missing}: ${cause}`;
    }
    throw error;
  }
}

function repairStore(store: MemoryEventStore, run: Run): MemoryEventLogRepairResult {
  if (store.repair === undefined) {
    fail("MEV_INVALID_PERSISTENCE", "This event store cannot be repaired: it has no repair operation.");
  }
  const loaded = store.load(false);
  let anchor: MemoryEventLogAnchor | null | undefined;
  if (run.useAnchor && store.readAnchor !== undefined) {
    try {
      anchor = store.readAnchor();
    } catch {
      anchor = null;
    }
  }
  const plan = planRepair(loaded.events.map(linkOf), anchor, run.useAnchor);
  const dropped = describeDropped(plan);
  const base = { dryRun: run.dryRun, before: plan.before, keptThroughSeq: keptThrough(plan), dropped };
  if (plan.before.ok) {
    return { status: "healthy", ...base };
  }
  if (run.dryRun) {
    return { status: "would_repair", ...base };
  }
  const at = run.now();
  const head = plan.kept.at(-1);
  const newAnchor = run.useAnchor && head !== undefined ? anchorFor(head, at) : undefined;
  const record: MemoryEventLogChainRepairRecord = {
    kind: "chain_truncated",
    at,
    ...(plan.before.reason === undefined ? {} : { reason: plan.before.reason }),
    ...(plan.before.brokenAtSeq === undefined ? {} : { brokenAtSeq: plan.before.brokenAtSeq }),
    keptThroughSeq: keptThrough(plan),
    droppedEvents: dropped.events,
    ...(dropped.fromSeq === undefined ? {} : { droppedFromSeq: dropped.fromSeq }),
    ...(dropped.toSeq === undefined ? {} : { droppedToSeq: dropped.toSeq }),
    ...(plan.previousAnchor === undefined ? {} : { previousAnchor: plan.previousAnchor })
  };
  // With `anchor: false` the stored anchor is not this repair's to touch.
  const leave = !run.useAnchor ? "keep" : (newAnchor ?? "remove");
  const result = store.repair({ keepThroughSeq: keptThrough(plan), at, repairId: createId("mrp"), record, anchor: leave });
  if (newAnchor !== undefined) {
    try {
      run.sink?.(newAnchor);
    } catch {
      // The repair stands.
    }
  }
  const reloaded = store.load(false);
  let storedAnchor: MemoryEventLogAnchor | null | undefined;
  if (run.useAnchor && store.readAnchor !== undefined) {
    try {
      storedAnchor = store.readAnchor();
    } catch {
      storedAnchor = null;
    }
  }
  const after = planRepair(reloaded.events.map(linkOf), storedAnchor, run.useAnchor).before;
  if (!after.ok) {
    fail("MEV_CORRUPT_PERSISTENCE", `The repaired store still fails verification (${after.reason ?? "unknown"}). The dropped rows are in ${result.quarantineTable}.`);
  }
  return { status: "repaired", ...base, after, quarantineTable: result.quarantineTable };
}

/** Copy `source`, a file of the held directory, to a name beside it that does not exist yet, and confirm the copy holds exactly what `original` names. Returns the copy's path. */
function backUp(held: HeldStoreDirectory, source: string, stamp: string, original: { readonly sha256: string }): string {
  for (let attempt = 0; ; attempt += 1) {
    const target = `${source}.pre-repair-${stamp}${attempt === 0 ? "" : `-${attempt}`}`;
    const heldTarget = held.entry(path.basename(target));
    if (existsSync(heldTarget)) {
      continue;
    }
    try { copyFileSync(held.entry(path.basename(source)), heldTarget, constants.COPYFILE_EXCL); } catch (error) { throw held.namedByPath(error); }
    if (storeFileDigestSync(heldTarget).sha256 !== original.sha256) {
      rmSync(heldTarget, { force: true });
      fail("MEV_CORRUPT_PERSISTENCE", `The backup of ${source} did not match the original; nothing was changed.`, { filePath: source });
    }
    return target;
  }
}

/** How many leading bytes of the log to keep: up to the end of the last line that holds a kept event, stopping at the first event that is not kept. */
function keptPrefix(lines: Iterable<FileLine>, keptIds: ReadonlySet<string>): number {
  let end = 0;
  for (const line of lines) {
    if (!line.terminated) {
      break; // an un-terminated trailing fragment is never part of a kept prefix
    }
    let id: unknown;
    try {
      const text = line.bytes.toString("utf8");
      const parsed: unknown = text.trim().length === 0 ? undefined : JSON.parse(text);
      id = typeof parsed === "object" && parsed !== null ? ownField(parsed as Record<string, unknown>, "id") : undefined;
    } catch {
      id = undefined;
    }
    if (typeof id === "string") {
      if (!keptIds.has(id)) {
        break;
      }
      end = line.start + line.bytes.length + 1;
    }
  }
  return end;
}

import { readStoreFileBlocksSync, readStoreFileLinesSync, storeFileDigestSync } from "../store-file-read.js"; // R6 R5-P3: the repair reads follow no link
import type { FileLine } from "../internal/file-lines.js";
