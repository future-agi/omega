import { renameSync } from "node:fs";
import { rename } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

/**
 * Put a finished temporary file in the place of a file that may already be there: `rename`, plus patience on Windows.
 * Windows refuses the rename while any other program has the old file open, even one that only reads it for a moment
 * (a second omega, a virus scanner, a backup). Trying again for a moment is enough; a refusal that stays is thrown as
 * it came. Elsewhere this is one plain `rename`.
 */
const PAUSE_MS = 10;
/** The caller's thread stands still meanwhile, so shorter than {@link PATIENCE_MS}. */
const PATIENCE_SYNC_MS = 500;
const PATIENCE_MS = 2_000;
const HELD_OPEN: ReadonlySet<unknown> = new Set(["EPERM", "EBUSY", "EACCES"]);

function mayPass(error: unknown, deadline: number): boolean {
  return (
    process.platform === "win32" &&
    HELD_OPEN.has((error as NodeJS.ErrnoException).code) &&
    Date.now() < deadline
  );
}

export function replaceFileSync(temporary: string, file: string): void {
  const deadline = Date.now() + PATIENCE_SYNC_MS;
  for (;;) {
    try {
      renameSync(temporary, file);
      return;
    } catch (error) {
      if (!mayPass(error, deadline)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, PAUSE_MS);
    }
  }
}

export async function replaceFile(temporary: string, file: string): Promise<void> {
  const deadline = Date.now() + PATIENCE_MS;
  for (;;) {
    try {
      await rename(temporary, file);
      return;
    } catch (error) {
      if (!mayPass(error, deadline)) throw error;
      await sleep(PAUSE_MS);
    }
  }
}
