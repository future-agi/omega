// The filters behind "More filters" of the runs list, without their fields (RunsMoreFilters.tsx): what the server is asked, and
// one chip for each one in use, so that a list never leaves runs out without saying why, also while the fields are closed.
import type { ReactElement } from "react";
import type { StudioRunListQuery } from "@omega/studio-protocol/client";
import { RUNS_STARTED, runsFilterOf, type RunsFilter } from "../router/routes.js";
import { monitorGroupLabel } from "../monitor/monitor-model.js";
import { DELETED_PROJECT, NO_PROJECT } from "./runs-frame.js";

export const STARTED_WORDS: Readonly<Record<string, string>> = {
  "1h": "Last hour",
  "24h": "Last 24 hours",
  "7d": "Last 7 days",
  "30d": "Last 30 days",
};

/** A model, or "No model recorded" for the runs without one, in Monitor's words. */
export const modelWords = (model: string): string => monitorGroupLabel(model, "model");
/** An agent by its name; "(none)" is the server's word for the runs that no agent of this project started. */
export const agentWords = (entry: string, names: ReadonlyMap<string, string>): string =>
  entry === "(none)" ? "No agent" : (names.get(entry) ?? entry);

/** What the server is asked for these filters. "Last hour" and the like count from `now`. The server knows no "no project" and no "deleted project". */
export function runsListQuery(filter: RunsFilter, now: number): StudioRunListQuery {
  const { started, project, ...asked } = filter;
  return Object.fromEntries(
    Object.entries({
      ...asked,
      project: project === NO_PROJECT || project === DELETED_PROJECT ? "" : project,
      ...(started === ""
        ? {}
        : { since: new Date(now - (RUNS_STARTED[started] ?? 0)).toISOString() }),
    }).filter(([, value]) => value !== ""),
  );
}

/** An instant on the reader's own clock. */
const instantWords = (iso: string): string =>
  new Date(iso).toLocaleString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });

function startedWords({ started, since, until }: RunsFilter): string {
  if (started !== "") return STARTED_WORDS[started] ?? started;
  if (until === "") return `from ${instantWords(since)}`;
  return since === ""
    ? `before ${instantWords(until)}`
    : `${instantWords(since)} to ${instantWords(until)}`;
}

export interface RunsFilterChip {
  readonly id: string;
  readonly label: string;
  /** The change that takes this filter off. */
  readonly off: Partial<RunsFilter>;
}

/** The filters in use that Status and Project do not show themselves. */
export function runsFilterChips(
  filter: RunsFilter,
  names: ReadonlyMap<string, string>,
): readonly RunsFilterChip[] {
  const { started, since, until, entry, model, feedbackKey, feedbackValue } = filter;
  return [
    ...(started + since + until === ""
      ? []
      : [
          {
            id: "started",
            label: `Started: ${startedWords(filter)}`,
            off: { started: "", since: "", until: "" },
          },
        ]),
    ...(entry === ""
      ? []
      : [{ id: "entry", label: `Agent: ${agentWords(entry, names)}`, off: { entry: "" } }]),
    ...(model === ""
      ? []
      : [{ id: "model", label: `Model: ${modelWords(model)}`, off: { model: "" } }]),
    ...(feedbackKey === ""
      ? []
      : [
          {
            id: "feedback",
            label: `Feedback: ${feedbackKey}${feedbackValue === "" ? "" : ` = ${feedbackValue}`}`,
            off: { feedbackKey: "", feedbackValue: "" },
          },
        ]),
  ];
}

export function RunsFiltersInUse({
  chips,
  choose,
  clear,
}: {
  readonly chips: readonly RunsFilterChip[];
  readonly choose: (change: Partial<RunsFilter>) => void;
  readonly clear: () => void;
}): ReactElement | null {
  if (chips.length === 0) return null;
  // The press does not take the focus from a field that still holds typed text: leaving it would take the text, move the chips
  // and let the press end beside the button.
  const stay = (event: { preventDefault: () => void }) => event.preventDefault();
  return (
    <div className="runs-filters">
      <ul className="runs-chips" aria-label="Filters in use" data-testid="runs-filter-chips">
        {chips.map(({ id, label, off }) => (
          <li key={id} className="runs-chip" data-chip={id}>
            <span className="runs-chip-words">{label}</span>
            <button
              type="button"
              className="runs-chip-clear"
              data-testid={`runs-chip-remove-${id}`}
              aria-label={`Remove filter ${label}`}
              title="Remove this filter"
              onMouseDown={stay}
              onClick={() => choose(off)}
            >
              ×
            </button>
          </li>
        ))}
      </ul>
      <button
        type="button"
        className="link-button"
        data-testid="runs-filters-clear"
        onMouseDown={stay}
        onClick={clear}
      >
        Clear all filters
      </button>
    </div>
  );
}
