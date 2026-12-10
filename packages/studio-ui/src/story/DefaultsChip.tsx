// "Defaults on" on the answer's meta line: the provider defaults the turn's model calls applied, one click from the
// answer. It opens the Provider defaults row the step's call card shows (each default and how to turn it off) under the
// line. "Defaults off" when the calls applied none and some were turned off; "Defaults on · 1 off" when some are on and
// some were turned off. A Chat reply also shows the reasoning summary its calls returned, closed, under the reply.

import { useEffect, useState, type ReactElement } from "react";
import type { StudioAppliedDefaults } from "@omega/studio-protocol/client";
import { ProviderDefaults, ReasoningSummary } from "../calls/ProviderDefaults.js";
import { useConnection, useOptionalConnection } from "../connection/ConnectionProvider.js";
import { runDefaults, runReasoningSummary } from "./run-defaults.js";
import { useStepCalls } from "./useStepCalls.js";

/** A settled turn's chip: its agent steps' calls are read once (again when the run moves); nothing without a connection. */
export function TurnDefaults({ runId, nodeIds, changed }: { readonly runId: string; readonly nodeIds: readonly string[]; readonly changed: string }): ReactElement | null {
  return useOptionalConnection() === undefined ? null : <ReadDefaults runId={runId} nodeIds={nodeIds} changed={changed} />;
}

/** A Chat reply's chip: the run's agent steps are read from the run, then their calls. */
export function RunDefaultsChip({ runId }: { readonly runId: string }): ReactElement | null {
  return useOptionalConnection() === undefined ? null : <ReadRunDefaults runId={runId} />;
}

function ReadRunDefaults({ runId }: { readonly runId: string }): ReactElement | null {
  const nodeIds = useRunAgentSteps(runId, runId);
  return nodeIds.length === 0 ? null : <ReadDefaults runId={runId} nodeIds={nodeIds} changed={runId} />;
}

/** The node ids of a run's agent steps, read from the run (again when `changed` moves); none until read. */
function useRunAgentSteps(runId: string, changed: string): readonly string[] {
  const { connection, epoch } = useConnection();
  const [nodeIds, setNodeIds] = useState<readonly string[]>([]);
  useEffect(() => {
    let alive = true;
    connection.call((api) => api.getRun(runId)).then((view) => {
      if (alive) setNodeIds(view.steps.filter((step) => step.kind === "agent").map((step) => step.nodeId));
    }, () => undefined);
    return () => { alive = false; };
  }, [connection, epoch, runId, changed]);
  return nodeIds;
}

/**
 * A Chat reply's reasoning summary, closed, under the reply: the summary its agent steps' model calls returned, read the
 * way the Calls list reads them (the same text, masked the same way). Nothing without a connection or a summary.
 */
export function RunReasoningSummary({ runId, changed }: { readonly runId: string; readonly changed: string }): ReactElement | null {
  return useOptionalConnection() === undefined ? null : <ReadRunReasoningSummary runId={runId} changed={changed} />;
}

function ReadRunReasoningSummary({ runId, changed }: { readonly runId: string; readonly changed: string }): ReactElement | null {
  const nodeIds = useRunAgentSteps(runId, changed);
  const summary = runReasoningSummary(useStepCalls(runId, nodeIds, true, changed));
  return summary === undefined ? null : <ReasoningSummary text={summary} testId="chat-reasoning-summary" />;
}

function ReadDefaults({ runId, nodeIds, changed }: { readonly runId: string; readonly nodeIds: readonly string[]; readonly changed: string }): ReactElement | null {
  const defaults = runDefaults(useStepCalls(runId, nodeIds, true, changed));
  return defaults === undefined ? null : <DefaultsChip applied={defaults.applied} />;
}

/** "Defaults on", "Defaults on · 1 off" when some were turned off too, "Defaults off" when none are on. */
export function defaultsChipWords(applied: StudioAppliedDefaults): string {
  const on = applied.contextManagement.length > 0 || applied.cacheTtl !== undefined || applied.serverTools.length > 0
    || applied.reasoningSummary !== undefined || applied.serviceTier !== undefined || applied.betas.length > 0;
  if (!on) return "Defaults off";
  return applied.optedOut.length === 0 ? "Defaults on" : `Defaults on · ${applied.optedOut.length} off`;
}

/** The chip's title: what it shows, and how many defaults were turned off. */
function defaultsChipTitle(applied: StudioAppliedDefaults): string {
  const off = applied.optedOut.length;
  const base = "The provider defaults this turn's model calls applied";
  return off === 0 ? base : `${base}; ${off} ${off === 1 ? "default was" : "defaults were"} turned off`;
}

export function DefaultsChip({ applied }: { readonly applied: StudioAppliedDefaults }): ReactElement {
  const [open, setOpen] = useState(false);
  return (
    <>
      <span className="run-line-part run-defaults">
        <button type="button" className="run-defaults-chip" data-testid="run-defaults" aria-expanded={open} onClick={() => setOpen(!open)}
          title={defaultsChipTitle(applied)}>{defaultsChipWords(applied)}</button>
      </span>
      {open && <div className="run-defaults-row" data-testid="run-defaults-row"><ProviderDefaults applied={applied} open /></div>}
    </>
  );
}
