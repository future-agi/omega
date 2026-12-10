// The thread a route names, read through the async records seam (runs/run-store-records.ts): on a run store URL
// (`omega serve --run-store-url`) the threads are in Postgres and the dev store's synchronous SQLite members are empty.
// Without a URL `records` adapts those same SQLite classes, so the answer is the same as threadFromState's.

import { StudioProtocolError } from "@omega/studio-protocol";
import type { StudioServerState } from "../routes/route.js";
import type { StudioThreadRow } from "./thread-store.js";

/** The thread a route names, or 404. */
export async function threadFromRecords(state: StudioServerState, threadId: string): Promise<StudioThreadRow> {
  const thread = await state.devStore.records.threads.get(threadId);
  if (thread === undefined) throw new StudioProtocolError("thread_not_found", `No thread has the id ${JSON.stringify(threadId)}`, 404, { threadId });
  return thread;
}
