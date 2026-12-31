// A server's own say over the timed clean-up (store/retention.ts, store/retention-url.ts): one concern, whether it keeps
// everything, and what it is told once runs were removed.
import type { StudioRetentionPolicy } from "./retention.js";

/** `off` keeps every run and chat; `on` or unset applies the rule. */
export const RETENTION_ENV = "OMEGA_STUDIO_RETENTION";

/** Nothing is ever old enough or too much. The passes still run: they also sweep what no run needs any more. */
export const KEEP_ALL_RUNS: StudioRetentionPolicy = {
  maxAgeMs: Number.POSITIVE_INFINITY,
  maxBytes: Number.POSITIVE_INFINITY,
};

/** What one clean-up removed, all of its passes together. */
export interface StudioRetentionRemoval {
  /** When its last pass ran. */
  readonly at: string;
  /** The runs that are gone, a removed chat's turns among them. */
  readonly runs: number;
  /** True for the clean-up at the server's start, false for one while it runs. */
  readonly atStart: boolean;
}

/** Whether this server keeps everything: its start option, else the environment, where any value but `on`, `off` and an empty one throws. */
export function keepsAllRuns(
  given: boolean | undefined,
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  if (given !== undefined) return given;
  const value = Object.hasOwn(env, RETENTION_ENV)
    ? env[RETENTION_ENV]?.trim().toLowerCase()
    : undefined;
  if (value === undefined || value === "" || value === "on") return false;
  if (value === "off") return true;
  // A mistyped "off" must not cost anybody their chats.
  throw new TypeError(`${RETENTION_ENV} must be on or off.`);
}

/** Counts the runs the passes of one clean-up remove and tells it once, also when a later pass failed. */
export class RemovalCount {
  private runs = 0;
  private at = "";
  constructor(private readonly atStart: boolean) {}
  add(report: { readonly at: string; readonly deletedRunIds: readonly string[] }): void {
    this.runs += report.deletedRunIds.length;
    this.at = report.at;
  }
  tell(listener: ((removal: StudioRetentionRemoval) => void) | undefined): void {
    if (this.runs === 0) return;
    try {
      listener?.({ at: this.at, runs: this.runs, atStart: this.atStart });
    } catch {
      /* a listener's own failure never stops retention */
    }
  }
}
