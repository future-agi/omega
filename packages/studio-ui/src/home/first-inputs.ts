// The words of conversations' first inputs, for their titles (conversation-title.ts): one concern. Each run is read
// once (`GET /studio/v1/runs/{id}`) and kept for the page's life, since a run's input never changes; Home and the
// header share what was read, and each is told when a read they wait for lands. A read that fails is not kept, so the
// next change asks again. A run read before its first step finished says nothing of its input yet (first-input-read.ts):
// that read is not kept either, and the run is asked again on the project's next change (its step or its status).

import { useEffect, useState } from "react";
import { useProject } from "../changes/ProjectProvider.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import type { StudioConnection } from "../connection/connection.js";
import { firstInputRead } from "./first-input-read.js";

/** Read words by run id: a string, or null when the input has no words to show. */
const read = new Map<string, string | null>();
const asking = new Set<string>();
/** Runs read before their first step was recorded: asked again on the project's next change. */
const early = new Set<string>();
const listeners = new Set<() => void>();

/** What has been read of `runIds` (absent: not read yet). Asks for the rest while the page can reach omega dev. */
export function useFirstInputs(runIds: readonly string[]): ReadonlyMap<string, string | null> {
  const { connection, gate } = useConnection();
  const { version } = useProject();
  const ready = gate.kind === "ready";
  const [, setVersion] = useState(0);
  const wanted = [...new Set(runIds)].filter((runId) => !read.has(runId));
  const wantedKey = wanted.join("\n");
  // Only a wanted run read too early is asked again when the project changes; the rest are asked once.
  const again = wanted.some((runId) => early.has(runId)) ? version : -1;
  useEffect(() => {
    const heard = () => setVersion((count) => count + 1);
    listeners.add(heard);
    return () => { listeners.delete(heard); };
  }, []);
  useEffect(() => {
    if (!ready || wantedKey === "") return;
    for (const runId of wantedKey.split("\n")) if (!asking.has(runId)) void ask(connection, runId);
  }, [connection, wantedKey, ready, again]);
  return read;
}

async function ask(connection: StudioConnection, runId: string): Promise<void> {
  asking.add(runId);
  try {
    const words = firstInputRead(await connection.call((api) => api.getRun(runId)));
    if (words === undefined) early.add(runId);
    else {
      early.delete(runId);
      read.set(runId, words);
    }
  } catch {
    // Not kept: asked again on the next change.
  } finally {
    asking.delete(runId);
    for (const heard of [...listeners]) heard();
  }
}

/** For tests: forget every read. */
export function forgetFirstInputs(): void {
  read.clear();
  asking.clear();
  early.clear();
}
