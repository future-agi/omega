// The fields behind "More filters" of the runs list: when a run started, its agent, its model and its feedback. Each choice is
// taken at once, a text when the person leaves its field or presses Enter. The agents are the project's; the models and the
// feedback keys are the ones its runs of the last 30 days have (the read Monitor makes).
import { useEffect, useState, type ReactElement } from "react";
import { STUDIO_RUN_FEEDBACK_LIMITS } from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";
import {
  monitorBrowserZone,
  monitorDateToInput,
  monitorInputToDate,
} from "../monitor/monitor-time.js";
import { RUNS_STARTED } from "../router/routes.js";
import { agentWords, modelWords, STARTED_WORDS } from "./runs-filters.js";
import { MORE_FILTERS_ID } from "./runs-frame.js";
import type { RunsMoreFiltersProps } from "./runs-more-menu.js";

const BETWEEN = "between",
  MONTH = RUNS_STARTED["30d"]!;
/** A year that is still being typed ("0202") is no date yet. */
const FIRST_YEAR = Date.parse("2000-01-01T00:00:00Z");

interface Used {
  readonly models: readonly string[];
  readonly keys: readonly string[];
  readonly problem?: string;
}

type Connection = ReturnType<typeof useConnection>["connection"];

/**
 * The models and feedback keys of the last 30 days' runs, the most used first. The server reads every one of those runs for
 * it, so the answer is kept for as long as the page is open; one that failed is not.
 */
const kept = new WeakMap<Connection, { readonly epoch: number; readonly used: Promise<Used> }>();
function readUsed(connection: Connection, epoch: number): Promise<Used> {
  const known = kept.get(connection);
  if (known?.epoch === epoch) return known.used;
  const today = Date.now();
  const used = connection
    .call((api) =>
      api.getRunAnalytics({
        since: new Date(today - MONTH).toISOString(),
        until: new Date(today).toISOString(),
        bucket: "day",
        by: "model",
      }),
    )
    .then(({ buckets }): Used => {
      const models = new Map<string, number>(),
        keys = new Map<string, number>();
      for (const { groups, total } of buckets) {
        for (const { key, runs } of groups) models.set(key, (models.get(key) ?? 0) + runs);
        for (const { key, count } of total.feedback) keys.set(key, (keys.get(key) ?? 0) + count);
      }
      const names = (counts: ReadonlyMap<string, number>) =>
        [...counts].sort((a, b) => b[1] - a[1]).map(([name]) => name);
      return { models: names(models), keys: names(keys) };
    });
  kept.set(connection, { epoch, used });
  used.catch(() => {
    if (kept.get(connection)?.used === used) kept.delete(connection);
  });
  return used;
}

function useUsed(): Used | undefined {
  const { connection, epoch } = useConnection();
  const [used, setUsed] = useState<Used>();
  useEffect(() => {
    let live = true;
    const show = (next: Used) => {
      if (live) setUsed(next);
    };
    readUsed(connection, epoch).then(show, (error: unknown) =>
      show({
        models: [],
        keys: [],
        problem: error instanceof Error ? error.message : String(error),
      }),
    );
    return () => {
      live = false;
    };
  }, [connection, epoch]);
  return used;
}

/** Every agent of the project, by its id; two with one name are told apart by their ids. */
function useAgents(): ReadonlyMap<string, string> {
  const { connection, epoch } = useConnection();
  const [agents, setAgents] = useState<ReadonlyMap<string, string>>(new Map());
  useEffect(() => {
    let live = true;
    connection
      .call((api) => api.entries())
      .then(({ entries }) => {
        const same = (label: string) => entries.filter((entry) => entry.label === label).length > 1;
        if (live)
          setAgents(
            new Map(
              entries.map(({ id, label }) => [
                id,
                !label ? id : same(label) ? `${label} (${id})` : label,
              ]),
            ),
          );
      })
      .catch(() => {
        /* a chosen agent stays offered, by its id */
      });
    return () => {
      live = false;
    };
  }, [connection, epoch]);
  return agents;
}

/** The instant of a time field: the filter's own while nothing is typed, "" for an empty one, undefined for what is no time (yet), or one that this clock skips. */
function instantOf(
  typed: string | null | undefined,
  iso: string,
  zone: string,
): string | undefined {
  if (typed === undefined) return iso;
  if (typed === null || typed === "") return typed ?? undefined;
  const read = monitorInputToDate(typed, zone);
  return read === null || Date.parse(read) < FIRST_YEAR ? undefined : read;
}

/** A text that is taken when the person leaves the field, presses Enter or picks an offered one; it follows a filter that changes elsewhere (its chip, Back). */
function TextField({
  label,
  value,
  testId,
  placeholder,
  title,
  offered = [],
  maxLength,
  take,
}: {
  readonly label: string;
  readonly value: string;
  readonly testId: string;
  readonly placeholder: string;
  readonly title?: string;
  readonly offered?: readonly string[];
  readonly maxLength: number;
  readonly take: (value: string) => void;
}): ReactElement {
  const [draft, setDraft] = useState({ value, text: value });
  const text = draft.value === value ? draft.text : value;
  // What was typed is forgotten as soon as the filter changes, or it would stand here again once the filter is taken off.
  if (draft.value !== value) setDraft({ value, text });
  const done = () => {
    if (text.trim() !== value) take(text.trim());
  };
  return (
    <>
      <input
        className="filter runs-filter-text"
        type="text"
        aria-label={label}
        placeholder={placeholder}
        title={title}
        value={text}
        data-testid={testId}
        list={`${testId}-offered`}
        maxLength={maxLength}
        onChange={(event) => {
          const next = event.target.value;
          setDraft({ value, text: next });
          if (offered.includes(next)) take(next);
        }}
        onBlur={done}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing) done();
        }}
      />
      <datalist id={`${testId}-offered`}>
        {offered.map((item) => (
          <option key={item} value={item} />
        ))}
      </datalist>
    </>
  );
}

export function RunsMoreFilters({ filter, choose }: RunsMoreFiltersProps): ReactElement {
  const { started, since, until, entry, model, feedbackKey, feedbackValue } = filter;
  const used = useUsed(),
    agents = useAgents(),
    zone = monitorBrowserZone();
  /** The person asked for two times and may have given none yet. */
  const [asked, setAsked] = useState(false);
  const between = since !== "" || until !== "" || (asked && started === "");
  // The two time fields hold what is typed until it is a time, and are taken half a second after the last key or when the
  // person leaves them. As soon as the filter changes, by them or elsewhere (its chip, Back), what was typed is forgotten:
  // kept, it would be taken again once the filter is what it was when it was typed.
  const base = JSON.stringify([since, until]);
  const [draft, setDraft] = useState<{
    readonly base: string;
    /** null: a time that is only half typed. */
    readonly since?: string | null;
    readonly until?: string | null;
  }>({ base });
  const typed = draft.base === base ? draft : { base };
  if (typed !== draft) setDraft(typed);
  const from = instantOf(typed.since, since, zone),
    to = instantOf(typed.until, until, zone);
  const crossed =
    from !== undefined &&
    to !== undefined &&
    from !== "" &&
    to !== "" &&
    Date.parse(from) >= Date.parse(to);
  const takeTimes = () => {
    if (from !== undefined && to !== undefined && !crossed && JSON.stringify([from, to]) !== base)
      choose({ started: "", since: from, until: to });
  };
  useEffect(() => {
    const timer = setTimeout(takeTimes, 500);
    return () => clearTimeout(timer);
  }, [from, to, base]); // eslint-disable-line react-hooks/exhaustive-deps
  const chooseStarted = (value: string) => {
    setAsked(value === BETWEEN);
    setDraft({ base });
    choose({ started: value === BETWEEN ? "" : value, since: "", until: "" });
  };
  const models = used?.models ?? [],
    withChosen = (offered: readonly string[], chosen: string) =>
      chosen === "" || offered.includes(chosen) ? offered : [chosen, ...offered];
  const time = (field: "since" | "until", label: string, iso: string) => (
    <label className="runs-filter">
      {label}
      <input
        type="datetime-local"
        className="filter runs-filter-text"
        data-testid={`runs-${field}`}
        value={typed[field] === undefined ? monitorDateToInput(iso, zone) : (typed[field] ?? "")}
        aria-invalid={crossed}
        aria-describedby="runs-times-note"
        onChange={(event) => {
          setAsked(true);
          const { value, validity } = event.target;
          setDraft({ ...typed, [field]: validity.badInput ? null : value });
        }}
        onBlur={takeTimes}
      />
    </label>
  );
  return (
    <div
      id={MORE_FILTERS_ID}
      className="runs-filters runs-more-fields"
      role="group"
      aria-label="More filters"
      data-testid="runs-more-fields"
    >
      <label className="runs-filter">
        Started
        <select
          className="runs-filter-control"
          data-testid="runs-started"
          value={between ? BETWEEN : started}
          onChange={(event) => chooseStarted(event.target.value)}
        >
          <option value="">Any time</option>
          {Object.entries(STARTED_WORDS).map(([value, words]) => (
            <option key={value} value={value}>
              {words}
            </option>
          ))}
          <option value={BETWEEN}>Between two times</option>
        </select>
      </label>
      {between && time("since", "From", since)}
      {between && time("until", "To", until)}
      {between && (
        <p
          id="runs-times-note"
          className={crossed ? "form-problem runs-filter-note" : "quiet runs-filter-note"}
          role={crossed ? "alert" : undefined}
        >
          {crossed
            ? "The first time must be before the second."
            : `On your clock (${zone}). Leave one empty for an open end.`}
        </p>
      )}
      <label className="runs-filter">
        Agent
        <select
          className="runs-filter-control"
          data-testid="runs-entry"
          value={entry}
          onChange={(event) => choose({ entry: event.target.value })}
        >
          <option value="">All agents</option>
          {withChosen([...agents.keys(), "(none)"], entry).map((id) => (
            <option key={id} value={id}>
              {agentWords(id, agents)}
            </option>
          ))}
        </select>
      </label>
      <label className="runs-filter">
        Model
        <select
          className="runs-filter-control"
          data-testid="runs-model"
          value={model}
          disabled={models.length === 0 && model === ""}
          aria-describedby={used?.problem === undefined ? undefined : "runs-models-problem"}
          onChange={(event) => choose({ model: event.target.value })}
        >
          <option value="">{used === undefined ? "Loading models…" : "All models"}</option>
          {withChosen(models, model).map((key) => (
            <option key={key} value={key}>
              {modelWords(key)}
            </option>
          ))}
        </select>
      </label>
      <div className="runs-filter">
        Feedback
        <TextField
          label="Feedback key"
          placeholder="Key, like thumbs"
          value={feedbackKey}
          testId="runs-feedback-key"
          offered={used?.keys ?? []}
          maxLength={STUDIO_RUN_FEEDBACK_LIMITS.key}
          // The value belongs to the key it was typed for.
          take={(key) => choose({ feedbackKey: key, feedbackValue: "" })}
        />
        {feedbackKey !== "" && (
          <TextField
            label="Feedback value"
            placeholder="Any value"
            title="Matches the value as text, such as true for a thumbs up; empty matches any value"
            value={feedbackValue}
            testId="runs-feedback-value"
            maxLength={STUDIO_RUN_FEEDBACK_LIMITS.value}
            take={(value) => choose({ feedbackValue: value })}
          />
        )}
      </div>
      {used?.problem !== undefined && (
        <p className="quiet runs-filter-note" id="runs-models-problem">
          The models could not be read: {used.problem}
        </p>
      )}
      <p className="quiet runs-filter-note">
        Models and feedback keys are those of the last 30 days. Chats saved by omega chat in a
        terminal are not listed while one of these filters is on.
      </p>
    </div>
  );
}
