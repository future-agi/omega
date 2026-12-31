// The store's file while another program holds it, such as a database program with a change it has not saved: one concern. SQLite
// waits some seconds and then says "database is locked". Here are the words for a person, and the end of a run that was cut by it.

import { StudioProtocolError } from "@omega/studio-protocol";
import type { StudioRunRegistry } from "../active-runs.js";

/** Whether the error, or one it was caused by, says that another program holds the store's file (SQLITE_BUSY, in the low byte). */
export function isStoreHeld(error: unknown): boolean {
  let at = error;
  for (let depth = 0; depth < 5 && typeof at === "object" && at !== null; depth += 1) {
    const { errcode } = at as { readonly errcode?: unknown };
    if (typeof errcode === "number" && (errcode & 0xff) === 5) return true;
    at = (at as { readonly cause?: unknown }).cause;
  }
  return false;
}

/** For a request that could not be saved: nothing of it happened. */
export function heldStoreRefusal(): StudioProtocolError {
  return new StudioProtocolError(
    "storage_unavailable",
    "Another program is using Studio's database file right now (database is locked). Close that program, or wait until it has finished, then try again.",
    503,
    { retryable: true },
  );
}

/** For a run that could not save its steps any more. A read of the run says it as it is, until the run's end is written. */
export class HeldStoreRunError extends StudioProtocolError {
  constructor() {
    super(
      "storage_unavailable",
      "Another program was using Studio's database file (database is locked), so this run could not save its steps and was stopped. " +
        "It shows as Interrupted as soon as the file is free; Continue goes on from its last saved step.",
      503,
      { retryable: true },
    );
  }
}

/** How long after each try that failed the end of a run is written again; the last one is kept to. A try can wait for the file as well. */
const WAITS_MS = [1_000, 2_000, 4_000, 8_000, 15_000];

/**
 * Writes the end of an attempt that could not be written, as soon as the store takes it. `end` says whether it did. Its owner, this
 * server, is alive, so nothing else would ever end the run. A server that closes leaves it to the next one, which finds the owner gone.
 */
export function endWhenStoreAnswers(
  registry: Pick<StudioRunRegistry, "closing" | "abandoned">,
  end: () => Promise<boolean>,
  ended: () => void,
): void {
  let tries = 0;
  const wait = () => {
    const timer = setTimeout(
      () =>
        void (async () => {
          if (registry.closing || registry.abandoned) return;
          if (await end()) ended();
          else wait();
        })(),
      WAITS_MS[Math.min(tries, WAITS_MS.length - 1)],
    );
    tries += 1;
    timer.unref();
  };
  wait();
}
