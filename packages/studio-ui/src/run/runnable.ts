// Whether the page may offer a Run for an entry: one concern. The server says, per entry, whether it can run it
// (`runnable`); one it cannot is shown and never offered a Run, an input form or a Run shortcut, and the run bar says
// why in one quiet line with the fix. Before the entry is read nothing is said either way. An agent entry chats
// when the project exports an app (createOmega) beside it; a workflow or team without one has nothing to run it on.

import type { StudioEntry } from "@omega/studio-protocol/client";

export const AGENT_NOT_RUNNABLE = "Shown only: to chat with this agent, export an app (createOmega) beside it.";
export const NO_APP_NOT_RUNNABLE = "Shown only: its module exports no app (createOmega) to run it with.";

/** Why the entry cannot run here, or undefined when it can (or is not read yet). */
export function notRunnableReason(entry: Pick<StudioEntry, "kind" | "runnable" | "status"> | undefined): string | undefined {
  if (entry === undefined || entry.runnable || entry.status !== "ready") return undefined;
  return entry.kind === "agent" ? AGENT_NOT_RUNNABLE : NO_APP_NOT_RUNNABLE;
}
