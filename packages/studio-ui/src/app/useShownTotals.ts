// The shown run's totals, for the map's cards (integrator wiring, STUDIO-10X §6.5 and calm rule 16): one concern. The
// figures are the server's `GET /studio/v1/runs/{runId}/totals` (lane L3), the same numbers every other surface reads,
// so a card's own time and a person's wait are never worked out on the page. They are read only when the server
// advertises `run-totals` (calm rule 5: without it no card shows a time), again at each new checkpoint and status of
// the run, and a figure from another run is never returned. A card's occurrence is counted over the run's record, so
// the steps are the ones the story counts (run/run-totals.ts shownTotals): an attempt a stop cut short, then continued,
// is not the card's.

import { useMemo } from "react";
import { getRunTotals, type StudioRunTotals } from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";
import { shownTotals } from "../run/run-totals.js";
import { useLoad } from "./hooks.js";

/** `info.capabilities` names it when the server serves run totals. */
export const RUN_TOTALS_CAPABILITY = "run-totals";

/**
 * The totals of `runId` as last read, or undefined while there are none for it.
 * `moment` changes whenever the run has moved on (its status and checkpoint count), so a finished step's time shows.
 */
export function useShownTotals(runId: string | undefined, moment: string): StudioRunTotals | undefined {
  const { connection } = useConnection();
  const able = runId !== undefined && connection.info?.capabilities.includes(RUN_TOTALS_CAPABILITY) === true;
  const totals = useLoad(`totals:${able ? runId : ""}:${moment}`,
    (api) => (able ? getRunTotals(api, runId) : Promise.resolve(undefined)));
  const value = totals.state === "ready" && totals.value !== undefined && totals.value.runId === runId ? totals.value : undefined;
  return useMemo(() => (value === undefined ? undefined : shownTotals(value)), [value]);
}
