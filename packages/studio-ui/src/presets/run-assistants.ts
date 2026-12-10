// Which assistant each listed run ran with. A list row that carries its preset is used as it is. For the other rows, only the first
// VISIBLE_ROWS of a list are read (GET /studio/v1/runs/{id}), four at a time and once per run id and connection; a failed read is not
// kept. Answers belong to the connection that gave them. Entry display names are read once per connection and epoch.
import { useEffect, useRef, useState } from "react";
import type { StudioClient, StudioRunListItem } from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";

type Ran = { readonly name: string; readonly version: number } | null;
const READS_AT_ONCE = 4;
/** The most rows of one list read one by one: the rows seen without scrolling. */
const VISIBLE_ROWS = 12;

interface Scope {
  /** Run id to the assistant it ran with; null records a run that ran with the graph's own. Failed reads are not kept. */
  readonly cache: Map<string, Ran>;
  /** Run ids being read, so two rows or two lists never read one run twice. */
  readonly inFlight: Map<string, Promise<void>>;
}
const scopes = new WeakMap<object, Scope>();
function scopeOf(connection: object): Scope {
  let scope = scopes.get(connection);
  if (scope === undefined) { scope = { cache: new Map(), inFlight: new Map() }; scopes.set(connection, scope); }
  return scope;
}

/** The assistant a list row carries as `preset`, or undefined when the row has none. */
function carried(run: StudioRunListItem): Ran | undefined {
  if (!Object.hasOwn(run, "preset")) return undefined;
  const preset: unknown = (run as { preset?: unknown }).preset;
  if (preset === null) return null;
  if (typeof preset !== "object") return undefined;
  const { name, version } = preset as { name?: unknown; version?: unknown };
  return typeof name === "string" && typeof version === "number" ? { name, version } : undefined;
}

function ranOf(view: unknown): Ran {
  if (typeof view !== "object" || view === null || !Object.hasOwn(view, "preset")) return null;
  const preset: unknown = (view as { preset?: unknown }).preset;
  if (typeof preset !== "object" || preset === null) return null;
  const { name, version } = preset as { name?: unknown; version?: unknown };
  return typeof name === "string" && typeof version === "number" ? { name, version } : null;
}

/** The assistants read so far (run id to its saved assistant, or null for the graph's own), reading missing ones in the background. */
export function useRunAssistants(runs: readonly StudioRunListItem[]): ReadonlyMap<string, Ran> {
  const { connection } = useConnection();
  const { cache, inFlight } = scopeOf(connection);
  const [, setVersion] = useState(0);
  const live = useRef(true);
  const queue = useRef<string[]>([]);
  const tried = useRef(new Set<string>());
  const scope = useRef<object>(connection);
  const running = useRef({ reads: 0 });
  const pumpRef = useRef<() => void>(() => undefined);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);

  const pump = () => {
    if (scope.current !== connection) return;
    while (live.current && running.current.reads < READS_AT_ONCE && queue.current.length > 0) {
      const id = queue.current.shift()!;
      if (cache.has(id)) continue;
      let read = inFlight.get(id);
      if (read === undefined) {
        read = (async () => {
          try {
            cache.set(id, ranOf(await connection.call((api) => api.getRun(id))));
          } catch { /* a failed read leaves the row without the line */ }
        })().finally(() => { inFlight.delete(id); });
        inFlight.set(id, read);
      }
      const counter = running.current;
      counter.reads++;
      void read.then(() => {
        counter.reads--;
        if (live.current) { setVersion((n) => n + 1); pumpRef.current(); }
      });
    }
  };
  pumpRef.current = pump;
  const key = runs.map((run) => run.id).join("\n");
  useEffect(() => {
    if (scope.current !== connection) { scope.current = connection; queue.current = []; running.current = { reads: 0 }; tried.current = new Set(); }
    for (const run of runs.slice(0, VISIBLE_ROWS)) {
      if (carried(run) !== undefined || cache.has(run.id) || tried.current.has(run.id)) continue;
      tried.current.add(run.id);
      queue.current.push(run.id);
    }
    pump();
  }, [key, connection]); // eslint-disable-line react-hooks/exhaustive-deps

  const found = new Map<string, Ran>();
  for (const run of runs) {
    const ran = carried(run) ?? cache.get(run.id);
    if (ran !== undefined) found.set(run.id, ran);
  }
  return found;
}

/** Entry id to its display name, read once per connection and epoch; empty when the entries cannot be read. */
export function useEntryNames(): ReadonlyMap<string, string> {
  const { connection, epoch } = useConnection();
  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map());
  useEffect(() => {
    let live = true;
    // A read that throws before it starts is a failed read too.
    new Promise<Awaited<ReturnType<StudioClient["entries"]>>>((resolve) => { resolve(connection.call((api) => api.entries())); }).then((found) => {
      // An answer without an entries list is a failed read: the rows name the entry by its id.
      if (!live || !Array.isArray(found.entries)) return;
      const next = new Map<string, string>();
      for (const entry of found.entries) if (typeof entry.label === "string" && entry.label !== "") next.set(entry.id, entry.label);
      setNames(next);
    }, () => { /* the rows then name the entry by its id */ });
    return () => { live = false; };
  }, [connection, epoch]);
  return names;
}
