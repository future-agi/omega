import type { ChannelInboxItem } from "./channel-inbox.js";

/** How often held admissions look for the end of a stop; the check runs only while something is held. */
export const CHANNEL_STOP_RECHECK_MS = 5_000;

/**
 * Admissions a channel queued before the deployment stopped. While Studio's deployment stop is on, an admission that
 * never attempted a run is held: it stays admitted and unattempted in the inbox, so no run attempt is recorded that
 * Studio refuses and a later retry would dead-letter. Once the stop lifts, each held admission is handed back to
 * `redrive` in the order it was held, and a new admission of a conversation that still has one held waits behind it.
 * The check runs every 5 seconds, only while something is held, waits while the server drains, and ends on close. A
 * restart re-drives them too: they are still pending in the inbox, and an item whose re-drive fails stays there for the
 * next start.
 *
 * The hold also keeps, in memory, when it held an admission while the deployment was stopped and when the stop lifted;
 * `released` hands that record to the run it starts, once. An admission that waited only behind another of its
 * conversation, or that a restart re-drives, has no record.
 */
export function createChannelStopHold<T>(stopped: () => boolean, redrive: (item: ChannelInboxItem<T>) => void, draining: () => boolean = () => false,
  now: () => number = Date.now,
  /** Called once each time a check finds the stop lifted with admissions held, before they are re-driven. */
  onResume?: () => void) {
  const held = new Map<string, ChannelInboxItem<T>>();
  const times = new Map<string, { heldAt: number; releasedAt?: number }>();
  let timer: ReturnType<typeof setInterval> | undefined, closed = false;
  const disarm = () => { if (timer !== undefined) { clearInterval(timer); timer = undefined; } };
  const check = () => {
    if (closed) { disarm(); return; }
    // A drain starts nothing new: the held admissions stay pending for the next start.
    if (stopped() || draining()) return;
    disarm();
    const items = [...held.values()]; held.clear();
    const releasedAt = now();
    try { onResume?.(); } catch { /* the re-drive goes on */ }
    for (const item of items) {
      const record = times.get(item.eventId);
      if (record !== undefined) record.releasedAt = releasedAt;
      try { redrive(item); } catch { try { process.stderr.write("omega serve: channel re-drive after stop failed\n"); } catch { /* best effort */ } }
    }
  };
  return {
    /**
     * True when `item` has not attempted a run and the deployment is stopped, or another admission of its conversation is
     * still held (after a resume, before the next check): the caller then starts nothing, so the held one runs first.
     */
    hold(item: ChannelInboxItem<T>): boolean {
      if (item.runAttempted !== false || item.runId !== undefined || item.output !== undefined) return false;
      if (!stopped() && ![...held.values()].some(value => value.threadKey === item.threadKey)) return false;
      if (closed) return true;
      held.set(item.eventId, item);
      if (stopped()) {
        const record = times.get(item.eventId);
        if (record === undefined) times.set(item.eventId, { heldAt: now() }); else delete record.releasedAt;
        // An admission that starts no run leaves its record behind: keep the newest 1,000.
        if (times.size > 1_000) times.delete(times.keys().next().value!);
      }
      if (timer === undefined) { timer = setInterval(check, CHANNEL_STOP_RECHECK_MS); timer.unref(); }
      return true;
    },
    /** When the admission `eventId` was held while stopped and when the stop lifted, once it lifted; taken once. */
    released(eventId: string): { readonly heldAt: number; readonly releasedAt: number } | undefined {
      const record = times.get(eventId);
      if (record?.releasedAt === undefined) return undefined;
      times.delete(eventId);
      return { heldAt: record.heldAt, releasedAt: record.releasedAt };
    },
    /** Runs the check at once (a resume notice arrived), not at the next 5 second tick; nothing happens when nothing is held. */
    recheck() { if (held.size > 0) check(); },
    close() { closed = true; disarm(); held.clear(); times.clear(); }
  };
}
