// Where an entry comes from (its `source.module`: langgraph.json, a found project, a module) and its language, read only when a
// failure's words depend on it: which place takes a variable that a step needs (failure-cause.ts variableNext). One concern.

import { useEffect, useState } from "react";
import { useConnection } from "../connection/ConnectionProvider.js";

export interface EntryOrigin {
  readonly module: string;
  readonly language: string | undefined;
}

/** The entry's origin, once `wanted`; undefined until read, and when it cannot be read. */
export function useEntryOrigin(entryId: string | null, wanted: boolean): EntryOrigin | undefined {
  const { connection } = useConnection();
  const [origin, setOrigin] = useState<EntryOrigin | undefined>();
  useEffect(() => {
    if (!wanted || entryId === null) return;
    let alive = true;
    connection
      .call((api) => api.entry(entryId))
      .then(
        (entry) => {
          if (alive) setOrigin({ module: entry.source.module, language: entry.runtime?.language });
        },
        () => undefined,
      );
    return () => {
      alive = false;
    };
  }, [connection, entryId, wanted]);
  return wanted ? origin : undefined;
}
