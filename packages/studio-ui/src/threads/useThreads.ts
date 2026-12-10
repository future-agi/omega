// The rail's read (LG-057, LG-058, LG-059): one concern. The thread list comes from the server with its
// search and status filter (the recency window is applied to what it returned); each thread carries its runs, so
// a thread's mark and its run rows are one reading. It is read again when `refresh` moves (a run started or settled,
// a tool call began or stopped waiting, a thread changed) and when the page's key is accepted again; a list that
// cannot be read says so in words.

import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { StudioClientError, type StudioThread } from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";
import { threadQuery, withinRecency, type ThreadFilters } from "./thread-words.js";

export type ThreadList =
  | { readonly state: "loading" }
  | { readonly state: "ready"; readonly threads: readonly StudioThread[]; readonly total: number; readonly nextOffset: number | null }
  | { readonly state: "failed"; readonly message: string };

interface ThreadPaging {
  readonly canPrevious: boolean;
  readonly canNext: boolean;
  readonly previous: () => void;
  readonly next: () => void;
}

export function useThreadList(entryId: string, filters: ThreadFilters, refresh: string): ThreadList & ThreadPaging {
  const { connection, epoch, gate } = useConnection();
  const api = useSyncExternalStore(connection.subscribeIdentity, () => connection.api, () => connection.api);
  const ready = gate.kind === "ready";
  const scope = useMemo(() => ({}), [connection, api, epoch, entryId, filters.search, filters.status, filters.scope, filters.recency, filters.metadataKey, filters.metadataValue, filters.stateKey, filters.stateValue, filters.shownField]);
  // Keep only the visited offsets, never earlier pages' rows. A new scope starts at zero during render.
  const [paging, setPaging] = useState({ scope, offsets: [0] });
  const offsets = paging.scope === scope ? paging.offsets : [0];
  const offset = offsets[offsets.length - 1]!;
  const query = JSON.stringify(threadQuery(entryId, filters, 100, offset));
  // Distinct visits to the same offset are distinct targets; stale rows disappear before effects run.
  const target = useMemo(() => ({}), [scope, offset, ready]);
  const [result, setResult] = useState<{ target: object; list: ThreadList }>();
  const list: ThreadList = ready && result?.target === target ? result.list : { state: "loading" };
  useEffect(() => {
    if (!ready) return;
    let live = true;
    const timer = setTimeout(() => {
      if (!live || connection.api !== api) return;
      connection.call((client) => client.listThreads(JSON.parse(query) as Record<string, string>)).then(
        (page) => {
          if (!live || connection.api !== api) return;
          const nextOffset = Object.hasOwn(page, "nextOffset") && typeof page.nextOffset === "number"
            && Number.isSafeInteger(page.nextOffset) && page.nextOffset > offset ? page.nextOffset : null;
          setResult({ target, list: { state: "ready", threads: withinRecency(page.threads, filters.recency, Date.now()), total: page.total, nextOffset } });
        },
        (error: unknown) => {
          if (!live || connection.api !== api) return;
          const message = error instanceof StudioClientError && error.code === "values_scan_too_large"
            ? "Too many chats to check their state (more than 1,000). Narrow the list with the agent, status, metadata or search filter first."
            : error instanceof Error ? error.message : String(error);
          setResult({ target, list: { state: "failed", message } });
        }
      );
    }, filters.search === "" && filters.metadataKey === "" && filters.metadataValue === ""
      && filters.stateKey === "" && filters.stateValue === "" && filters.shownField === "" ? 0 : 200);
    return () => { live = false; clearTimeout(timer); };
  }, [connection, api, ready, query, offset, filters.recency, filters.search, filters.metadataKey, filters.metadataValue, filters.stateKey, filters.stateValue, filters.shownField, target, refresh]);
  const canPrevious = ready && offsets.length > 1;
  const nextOffset = list.state === "ready" ? list.nextOffset : null;
  return {
    ...list, canPrevious, canNext: nextOffset !== null,
    previous: () => { if (canPrevious) setPaging({ scope, offsets: offsets.slice(0, -1) }); },
    next: () => { if (nextOffset !== null) setPaging({ scope, offsets: [...offsets, nextOffset] }); }
  };
}
