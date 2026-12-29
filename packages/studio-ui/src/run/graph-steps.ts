// The steps of a graph that another framework runs in its own process (LangGraph in Python): one concern, pure. Studio's
// record of such a run holds one step for the whole graph, for Studio did not run its nodes itself. What the nodes did is
// in two other places: LangGraph's task events, one task for each run of a node with what it was given and returned, and
// the server's totals, which Timing's rows are made of too, with the times. Here they take the place of the one step, so
// everything that reads a run's steps (the map, the story, a step's page) reads the graph's own, after the end as during
// the run. A value that was not stored is said not to be kept, and why; it is never shown as empty.

import {
  isStudioCancelledStep,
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
const has = (value: unknown, name: string): boolean =>
  isFields(value) && Object.hasOwn(value, name);
const own = (value: unknown, name: string): unknown =>
  isFields(value) && Object.hasOwn(value, name) ? value[name] : undefined;
const time = (iso: string | null | undefined): number =>
  typeof iso === "string" ? Date.parse(iso) : Number.NaN;

/** Whether another framework's process ran this run as a whole: the process leaves its mark in each saved point. */
export function ranElsewhere(view: StudioRunView | undefined): boolean {
  return isFields(own(view?.checkpoints?.at(-1)?.state, "bridge"));
}

/**
 * How a value of a graph's step stands: `kept`; not kept because it was too `long`, because content capture was `off`, or
 * for a reason the events do not tell (`missing`); or `reading` while the run goes on and its event has not come yet.
 */
export type KeptValue = "kept" | "long" | "off" | "missing" | "reading";
export interface GraphStepValues {
  readonly given: KeptValue;
  readonly returned: KeptValue;
  /** The times of its record are its own. The server has one time for runs of a node that went on at once. */
  readonly timed: boolean;
  /** LangGraph's ids of the questions it asked. */
  readonly asks?: string[];
}
const VALUES = "studioGraphStep";
/** The two places every graph of LangGraph has besides its nodes. */
const START = "__start__";
const END = "__end__";
const marked = (
  given: KeptValue,
  returned: KeptValue,
  timed: boolean,
  asks: readonly string[] = [],
) => ({
  metadata: {
    [VALUES]: { given, returned, timed, ...(asks.length === 0 ? {} : { asks: [...asks] }) },
  },
});

/** How the values of a step record stand; undefined for a step that Studio ran itself, whose record holds them. */
export function graphStepValues(
  record: { readonly metadata?: unknown } | undefined,
): GraphStepValues | undefined {
  const known = own(record?.metadata, VALUES);
  return isFields(known) ? (known as unknown as GraphStepValues) : undefined;
}

/** One run of a node, as the run's events tell it. */
interface Task {
  readonly id: string;
  readonly name: string;
  given: KeptValue;
  input?: JsonValue;
  returned: KeptValue;
  output?: JsonValue;
  /** Its result came: with a value, or with a question that it waits on. */
  over: boolean;
  waits: boolean;
  /** LangGraph's ids of the questions it waits on. */
  asks: readonly string[];
  /** Only the start of its step was told so far: the event with its task fills it in. */
  bare: boolean;
}

/**
 * Collects the graph's tasks in the order they come: from a run's stream of tasks alone, or from all its events, where the
 * start of a step names its task too. A task is known by its id, never by its place, for an event over the size that is
 * stored loses everything, its id as well. The stream of tasks alone leaves such an event out.
 */
export class GraphTasks {
  private readonly tasks: Task[] = [];
  private readonly latest = new Map<string, Task>();
  /** Events that were too long to be stored. */
  private cut = 0;

  /** The run is one of such a graph, and its tasks are told. */
  get any(): boolean {
    return this.tasks.length > 0;
  }

  see(frame: Pick<StudioSseFrame, "event" | "data">): void {
    const { event: kind } = frame;
    if (kind !== "studio.langgraph" && kind !== "tasks" && kind !== "workflow.step.started") return;
    let event: unknown;
    try {
      event = JSON.parse(frame.data);
    } catch {
      return;
    }
    const metadata = own(event, "metadata");
    if (kind === "workflow.step.started") {
      const id = own(own(metadata, "langgraphTask"), "id");
      const name = own(event, "nodeId");
      if (typeof id === "string" && typeof name === "string" && !this.ended(id))
        this.add(id, name, true);
      return;
    }
    const alone = kind === "tasks";
    if (!alone && own(metadata, "mode") !== "debug") return;
    // Only the graph's own nodes: the tasks of a graph inside it name their place.
    const ns = own(alone ? event : metadata, "ns");
    if (Array.isArray(ns) && ns.length > 0) return;
    if (own(metadata, "truncated") === true) this.cut += 1;
    const part = own(alone ? event : metadata, "data");
    const told = alone ? part : own(part, "payload");
    const id = own(told, "id");
    const name = own(told, "name");
    if (typeof id !== "string" || typeof name !== "string") return;
    const type = own(part, "type");
    if (!alone && type !== "task" && type !== "task_result") return;
    const known = this.latest.get(id);
    if (
      alone ? !["result", "status", "interrupts"].some((key) => has(told, key)) : type === "task"
    ) {
      if (this.ended(id)) return;
      const task = known?.bare === true ? known : this.add(id, name, false);
      const given = has(told, "input");
      task.bare = false;
      task.given = given ? "kept" : "off";
      if (given) task.input = own(told, "input") as JsonValue;
      else task.returned = "off";
      return;
    }
    // A task that waited for a person begins again under the same id: its result belongs to the latest of them. A result
    // whose start was never told: the event of its start was too long.
    const task = known ?? this.add(id, name, false);
    if (known === undefined) this.cut += 1;
    const asks = own(told, "interrupts");
    task.over = true;
    task.waits = Array.isArray(asks) && asks.length > 0;
    task.asks = Array.isArray(asks)
      ? asks.map((ask) => own(ask, "id")).filter((id) => typeof id === "string")
      : [];
    task.returned = has(told, "result") ? "kept" : "off";
    if (has(told, "result")) task.output = own(told, "result") as JsonValue;
  }

  /** It has its result: LangGraph tells it once more when a person answers another one, and does not run it again. */
  private ended(id: string): boolean {
    const task = this.latest.get(id);
    return task !== undefined && task.over && !task.waits;
  }

  private add(id: string, name: string, bare: boolean): Task {
    const task: Task = {
      id,
      name,
      given: "missing",
      returned: "missing",
      over: false,
      waits: false,
      asks: [],
      bare,
    };
    this.tasks.push(task);
    this.latest.set(id, task);
    return task;
  }

  /** The runs of the graph's nodes: without one that a stop cut short and that began again, as the story counts them. */
  runs(): readonly Task[] {
    return this.tasks.filter((task) => task.over || this.latest.get(task.id) === task);
  }

  /** Why a value that was to come is not there. */
  get lost(): KeptValue {
    return this.cut > 0 ? "long" : "missing";
  }
}

/** Whether the server saw more runs of a node than `tasks` tells: an event that was left out held one of them. */
export function tasksLeftOut(
  view: StudioRunView,
  totals: TurnTotals | undefined,
  tasks: GraphTasks,
): boolean {
  if (totals === undefined || !ranElsewhere(view)) return false;
  const counts = new Map<string, number>();
  for (const { name } of tasks.runs()) counts.set(name, (counts.get(name) ?? 0) + 1);
  for (const { nodeId } of nodeRows(view, totals))
    counts.set(nodeId, (counts.get(nodeId) ?? 0) - 1);
  return [...counts.values()].some((left) => left < 0);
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

function groups<T>(list: readonly T[], name: (item: T) => string): Map<string, T[]> {
  const found = new Map<string, T[]>();
  for (const item of list) {
    const group = found.get(name(item));
    if (group === undefined) found.set(name(item), [item]);
    else group.push(item);
  }
  return found;
}

type Ending = Pick<StepRecord, "status" | "error">;

/** The error of the graph as a whole, which is its failed node's, without the words of the process around it. */
const errorOf = (view: StudioRunView): string =>
  (view.steps.at(-1)?.error ?? "It failed.").replace(/^Adapter execution failed: /u, "");

/** A step that never ended, in a run that did: stopped with the run, as the record of a step of Studio's own would say. */
function stopped(view: StudioRunView): Ending {
  if (view.status === "succeeded") return { status: "succeeded" };
  if (view.status === "waiting") return { status: "waiting" };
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

function endingOf(view: StudioRunView, row: TurnStepTotals): Ending {
  if (row.status === "waiting") return { status: "waiting" };
  if (row.endedAt === null) return stopped(view);
  return row.status === "failed"
    ? { status: "failed", error: errorOf(view) }
    : { status: "succeeded" };
}

/**
 * The steps of a run that failed, one of which says why. LangGraph does not always tell which one it was: its process can end,
 * the way out of a step can fail, and of the runs of a node that went on at once the server knows one time. The error is then
 * said by the steps that had not ended, else by the last one: nobody cancelled them, and it would stand nowhere on the page.
 */
function withReason(
  view: StudioRunView,
  nodes: readonly Omit<StepRecord, "superstep">[],
): readonly Omit<StepRecord, "superstep">[] {
  if (
    view.status !== "failed" ||
    nodes.some((step) => step.status === "failed" && !isStudioCancelledStep(step))
  )
    return nodes;
  const open = nodes.filter(isStudioCancelledStep);
  const said = open.length > 0 ? open : nodes.slice(-1);
  const error =
    open.length > 1
      ? `${open.length} steps had not ended when the run failed: ${errorOf(view)}`
      : errorOf(view);
  return nodes.map((step) => {
    if (!said.includes(step)) return step;
    const { output: _output, ...rest } = step;
    return { ...rest, status: "failed", error } as Omit<StepRecord, "superstep">;
  });
}

/** The steps of the graph from its tasks. The server counts the runs of a node that went on at once as one row. */
function taskSteps(
  view: StudioRunView,
  rows: readonly TurnStepTotals[],
  tasks: readonly Task[],
  lost: KeptValue,
): readonly Omit<StepRecord, "superstep">[] {
  const seen = new Map<string, number>();
  const rowsOf = groups(rows, (row) => row.nodeId);
  const tasksOf = groups(tasks, (task) => task.name);
  const last = tasks.at(-1)?.name;
  const lastOther = tasks.findIndex((_, index) => tasks[tasks.length - 1 - index]!.name !== last);
  return tasks.map((task, index) => {
    const own = rowsOf.get(task.name) ?? [];
    const at = seen.get(task.name) ?? 0;
    seen.set(task.name, at + 1);
    const alike = tasksOf.get(task.name)!;
    const row = own.length === alike.length ? own[at] : undefined;
    const open = alike.filter((item) => !item.over).length;
    // The graph went on to another node after it.
    const wentOn = task.name !== last || (lastOther >= 0 && index < tasks.length - 1 - lastOther);
    const ending: Ending = task.waits
      ? { status: "waiting" }
      : task.over
        ? { status: "succeeded" }
        : row !== undefined
          ? endingOf(view, row)
          : wentOn
            ? { status: "succeeded" }
            : own.some((item) => item.status === "failed")
              ? {
                  status: "failed",
                  error:
                    open === 1
                      ? errorOf(view)
                      : `${open} runs of this step had not ended when one of them failed: ${errorOf(view)}`,
                }
              : stopped(view);
    // Its result did not come although it ended: an event that was too long, or one that nobody kept. In the stream of tasks
    // alone only the first leaves the start of a task without its end.
    const returned =
      task.returned === "missing" && ending.status === "succeeded" && task.given === "kept"
        ? "long"
        : task.returned === "missing" && ending.status === "succeeded"
          ? lost
          : task.returned;
    return {
      nodeId: task.name,
      kind: "node" as StepRecord["kind"],
      startedAt: row?.startedAt ?? own[0]?.startedAt ?? view.startedAt,
      endedAt: row?.endedAt ?? own.at(-1)?.endedAt ?? view.endedAt ?? view.updatedAt,
      input: task.input ?? null,
      ...(returned === "kept" && ending.status === "succeeded" ? { output: task.output } : {}),
      ...marked(
        task.given === "missing" ? lost : task.given,
        returned,
        row !== undefined,
        task.asks,
      ),
      ...ending,
    } as Omit<StepRecord, "superstep">;
  });
}

/**
 * The run with the graph's own steps in place of the one step of its record; unchanged where there are none to show.
 * `tasks` are what the run's events told of them; undefined when they could not be read, `reading` until they are.
 */
export function withGraphSteps(
  view: StudioRunView,
  totals: TurnTotals | undefined,
  tasks: GraphTasks | "reading" | undefined,
): StudioRunView {
  if (!ranElsewhere(view)) return view;
  const rows = totals === undefined ? [] : nodeRows(view, totals);
  const known = typeof tasks === "object" ? tasks : undefined;
  const told = known?.runs() ?? [];
  const untold: KeptValue = tasks === "reading" ? "reading" : "missing";
  const nodes: readonly Omit<StepRecord, "superstep">[] = withReason(
    view,
    told.length > 0
      ? taskSteps(view, rows, told, known!.lost)
      : rows.map((row) => ({
          nodeId: row.nodeId,
          kind: "node" as StepRecord["kind"],
          startedAt: row.startedAt ?? view.startedAt,
          endedAt: row.endedAt ?? view.endedAt ?? view.updatedAt,
          input: null,
          ...marked(untold, untold, true),
          ...endingOf(view, row),
        })),
  );
  const whole = view.steps[0];
  if (nodes.length === 0 || whole === undefined) return view;
  const end = (
    nodeId: string,
    kind: "input" | "output",
    value: StepRecord["input"],
    at: string,
  ): Omit<StepRecord, "superstep"> => ({
    nodeId,
    kind,
    status: "succeeded",
    startedAt: at,
    endedAt: at,
    input: value,
    output: value,
    ...marked("kept", "kept", false),
  });
  const steps = [
    end(START, "input", whole.input, view.startedAt),
    ...nodes,
    ...(view.status === "succeeded"
      ? [end(END, "output", view.output, view.endedAt ?? view.updatedAt)]
      : []),
  ];
  // The run's saved points count the whole graph as a step or two of theirs; the steps here come after them, each in a place of its own.
  const first = Math.max(-1, ...view.checkpoints.map(({ superstep }) => superstep)) + 1;
  return { ...view, steps: steps.map((step, index) => ({ ...step, superstep: first + index })) };
}

/**
 * The totals as the steps of `shown` are counted: only the rows that are the time of one of them. The server's row of the
 * whole graph is none, and neither is its one row for runs of a node that went on at once.
 */
export function graphTotals(
  shown: StudioRunView | undefined,
  totals: TurnTotals | undefined,
): TurnTotals | undefined {
  const steps = shown?.steps.filter((step) => graphStepValues(step)?.timed === true) ?? [];
  if (totals === undefined || !shown?.steps.some((step) => graphStepValues(step) !== undefined))
    return totals;
  return {
    ...totals,
    steps: shownSteps(
      totals.steps.filter((row) =>
        steps.some((step) => step.nodeId === row.nodeId && step.startedAt === row.startedAt),
      ),
    ),
  };
}

/**
 * The run while it goes on. Its record does have the graph's steps, all in superstep 0 and with LangGraph's mark in place
 * of what they returned. Each takes the place of the run of its node that the stream told of, with its values; one the
 * stream has not told of yet is left out, so no step is there twice.
 */
export function withLiveGraph(
  view: StudioRunView,
  executions: readonly LiveExecution[],
  tasks: GraphTasks,
): StudioRunView {
  const isMark = (step: StepRecord) =>
    step.input === null &&
    isFields(step.output) &&
    Object.keys(step.output).length === 1 &&
    step.output.event === "graph_update";
  if (!view.steps.some(isMark)) return view;
  const seen = new Map<string, number>();
  const runs = tasks.runs();
  const told = groups(runs, (task) => task.name);
  const followed = groups(executions, (execution) => execution.nodeId);
  return {
    ...view,
    steps: view.steps.flatMap((step) => {
      const at = seen.get(step.nodeId) ?? 0;
      seen.set(step.nodeId, at + 1);
      const execution = followed.get(step.nodeId)?.[at];
      if (execution === undefined) return [];
      const { output, ...rest } = step;
      const superstep = execution.superstep ?? step.superstep;
      if (!isMark(step)) return [{ ...rest, superstep, output } as StepRecord];
      const task = told.get(step.nodeId)?.[at];
      // What it returned comes right after its end: once the graph went on without it, it does not come any more.
      const open = task === undefined || (!task.over && task === runs.at(-1));
      return [
        {
          ...rest,
          superstep,
          input: task?.input ?? null,
          ...(task?.returned === "kept" ? { output: task.output } : {}),
          ...marked(
            task === undefined ? "reading" : task.given === "missing" ? tasks.lost : task.given,
            open ? "reading" : task.returned === "missing" ? tasks.lost : task.returned,
            true,
            task?.asks,
          ),
        } as StepRecord,
      ];
    }),
  };
}

/**
 * The node that asked, for a question of such a graph: the server names the whole graph, which is no step of `shown`. By
 * LangGraph's own id of the question, which the key of one of several holds; without it by the time it came. Questions
 * that came at once have the same time, so a step whose own question is known is never taken for another one's.
 */
export function askingNode(
  shown: StudioRunView | undefined,
  nodeId: string,
  askedAt: string,
  key = "",
): string {
  const asks = (step: StepRecord) => graphStepValues(step)?.asks ?? [];
  const graph = shown?.steps.filter((step) => graphStepValues(step) !== undefined) ?? [];
  const id = key.startsWith(ONE_OF_SEVERAL) ? key.slice(ONE_OF_SEVERAL.length) : undefined;
  const named = id === undefined ? undefined : graph.find((step) => asks(step).includes(id));
  if (named !== undefined) return named.nodeId;
  const waited = graph.filter(
    (step) => step.status === "waiting" && (id === undefined || asks(step).length === 0),
  );
  const before = waited.filter((step) => time(step.startedAt) <= time(askedAt));
  return (before.at(-1) ?? waited[0])?.nodeId ?? nodeId;
}
/** The key of one of several questions of a run ends with LangGraph's id of it (studio/src/interrupts/langgraph-pause.ts). */
const ONE_OF_SEVERAL = "langgraph:id:";

/** The run is shown with the steps of a graph that ran in its own process, while it goes on or after it: no saved point is one of theirs. */
export const hasGraphSteps = (view: StudioRunView | undefined): boolean =>
  view?.steps.some((step) => graphStepValues(step) !== undefined) === true;

/** Which run of its node a step of such a graph is, for the page's address: its newest has none, as with Studio's own steps. */
export function graphPass(
  view: StudioRunView | undefined,
  nodeId: string,
  occurrence: number,
): number | undefined {
  const records = view?.steps.filter((step) => step.nodeId === nodeId) ?? [];
  return occurrence < records.length && hasGraphSteps(view) ? occurrence : undefined;
}
