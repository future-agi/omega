import type { StudioInterrupt } from "@omega/studio-protocol";
import { reviewerNotesForThread } from "../content-lane/reviewer-notes.js";
import type { StudioServerState } from "../routes/route.js";

/** Mask copies in the public interrupt, in addition to the row's own decision projection. */
export async function readInterruptView(state: StudioServerState, interrupt: StudioInterrupt): Promise<StudioInterrupt> {
  const notes = await reviewerNotesForThread(state, { runId: interrupt.runId, threadId: interrupt.threadId });
  return notes?.redact(interrupt) ?? interrupt;
}
