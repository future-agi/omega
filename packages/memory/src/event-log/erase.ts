/**
 * Erasing one event from the memory event log.
 *
 * The log is append-only and hash-chained, so a delete or redact only hides content: the original line
 * keeps it. An erasure instead rewrites the log: the target event becomes a content-free tombstone (same
 * id, `seq`, kind, time and scope; no content, tags, metadata, reason or producer detail, and `erased: true`),
 * every event from it onward is re-chained (`prevEventHash` and `eventHash` recomputed), and an erasure
 * anchor event (a `redact` naming the target) is appended. The chain verifies after the rewrite, and the
 * anchor records that an erasure happened and where the chain was rewritten from. An edit made to the file
 * afterwards still breaks the chain.
 */
import { eventLogStateSync, readEventLogLinesPinnedSync, replaceEventLogFileSync } from "./persistence.js"; import type { StoreDirectoryPin } from "../store-file-write.js"; // r9 P1-3: the rewrite reads, creates and renames inside the pinned log directory



import { fail } from "./errors.js";
import { OMEGA_MEMORY_EVENT_GENESIS_HASH, hashCanonical } from "./hash-chain.js";
import { tryReviveEvent } from "./persistence.js";
import type { MemoryEvent } from "./types.js";

/** The tag on an erasure anchor event. */
export const MEMORY_ERASURE_ANCHOR_TAG = "omega:erasure-anchor";

/** `event` with its content and everything that could carry it removed; the envelope that keeps the chain's shape stays. */
export function tombstoneMemoryEvent(event: MemoryEvent): MemoryEvent {
  return {
    protocol: event.protocol,
    id: event.id,
    seq: event.seq,
    kind: event.kind,
    recordedAt: event.recordedAt,
    scope: event.scope,
    producer: { id: event.producer.id, source: event.producer.source },
    erased: true,
    prevEventHash: event.prevEventHash,
    eventHash: event.eventHash
  };
}

/** Recompute `prevEventHash` and `eventHash` for `events` (in `seq` order) from index `from` onward. */
export function rechainMemoryEvents(events: readonly MemoryEvent[], from: number): MemoryEvent[] {
  const out: MemoryEvent[] = [];
  let prev = OMEGA_MEMORY_EVENT_GENESIS_HASH;
  events.forEach((event, index) => {
    if (index < from) {
      out.push(event);
    } else {
      const { eventHash: _old, ...rest } = event;
      const linked = { ...rest, prevEventHash: prev };
      out.push({ ...linked, eventHash: hashCanonical(linked) } as MemoryEvent);
    }
    prev = out[index]!.eventHash;
  });
  return out;
}

/** Seal a new event on the head of `events`. */
export function sealMemoryEvent(base: Omit<MemoryEvent, "eventHash">): MemoryEvent {
  return { ...base, eventHash: hashCanonical(base) } as MemoryEvent;
}

/**
 * Rewrite the JSONL log at `filePath` so each event in `rewritten` replaces its line and `appended` follows the
 * last line. `beforeCommit` runs after the new file is written and flushed and before it replaces the log; if it throws,
 * the log is left as it was. After the rename the directory is flushed, so the erasure survives a power cut. A line that is not a readable event fails the erase (`MEV_ERASE_UNPARSEABLE_LINE`, a count only), never kept silently. Written to a
 * sibling file, flushed, and renamed over the log, so a crash leaves the old log or the new one.
 */
export function rewriteMemoryLogFile(filePath: string, rewritten: ReadonlyMap<string, MemoryEvent>, appended: readonly MemoryEvent[], doFsync: boolean, beforeCommit?: () => void, onCommittedRefusal?: () => void, own?: StoreDirectoryPin): void {
  // Read inside the pinned log directory (r9 P1-3); a link at the log name is refused before a line is read.
  const state = eventLogStateSync(filePath);
  const refuseChanged = (): never =>
    fail("MEV_CORRUPT_PERSISTENCE", "The memory event log changed while it was read for an erase. The log was left as it was. Open it again, then retry the erase.");
  let terminated = true;
  let unparseable = 0;
  let events = 0;
  for (const line of readEventLogLinesPinnedSync(filePath, own)) {
    terminated = line.terminated;
    const id = eventIdOfLine(line.bytes);
    if (id === undefined) unparseable += 1;
    else if (id !== null) events += 1;
  }
  if (!terminated) {
    fail("MEV_CORRUPT_PERSISTENCE", "Refusing to erase from a memory event log with an un-terminated trailing line."); // r10 item 7: no path in the details
  }
  // A line this log cannot read as an event (a partly written or corrupt line) may still carry the erased
  // content, and an erase must not keep it. Fail closed before anything is written, with only a count.
  // The operator removes or repairs the line and retries.
  if (unparseable > 0) {
    fail("MEV_ERASE_UNPARSEABLE_LINE", `Refusing to erase: the memory event log holds ${unparseable} line(s) that are not readable events and could keep the erased content. Repair or remove them, then retry.`, { unparseableLines: unparseable });
  }
  // The first appended event takes the next `seq`, so the file must hold just that many events: more are another process's, added since this log was opened.
  if (appended[0] !== undefined && events !== appended[0].seq) refuseChanged();
  // The log is read once more, line by line into the new file: neither is ever whole in memory.
  const write = (put: (piece: string | Uint8Array) => void): void => {
    for (const line of readEventLogLinesPinnedSync(filePath, own)) {
      const id = eventIdOfLine(line.bytes);
      if (id === undefined || !line.terminated) return refuseChanged();
      const next = id === null ? undefined : rewritten.get(id);
      put(next === undefined ? line.bytes : JSON.stringify(next));
      put("\n");
    }
    for (const event of appended) put(`${JSON.stringify(event)}\n`);
  };
  // One writer for a file is assumed. Another one that adds an event all the same must not lose it, so look again right before the new file takes the name.
  // Both looks are needed: the first one before the anchor is written, which takes the place of the other process's, and one after it, because that takes time.
  const commit = (): void => {
    if (eventLogStateSync(filePath) !== state) refuseChanged();
    beforeCommit?.();
    if (eventLogStateSync(filePath) !== state) refuseChanged();
  };
  // r9 P1-3: no directory is made by path; the log directory exists (the log was read in it) and is the pinned one.
  replaceEventLogFileSync(filePath, write, doFsync, commit, onCommittedRefusal, own); // random exclusive no-follow temp created and renamed inside the pinned log directory; a link is refused
}

/** The id of a line this log loads as an event (the same test a load applies): `null` for a blank line, `undefined` for any other line, which a load quarantines. */
function eventIdOfLine(line: Buffer): string | null | undefined {
  try {
    const text = line.toString("utf8");
    return text.trim().length === 0 ? null : tryReviveEvent(JSON.parse(text))?.id;
  } catch {
    return undefined;
  }
}
