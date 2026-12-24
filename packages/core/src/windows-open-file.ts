import { setTimeout as sleep } from "node:timers/promises";

const PAUSE_MS = 10;
const PATIENCE_MS = 2_000;
const HELD_OPEN: ReadonlySet<unknown> = new Set(["EPERM", "EBUSY", "EACCES"]);

/**
 * Run a rename or a removal. Windows refuses both while another program has the file open, even one that only reads it for a
 * moment (a second process that loads the store, a virus scanner, a backup), so there the operation is tried again for a moment;
 * a refusal that stays is thrown as it came. `still` is asked before each new try: when it says no, the refusal is thrown.
 * Elsewhere the operation runs once. (`@omega/memory` has the same helper; the file lock here must not load that package.)
 */
export async function onceFileIsFree(
  operation: () => Promise<void>,
  still?: () => Promise<boolean>,
): Promise<void> {
  let deadline: number | undefined; // Set at the first refusal, so an operation that is not refused never reads the clock.
  for (;;) {
    try {
      return await operation();
    } catch (error) {
      if (
        process.platform !== "win32" ||
        !HELD_OPEN.has((error as NodeJS.ErrnoException).code) ||
        Date.now() >= (deadline ??= Date.now() + PATIENCE_MS)
      )
        throw error;
      await sleep(PAUSE_MS);
      if (still !== undefined && !(await still())) throw error;
    }
  }
}
