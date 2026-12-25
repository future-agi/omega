// The steps of a graph that another framework runs in its own process (LangGraph in Python): one concern, pure. Studio's
// record of such a run holds one step for the whole graph, for Studio did not run its nodes itself. What each node did is
// in the run's events, and the server's totals, which Timing's rows are made of too, list every run of a node from them.
// Here those rows take the place of the one step, so everything that reads a run's steps (the map, the story, a step's
// page) reads the graph's own, after the end as during the run. What a node was given and returned stands in LangGraph's
// own task events; where they are missing, the record says so and shows no value.

import {
  isStudioInterruptedStep,
  STUDIO_CANCELLED_STEP_ERROR,
  STUDIO_WORKER_EXIT_PREFIX,
  type StudioRunView,
  type StudioSseFrame,
} from "@omega/studio-protocol/client";
import type { JsonValue } from "@omega/studio-protocol";
import type { LiveExecution } from "./run-model.js";
import { shownSteps, type TurnStepTotals, type TurnTotals } from "./run-totals.js";

type StepRecord = StudioRunView["steps"][number];
type Fields = Record<string, unknown>;

const isFields = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const own = (value: unknown, name: string): unknown =>
  isFields(value) && Object.hasOwn(value, name) ? value[name] : undefined;
const time = (iso: string | null | undefined): number =>
  typeof iso === "string" ? Date.parse(iso) : Number.NaN;

/** Whether another framework's process ran this run as a whole: the process leaves its mark in each saved point. */
export function ranElsewhere(view: StudioRunView | undefined): boolean {
  return isFields(own(view?.checkpoints?.at(-1)?.state, "bridge"));
}

/** What is known of the values of a graph's step: `reading` until the run's events are read, `kept`, or `missing`. */
export type GraphStepValues = "reading" | "kept" | "missing";
const VALUES = "studioGraphStepValues";
/** The two places every graph of LangGraph has besides its nodes. */
const START = "__start__",
  END = "__end__";

/** How the values of a step record stand; undefined for a step that Studio ran itself, whose record holds them. */
export function graphStepValues(
  record: { readonly metadata?: unknown } | undefined,
): GraphStepValues | undefined {
  const known = own(record?.metadata, VALUES);
  return known === "reading" || known === "kept" || known === "missing" ? known : undefined;
}

/**
 * The totals' rows of the graph's nodes. Every attempt begins with the row of the whole graph, which starts right after
 * that step's record says so; it is left out, by its time and not by its name alone, for a node can have the same name.
 */
function nodeRows(view: StudioRunView, totals: TurnTotals): readonly TurnStepTotals[] {
  let attempt = 0;
  // Without the runs of a node that a stop cut short and that ran again, as the story counts them.
  return shownSteps(
    totals.steps.filter((row) => {
      const whole = view.steps[attempt];
      if (
        whole === undefined ||
        row.nodeId !== whole.nodeId ||
        time(row.startedAt) < time(whole.startedAt)
      )
        return true;
      attempt += 1;
      return false;
    }),
  );
}

/** A step that never ended, in a run that did: stopped with the run, as the record of a step of Studio's own would say. */
function stopped(view: StudioRunView): {
  readonly status: "succeeded" | "failed";
  readonly error?: string;
} {
  if (view.status === "succeeded") return { status: "succeeded" };
  if (view.status !== "interrupted")
    return { status: "failed", error: STUDIO_CANCELLED_STEP_ERROR };
  const whole = view.steps.at(-1);
  return {
    status: "failed",
    error:
      whole !== undefined && isStudioInterruptedStep(whole)
        ? whole.error!
        : `Workflow run was aborted: ${STUDIO_WORKER_EXIT_PREFIX}0).`,
  };
}

/** The run with the graph's own steps in place of the one step of its record; unchanged where there are none to show. */
export function withGraphSteps(view: StudioRunView, totals: TurnTotals | undefined): StudioRunView {
  if (totals === undefined || !ranElsewhere(view)) return view;
  const rows = nodeRows(view, totals);
  if (rows.length === 0) return view;
  const ended = view.endedAt ?? view.updatedAt,
    whole = view.steps[0];
  // The run's saved points count the whole graph as a step or two of theirs; the steps here come after them, each in a place of its own.
  const first = Math.max(-1, ...view.checkpoints.map(({ superstep }) => superstep)) + 1;
  const end = (
    nodeId: string,
    kind: "input" | "output",
    superstep: number,
    value: StepRecord["input"],
    at: string,
  ): StepRecord => ({
    nodeId,
    kind,
    status: "succeeded",
    superstep,
    startedAt: at,
    endedAt: at,
    input: value,
    output: value,
    metadata: { [VALUES]: "kept" },
  });
  const steps = rows.map((row, index): StepRecord => {
    const how =
      row.endedAt === null && row.status !== "waiting"
        ? stopped(view)
        : row.status === "failed"
          ? { status: "failed" as const, error: view.steps.at(-1)?.error ?? "It failed." }
          : { status: row.status === "waiting" ? ("waiting" as const) : ("succeeded" as const) };
    return {
      nodeId: row.nodeId,
      kind: "node" as StepRecord["kind"],
      superstep: first + index + 1,
      startedAt: row.startedAt ?? view.startedAt,
      endedAt: row.endedAt ?? ended,
      input: null,
      metadata: { [VALUES]: "reading" },
      ...how,
    };
  });
  if (whole !== undefined) steps.unshift(end(START, "input", first, whole.input, view.startedAt));
  if (view.status === "succeeded")
    steps.push(end(END, "output", first + rows.length + 1, view.output, ended));
  return { ...view, steps };
}

/**
 * While a run goes on, its record does have the graph's steps, all in superstep 0 and with LangGraph's mark in place of what
 * they returned. Each takes the place of the run of its node that the stream told of; one the stream has not told of yet
 * is left out, so no step is there twice.
 */
export function withoutMarks(
  view: StudioRunView,
  executions: readonly LiveExecution[],
): StudioRunView {
  const marked = (step: StepRecord) =>
    step.input === null &&
    isFields(step.output) &&
    Object.keys(step.output).length === 1 &&
    step.output.event === "graph_update";
  if (!view.steps.some(marked)) return view;
  const seen = new Map<string, number>();
  return {
    ...view,
    steps: view.steps.flatMap((step) => {
      const at = seen.get(step.nodeId) ?? 0,
        told = executions.filter((item) => item.nodeId === step.nodeId)[at];
      seen.set(step.nodeId, at + 1);
      if (told === undefined) return [];
      const { output, ...rest } = step;
      return [
        {
          ...rest,
          superstep: told.superstep ?? step.superstep,
          ...(marked(step) ? { metadata: { [VALUES]: "reading" } } : { output }),
        } as StepRecord,
      ];
    }),
  };
}

/** The totals without the rows of the whole graph, so that a node's rows are counted as the run's steps are. */
export function graphTotals(
  view: StudioRunView | undefined,
  totals: TurnTotals | undefined,
): TurnTotals | undefined {
  if (view === undefined || totals === undefined || !ranElsewhere(view)) return totals;
  const rows = nodeRows(view, totals);
  return rows.length === 0 ? totals : { ...totals, steps: rows };
}

interface Task {
  readonly id: string;
  readonly name: string;
  readonly input: JsonValue;
  output?: JsonValue;
}

/** Collects what each node was given and returned from the run's events, in the order they come. */
export class GraphValues {
  private readonly tasks: Task[] = [];
  private readonly errors = new Map<string, string[]>();

  /** The events are those of such a graph. */
  get any(): boolean {
    return this.tasks.length > 0;
  }

  see(frame: Pick<StudioSseFrame, "event" | "data">): void {
    if (frame.event !== "studio.langgraph" && frame.event !== "workflow.step.failed") return;
    let event: unknown;
    try {
      event = JSON.parse(frame.data);
    } catch {
      return;
    }
    if (frame.event === "workflow.step.failed") {
      const nodeId = own(event, "nodeId"),
        error = own(own(event, "step"), "error");
      if (typeof nodeId === "string" && typeof error === "string")
        this.errors.set(nodeId, [...(this.errors.get(nodeId) ?? []), error]);
      return;
    }
    const metadata = own(event, "metadata"),
      ns = own(metadata, "ns");
    // Only the graph's own nodes (a nested graph's tasks name their place), and only parts that were stored whole.
    if (
      own(metadata, "mode") !== "debug" ||
      !Array.isArray(ns) ||
      ns.length > 0 ||
      own(metadata, "truncated") === true
    )
      return;
    const data = own(metadata, "data"),
      payload = own(data, "payload"),
      id = own(payload, "id"),
      name = own(payload, "name");
    if (typeof id !== "string" || typeof name !== "string") return;
    if (own(data, "type") === "task")
      this.tasks.push({ id, name, input: (own(payload, "input") ?? null) as JsonValue });
    // A task that waited for a person begins again under the same id: its result belongs to the latest of them.
    const task =
      own(data, "type") === "task_result"
        ? this.tasks.filter((item) => item.id === id).at(-1)
        : undefined;
    if (task !== undefined) task.output = (own(payload, "result") ?? null) as JsonValue;
  }

  /** The run with these values in its graph's steps. A step without a stored task has no value to show. */
  into(view: StudioRunView): StudioRunView {
    if (!view.steps.some((step) => graphStepValues(step) === "reading")) return view;
    const seen = new Map<string, number>(),
      failures = new Map<string, number>();
    const nth = (counts: Map<string, number>, name: string) => {
      const at = counts.get(name) ?? 0;
      counts.set(name, at + 1);
      return at;
    };
    // A run of a node that a stop cut short, and that ran again, has no record: its task has no result, and a later one has its name.
    const tasks = this.tasks.filter(
      (item, index) =>
        item.output !== undefined ||
        !this.tasks.slice(index + 1).some((later) => later.name === item.name),
    );
    return {
      ...view,
      steps: view.steps.map((step) => {
        if (graphStepValues(step) !== "reading") return step;
        const at = nth(seen, step.nodeId),
          task = tasks.filter((item) => item.name === step.nodeId)[at];
        const error =
          step.status === "failed"
            ? this.errors.get(step.nodeId)?.[nth(failures, step.nodeId)]
            : undefined;
        return {
          ...step,
          ...(error === undefined ? {} : { error }),
          ...(task === undefined
            ? { metadata: { [VALUES]: "missing" } }
            : {
                input: task.input,
                ...(task.output === undefined || step.status !== "succeeded"
                  ? {}
                  : { output: task.output }),
                metadata: { [VALUES]: "kept" },
              }),
        };
      }),
    };
  }
}
