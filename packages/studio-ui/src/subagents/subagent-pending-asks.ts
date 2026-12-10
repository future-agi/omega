// The spawn calls that wait for a person, read from the waiting list (changes/ProjectProvider.tsx): one concern. The
// Subagents panel lists them under "Waiting for you" (subagent-pending.tsx) and the turn's chip counts them
// (subagent-chip.tsx); both read them here, so neither loads the other's code.

import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { useWaiting } from "../changes/ProjectProvider.js";
import { SUBAGENT_SPAWN_TOOLS } from "./spawn-tools.js";

/** The focus that asks the Subagents panel to open at its "Waiting for you" section. */
export const WAITING_FOCUS = "waiting";

/** The pending spawn calls of `runId` (else of every run of `threadId`): the panel's empty words stay away while one waits. */
export function usePendingSpawnAsks(runId: string | undefined, threadId: string | undefined): StudioInterrupt[] {
  const waiting = useWaiting();
  if (runId === undefined && threadId === undefined) return [];
  return waiting.decisions.filter((item) => item.kind === "tool" && item.status === "pending" && item.tool != null
    && SUBAGENT_SPAWN_TOOLS.has(item.tool.toolName) && waiting.known[item.id]?.status !== "resolved"
    && (runId !== undefined ? item.runId === runId : item.threadId === threadId));
}
