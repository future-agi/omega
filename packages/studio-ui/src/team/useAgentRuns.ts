// The agent runs a turn's tool steps started: one concern, reading. They come from the run's `events` stream from the
// start (the stored part replays from the run's durable log, then live events follow): each valid `studio.agent_run`
// event is folded in, one entry per agent run, in the order they started. Nothing is made up.

import { useMemo } from "react";
import { foldStudioAgentRuns, studioAgentRunOfFrame, type StudioAgentRun } from "@omega/studio-protocol/client";
import { useFrameItems } from "../tree/useFrameItems.js";

/** The agent runs `runId`'s tool steps started, as recorded so far; none read without a connection. */
export function useAgentRuns(runId: string): readonly StudioAgentRun[] {
  const { items } = useFrameItems({ runId, mode: "events", read: studioAgentRunOfFrame, same: () => false });
  return useMemo(() => foldStudioAgentRuns(items), [items]);
}
