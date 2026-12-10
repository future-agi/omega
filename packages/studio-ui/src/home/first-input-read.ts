// What one read of a run says of its first input's words (first-inputs.ts keeps it): one concern. A run's input is
// recorded with its first step, and a run read before that step finished has no steps yet (the server's live snapshot
// starts empty), so that read says nothing yet; only a run that has a step, or has ended, says what its words are.

import type { StudioRunView } from "@omega/studio-protocol/client";
import { ranInput } from "../story/shown-input.js";
import { runInput } from "./agent-input.js";
import { inputTitle } from "./conversation-title.js";

/** Statuses after which a run records no further step: its input is what its steps say, or there is none. */
const ENDED: ReadonlySet<string> = new Set(["succeeded", "failed", "cancelled"]);

/**
 * The words of `run`'s first input: a string, null when the input has no words to show, or undefined when the run has
 * not recorded its first step yet and may still (running, waiting, paused or interrupted): not known, so read it again.
 */
export function firstInputRead(run: Pick<StudioRunView, "status" | "steps" | "lineage">): string | null | undefined {
  if ((run.steps?.length ?? 0) === 0 && !ENDED.has(run.status)) return undefined;
  // A fork reads as the input it ran with: an input step it edited, or took over edited from the run it came from.
  return inputTitle(ranInput(run)?.value ?? runInput(run)) ?? null;
}
