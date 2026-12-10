// The run bar (UX spec §3.1, §4.6): the entry, the run's status as icon and word, and exactly one action for
// that status: Run (primary) before a run, Cancel (secondary) while it runs, Review (primary) while it waits for a
// decision, Continue (primary) when it is interrupted or paused, New run (secondary) once it has ended. A selected run
// not read yet shows neither (only why the entry cannot run now, when it cannot). A selected run that is gone (deleted, here or elsewhere, or not on this server) shows no
// status and none of its actions: it says so, and offers Run, as before a run.
// An entry that cannot run now (`notRunnable`: the server cannot run it, or its file does not load) is offered no Run,
// and a run of it that ended, stopped or waits no New run, Continue or Review, which omega dev would refuse; one that
// still runs keeps Cancel. Why is said in one place, the action's own, before a run and with one open alike (beside
// Cancel while one runs), so it never moves across the bar as a run is read.

import type { ReactElement, ReactNode } from "react";
import { Icon } from "../icons/icons.js";
import type { RunModel } from "./run-model.js";
import type { RunGone } from "./useRun.js";
import { isRejectedRun, isRunContinuable, isRunExecuting, REJECTED_LOOK, runStatusLook, type RunPhase } from "./status.js";
import { StatusMark } from "./StatusMark.js";
import { GatewayEvidencePanel } from "../gateway-evidence/GatewayEvidence.js";
import { problemLine } from "../deployment/stop-words.js";
import { shortId } from "../util/shared-guards.js";

export interface RunBarProps {
  readonly title: string;
  readonly run: RunModel | undefined;
  /** A run is selected but not read yet: no status and no action until it is. */
  readonly loading?: boolean;
  /** The selected run is gone: deleted (with its thread) or not on this server. */
  readonly gone?: RunGone | undefined;
  readonly inputOpen: boolean;
  readonly busy: boolean;
  readonly reconnecting: boolean;
  readonly problem: string | undefined;
  readonly onOpenInput: () => void;
  readonly onCancel: () => void;
  readonly onContinue: () => void;
  readonly onNewRun: () => void;
  /** One quiet note about the run (it ran on an older graph). */
  readonly note?: ReactNode;
  /**
   * Why the entry cannot run now (run/runnable.ts, or its file does not load): said where the action goes, before a run
   * and with one open, and nothing omega dev would refuse is offered (no Run, New run, Continue or Review); a run that
   * still runs keeps its Cancel beside it.
   */
  readonly notRunnable?: string | undefined;
  /** Opens the DECISION panel of a run that waits for one (its action is Review while the panel is closed). */
  readonly onReview?: () => void;
  readonly decisionOpen?: boolean;
  /** The ⋯ menu (it draws nothing when none of its items applies). */
  readonly menu?: ReactNode;
  /** The run preset choice (presets/PresetPicker), beside the entry's name. */
  readonly preset?: ReactNode;
  /** Datasets and the experiment this page started (datasets/DatasetsLink), after the preset choice. */
  readonly datasets?: ReactNode;
}

export function RunBar(props: RunBarProps): ReactElement {
  const { title, run } = props;
  return (
    <div className="run-bar" data-testid="run-bar">
      <div className="run-bar-main">
        <h1 className="run-title">{title}</h1>
        {props.preset}
        {props.datasets}
        {run !== undefined && <span className="run-name" title={run.runId}>run {shortId(run.runId)}</span>}
        {run !== undefined && (
          <span className="run-status" data-testid="run-status" data-status={run.status} role="status"
            {...(isRejectedRun(run.status, run.view) ? { "data-rejected": "true" } : {})}>
            <StatusMark look={isRejectedRun(run.status, run.view) ? REJECTED_LOOK : runStatusLook(run.status)} />
          </span>
        )}
        {run !== undefined && props.note}
        {run === undefined && props.loading === true && <span className="quiet" data-testid="run-loading">Loading the run…</span>}
        {run === undefined && props.gone !== undefined && (
          <span className="quiet run-gone" data-testid="run-gone" data-gone={props.gone}>{GONE_WORDS[props.gone]}</span>
        )}
      </div>
      <div className="run-bar-side">
        {props.reconnecting && <span className="quiet" data-testid="reconnecting">Reconnecting…</span>}
        {props.problem !== undefined && <span className="problem" role="alert" data-testid="run-problem">{problemLine("Something went wrong", props.problem)}</span>}
        {
          // Why it cannot run now, in the action's place whatever the run (not read yet, running, stopped, waiting or
          // ended); only a run that still runs keeps an action beside it, its Cancel (stopping it needs no code).
          props.notRunnable !== undefined ? (
            <>
              <span className="quiet" data-testid="not-runnable">{props.notRunnable}</span>
              {run !== undefined && isRunExecuting(run.status) && <RunAction {...props} />}
            </>
          )
            : run === undefined && props.loading === true ? null
              : <RunAction {...props} />}
        {props.menu}
      </div>
      {props.problem !== undefined && run !== undefined && !props.inputOpen && <GatewayEvidencePanel runId={run.runId} />}
    </div>
  );
}

/** The one action the run bar offers for a status (pure): none while the input or the DECISION panel already shows it. */
export type RunActionKind = "run" | "cancel" | "review" | "continue" | "new-run";

export function runActionFor(status: RunPhase | undefined, panels: { readonly inputOpen: boolean; readonly decisionOpen: boolean }): RunActionKind | null {
  if (status === undefined) return panels.inputOpen ? null : "run";
  if (isRunExecuting(status)) return "cancel";
  if (status === "waiting") return panels.decisionOpen ? null : "review";
  return isRunContinuable(status) ? "continue" : "new-run";
}

function RunAction({ run, inputOpen, busy, onOpenInput, onCancel, onContinue, onNewRun, onReview, decisionOpen }: RunBarProps): ReactElement | null {
  const action = runActionFor(run?.status, { inputOpen, decisionOpen: decisionOpen === true || onReview === undefined });
  switch (action) {
    case null: return null;
    case "run": return <button type="button" className="button" data-variant="primary" data-testid="run-action" onClick={onOpenInput}>Run</button>;
    case "cancel":
      return (
        <button type="button" className="button" data-variant="secondary" data-testid="run-action" onClick={onCancel} disabled={busy}
          aria-keyshortcuts="Meta+. Control+.">
          <Icon name="stop" /> Cancel
        </button>
      );
    case "review": return <button type="button" className="button" data-variant="primary" data-testid="run-action" onClick={onReview}>Review</button>;
    case "continue":
      return <button type="button" className="button" data-variant="primary" data-testid="run-action" onClick={onContinue} disabled={busy}>Continue</button>;
    case "new-run": return <button type="button" className="button" data-variant="secondary" data-testid="run-action" onClick={onNewRun}>New run</button>;
  }
}

const GONE_WORDS: Readonly<Record<RunGone, string>> = { deleted: "This run was deleted.", "rolled-back": "This run was rolled back.", "not-found": "This run was not found." };

