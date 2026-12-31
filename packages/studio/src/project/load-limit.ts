// How long a module of the project may take to load: one concern. A module that waits for something while it is imported (an
// `await fetch(...)` at its top, to a server that does not answer) would keep every other entry waiting too. After the limit
// it is that entry's own load error, and the entries after it are loaded. Only `omega dev` has a limit (worker/host.ts): a server that
// serves gives a slow module the time it takes, since no save would load it again.

import type { StudioEntryLoadError } from "@omega/studio-protocol";

export const DEFAULT_IMPORT_LIMIT_MS = 30_000;
/** Once one module took too long, each later one gets this part of the limit: requests wait a minute for the worker, not one per module. */
const LATER_PART = 6;
/** The limit is counted in so many steps. */
const STEPS = 30;

export class StudioLoadTooLong extends Error {
  constructor(readonly limitMs: number) {
    super(`It did not finish loading within ${seconds(limitMs)}.`);
    this.name = "StudioLoadTooLong";
  }
}

export interface StudioLoadWait {
  /** Rejects with StudioLoadTooLong once the limit is over; never settles otherwise. Absent without a limit. */
  readonly over?: Promise<never>;
  end(): void;
}

export class StudioLoadLimit {
  private exceeded = false;

  /** `limitMs`: absent, a module may take as long as it needs. */
  constructor(private readonly limitMs?: number) {}

  begin(): StudioLoadWait {
    if (this.limitMs === undefined) return { end: () => undefined };
    const limitMs = this.exceeded ? this.limitMs / LATER_PART : this.limitMs;
    let timer: ReturnType<typeof setInterval> | undefined;
    const over = new Promise<never>((_, reject) => {
      // Steps, not one timer: while a large project is compiled and run, the process is busy and no step passes. Only waiting counts.
      let left = STEPS;
      timer = setInterval(() => {
        left -= 1;
        if (left > 0) return;
        clearInterval(timer);
        this.exceeded = true;
        reject(new StudioLoadTooLong(limitMs));
      }, limitMs / STEPS);
    });
    void over.catch(() => undefined);
    return { over, end: () => clearInterval(timer) };
  }
}

export function tooLongLoadError(
  error: StudioLoadTooLong,
  entry: { readonly id: string; readonly module: string },
): StudioEntryLoadError {
  return {
    code: "module_failed",
    message: `Entry "${entry.id}": ${entry.module} did not finish loading within ${seconds(error.limitMs)}.`,
    hint: "Something that it, or a file it imports, waits for while it is loaded did not answer: often an `await` at the top of the file. Move it into the function that needs it. Saving a file, or a new start, tries again.",
  };
}

function seconds(ms: number): string {
  const count = Math.round(ms / 100) / 10;
  return `${count} second${count === 1 ? "" : "s"}`;
}
