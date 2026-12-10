// Which runs already sit in a review queue (pending or done): run id to the names of the queues holding it.
import { useCallback, useEffect, useRef, useState } from "react";
import type { StudioAnnotationQueue } from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";
import { own } from "../util/shared-guards.js";

const QUEUE_LIMIT = 100;
const MAX_QUEUES = 10;
const ITEM_LIMIT = 200;
const MAX_PAGES = 3;
const EMPTY: ReadonlyMap<string, readonly string[]> = new Map();


export interface QueuedRuns {
  readonly queued: ReadonlyMap<string, readonly string[]>;
  /** True when the queues could not be read; the marks are then left off. */
  readonly failed: boolean;
  readonly refresh: () => void;
}

export function useQueuedRuns(): QueuedRuns {
  const { connection, epoch, gate } = useConnection();
  const ready = gate.kind === "ready";
  const [queued, setQueued] = useState(EMPTY);
  const [failed, setFailed] = useState(false);
  const [round, setRound] = useState(0);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const refresh = useCallback(() => setRound((n) => n + 1), []);

  useEffect(() => {
    if (!ready) return;
    let current = true;
    (async () => {
      const list = await connection.call((api) => api.annotationQueues.list({ limit: QUEUE_LIMIT }));
      const found = own(list, "items");
      const queues: readonly StudioAnnotationQueue[] = Array.isArray(found) ? (found as StudioAnnotationQueue[]).slice(0, MAX_QUEUES) : [];
      const map = new Map<string, string[]>();
      for (const queue of queues) {
        const queueId = own(queue, "id"), name = own(queue, "name");
        if (typeof queueId !== "string" || typeof name !== "string") continue;
        let cursor: string | null = null;
        for (let page = 0; page < MAX_PAGES; page++) {
          const at: string | null = cursor;
          const answer = await connection.call((api) => api.annotationQueues.listItems(queueId, { limit: ITEM_LIMIT, ...(at === null ? {} : { cursor: at }) }));
          const items = own(answer, "items");
          for (const item of Array.isArray(items) ? items as object[] : []) {
            const runId = typeof item === "object" && item !== null ? own(item, "runId") : undefined;
            if (typeof runId !== "string") continue;
            const names = map.get(runId) ?? [];
            if (!names.includes(name)) names.push(name);
            map.set(runId, names);
          }
          const next = own(answer, "nextCursor");
          cursor = typeof next === "string" ? next : null;
          if (cursor === null) break;
        }
      }
      return map;
    })().then(
      (map) => { if (current && live.current) { setQueued(map); setFailed(false); } },
      () => { if (current && live.current) { setQueued(EMPTY); setFailed(true); } }
    );
    return () => { current = false; };
  }, [connection, epoch, ready, round]);

  return { queued, failed, refresh };
}
