import type { ChannelInbox, ChannelInboxItem } from "./channel-inbox.js";

/** The waits before the first, second and third re-drive of an admission whose delivery failed in this process. */
export const CHANNEL_REDRIVE_DELAYS_MS: readonly number[] = Object.freeze([30_000, 120_000, 600_000]);

export interface ChannelRedriveOptions<T> {
  readonly inbox: ChannelInbox;
  readonly draining: () => boolean;
  readonly stopped: () => boolean;
  /**
   * The channel's stop hold, when it has one. A re-drive due while the deployment is stopped is offered to it, and an
   * admission it declines (one whose run was already attempted) stays pending for the next start.
   */
  readonly hold?: (item: ChannelInboxItem<T>) => boolean;
}

/**
 * Re-drives an admitted channel message whose delivery failed (a Studio call or the reply send), without a restart: the
 * platform was answered 200 and does not deliver the message again. After a failure the admission is read again, and
 * while it is still admitted it is handed back to `schedule` after 30 seconds, then 2 minutes, then 10 minutes; after
 * the third re-drive it stays pending for the next start. `schedule` keeps its own guard against running an event
 * twice, and the run itself reconciles what an earlier attempt left: an admission with no run attempt starts from the
 * top, one with a run joins it, a stored reply is sent again from the last chunk recorded, and an attempted admission
 * with no matching run is dead-lettered by run recovery, never run again. A re-drive due while the server drains, or
 * after `close`, does nothing, and one due while the deployment is stopped goes to the stop hold (or stays pending).
 * Timers do not keep the process alive. Nothing is logged here: the failure already wrote its channel's fixed line.
 */
export function createChannelRedrive<T>(schedule: (item: ChannelInboxItem<T>) => void, options: ChannelRedriveOptions<T>) {
  const { inbox } = options;
  const attempts = new Map<string, { readonly item: ChannelInboxItem<T>; readonly count: number }>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  let closed = false;
  const admitted = (item: ChannelInboxItem<T>) => {
    const current = inbox.get(item);
    return current !== undefined && current.state === "admitted" ? current : undefined;
  };
  const fire = (item: ChannelInboxItem<T>) => {
    timers.delete(item.eventId);
    try {
      if (closed || options.draining()) return;
      const current = admitted(item);
      if (current === undefined) { attempts.delete(item.eventId); return; }
      if (options.stopped()) { options.hold?.(current); return; }
      schedule(current);
    } catch { /* The admission stays pending for the next start. */ }
  };
  return {
    /** Call when a scheduled delivery of `item` rejected. */
    failed(item: ChannelInboxItem<T>): void {
      try {
        if (closed || options.draining() || timers.has(item.eventId)) return;
        // Forget admissions that completed or were dead-lettered since their last failure.
        for (const [eventId, entry] of attempts) if (eventId !== item.eventId && admitted(entry.item) === undefined) attempts.delete(eventId);
        const current = admitted(item);
        if (current === undefined) { attempts.delete(item.eventId); return; }
        const count = attempts.get(item.eventId)?.count ?? 0;
        if (count >= CHANNEL_REDRIVE_DELAYS_MS.length) return;
        attempts.set(item.eventId, { item: current, count: count + 1 });
        const timer = setTimeout(() => fire(current), CHANNEL_REDRIVE_DELAYS_MS[count]);
        timer.unref(); timers.set(item.eventId, timer);
      } catch { /* The admission stays pending for the next start. */ }
    },
    /** Cancels every pending re-drive; later failures arm none. */
    close(): void {
      closed = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear(); attempts.clear();
    }
  };
}
