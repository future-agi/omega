// What stays of an attempt that is over: one concern. A subagent's end and a run that an asked agent started can arrive after
// the attempt that started them, so its two hooks are kept for a while (worker/attempts.ts). A function keeps alive everything
// that was written beside it, and beside those hooks that was the whole run: its steps, its checkpoints and its events. So
// the hooks are made here, where nothing of the run is, and they let go of the run once it is stored.

import type { AgentWorkflowStreamEvent, JsonObject } from "@omega/core";
import type { StudioContentLane } from "@omega/studio-protocol";
import type { StudioRunRegistry } from "../active-runs.js";
import { askedRunLaneEvent, contentLaneEvent } from "../content-lane/content-lane.js";
import { redactStudioValue, type StudioSecretSet } from "../http/redaction.js";
import type { StudioPriceLookup } from "../prices/price-book.js";
import { pricedCallEvent } from "../prices/priced-event.js";
import { keepLateSubagentEnd } from "../subagents/late-events.js";
import type { StudioAskedRunRecorder, StudioAskedRunStore } from "./asked-run-store.js";
import type { StudioAttemptRecorder } from "./async-checkpoint-persistence.js";
import { forgetRecorded } from "./recorded-progress.js";
import { StudioRunOwnershipLost } from "./run-index.js";

type EventHook = (event: AgentWorkflowStreamEvent) => void | Promise<void>;

/** The attempt's hook for an event that comes after its runner returned. */
export interface StudioLateEvents {
  readonly onEvent: EventHook;
  /** Until the run is stored, such an event goes the way of every other one, through `hook`. */
  through(hook: EventHook): void;
}

/** What Studio hands a worker's app beside the options that are part of its API. */
export interface StudioLateEventsOption {
  readonly studioLateEvents?: StudioLateEvents;
}

/** Whether the runner of an attempt returned (or threw). */
export interface StudioAttemptStanding {
  returned: boolean;
}

export interface StudioLateParts {
  readonly registry: StudioRunRegistry;
  readonly recorder: StudioAttemptRecorder;
  readonly standing: StudioAttemptStanding;
  readonly contentLane: StudioContentLane;
  readonly prices: StudioPriceLookup | undefined;
}

/**
 * Whether the log refused `event` because the attempt settled, and the event is a subagent's end of that run, which is then
 * kept aside (subagents/late-events.ts). Any other error, and the same refusal while the runner still runs (another attempt
 * took the run over), fails the attempt.
 */
export function keptLate(
  { registry, recorder, standing }: Pick<StudioLateParts, "registry" | "recorder" | "standing">,
  error: unknown,
  event: AgentWorkflowStreamEvent,
): boolean {
  return (
    standing.returned &&
    error instanceof StudioRunOwnershipLost &&
    recorder.runId !== undefined &&
    error.runId === recorder.runId &&
    keepLateSubagentEnd(registry, event, recorder.runId)
  );
}

/** The hook for late events, and `over`: the run is stored, or given up, and nothing of it is needed here any more. */
export function lateEvents({
  registry,
  recorder,
  standing,
  contentLane,
  prices,
}: StudioLateParts): StudioLateEvents & {
  over(): void;
} {
  const parts = { registry, recorder, standing };
  const tooLate = async (given: AgentWorkflowStreamEvent): Promise<void> => {
    const event = contentLaneEvent(pricedCallEvent(given, prices), contentLane);
    if (event === undefined) return;
    try {
      await recorder.record(event);
    } catch (error) {
      if (!keptLate(parts, error, event)) throw error;
    }
  };
  let hook: EventHook = tooLate;
  let over = false;
  return {
    onEvent: (event) => hook(event),
    through: (whole) => {
      if (!over) hook = whole;
    },
    over: () => {
      over = true;
      hook = tooLate;
      forgetRecorded(recorder);
    },
  };
}

export interface StudioAskedRunParts extends StudioLateParts {
  readonly store: StudioAskedRunStore;
  /** The attempt's own id. */
  readonly attempt: string;
  readonly secrets: StudioSecretSet | undefined;
}

/** Records the runs of the agents this attempt asks. */
export function askedRunRecorder({
  store,
  attempt,
  registry,
  recorder,
  standing,
  contentLane,
  prices,
  secrets,
}: StudioAskedRunParts): StudioAskedRunRecorder {
  return async (update) => {
    const parentId = recorder.runId;
    if (parentId === undefined || registry.abandoned) return false;
    if (update.kind === "start") {
      const { run } = update;
      const origin = { ...run.askedBy };
      const question = Object.hasOwn(origin, "question") ? origin.question : undefined;
      delete origin.question;
      // A worker's content settings cannot override the serving lane or masking source.
      const askedBy =
        contentLane !== "off" && typeof question === "string"
          ? { ...origin, question: redactStudioValue(question, secrets) }
          : origin;
      if (Object.hasOwn(update, "nested") && update.nested === true) {
        // The store binds the caller to its root and attempt, even if that attempt settled.
        if (askedBy.runId === parentId) return false;
        update = { ...update, run: { ...run, askedBy } };
      } else {
        if (standing.returned) return false;
        update = { kind: "start", run: { ...run, askedBy: { ...askedBy, runId: parentId } } };
      }
    } else {
      const event = pricedCallEvent(update.event as unknown as AgentWorkflowStreamEvent, prices);
      const laned = askedRunLaneEvent(event, contentLane);
      if (laned === undefined) return true;
      update = { ...update, event: redactStudioValue(laned, secrets) as unknown as JsonObject };
    }
    return store.record(parentId, attempt, update);
  };
}
