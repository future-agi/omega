// Which files of omega dev's own tool journal (worker/dev-tool-journal.ts) can go: one concern. A journal answers for a run
// that is continued, so a file stays as long as a run can be that began before its last line.
import { readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { DEFAULT_STUDIO_RETENTION, STUDIO_ENDED_STATUSES } from "./retention.js";
import type { SqliteConnection } from "./sqlite.js";

/**
 * Removes the journal files not written to for as long as an ended run is kept, nor since the oldest run began that has not
 * ended. Best effort; it never throws.
 */
export function sweepStudioDevToolJournal(dir: string, runs: SqliteConnection, now: Date): void {
  try {
    const ended = [...STUDIO_ENDED_STATUSES];
    const oldest = runs
      .prepare(
        `SELECT MIN(created_at) AS at FROM studio_runs WHERE status NOT IN (${ended.map(() => "?").join(", ")})`,
      )
      .get(...ended)?.at;
    const aged = now.getTime() - DEFAULT_STUDIO_RETENTION.maxAgeMs;
    const needed = typeof oldest === "string" ? Date.parse(oldest) : aged;
    if (Number.isNaN(needed)) return;
    for (const name of readdirSync(dir)) {
      const file = path.join(dir, name);
      if (name.startsWith("tool-journal-") && statSync(file).mtimeMs < Math.min(aged, needed))
        rmSync(file, { recursive: true, force: true });
    }
  } catch {
    /* no journal yet, or a file that cannot be read now: the next start looks again */
  }
}
