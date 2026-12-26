// When the steps of a turn start and end, read from its events: one concern, pure. The run totals (run-totals.ts) and the
// trace tree (calls/trace-tree.ts) make their rows from the same marks, so the rows are the same.
//
// A step of a workflow has one run at a time, known by its node. A graph that LangGraph runs in its own process is told in
// two ways at once: as one step for the whole graph, called `agent`, and as a step for each of its nodes. A node can have
// that name too, and one node can run several times at once (`Send`), so there the start and the end of a step belong
// together by LangGraph's task, never by the node's name:
// - the start of a node's step names its task. Of runs that go on at once only the first has such an event; the others are
//   told by their task alone. After a person's answer LangGraph tells the tasks that had ended once more; they do not run;
// - a failure and a wait name their task, unless an older version wrote them. The end of a step that returned something
//   names none: it is the end of the node's one open run; with several open, the result that comes right after it says
//   which. A result that was too long to be stored says nothing: then it is the oldest one's.

import type { JsonObject, JsonValue } from "@omega/core";
import { STUDIO_LANGGRAPH_EVENT_KIND } from "@omega/studio-protocol";

export interface StudioStepMark {
  readonly mark: "started" | "ended";
  readonly nodeId: string;
  /** Which run of which step: the same for its start and its end. */
  readonly key: string;
  /** How it ended, where the event is not its step's own end; else undefined. */
  readonly status: "succeeded" | "failed" | "waiting" | undefined;
}

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const field = (value: unknown, name: string): unknown =>
  isObject(value) && Object.hasOwn(value, name) ? value[name] : undefined;
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

const ENDS: ReadonlySet<string> = new Set([
  "workflow.step.finished",
  "workflow.step.failed",
  "workflow.step.waiting",
]);
/** The key of a graph's own step, beside which its nodes have theirs. */
export const wholeGraphKey = (nodeId: string): string => `graph:${nodeId}`;
const taskKey = (id: string): string => `task:${id}`;
const taskOf = (event: JsonObject): string | undefined =>
  text(field(field(event.metadata, "langgraphTask"), "id"));

export class StudioStepMarks {
  /** The open runs of each node of a graph, oldest first. */
  private readonly open = new Map<string, string[]>();
  /** Nodes with several open runs, one of which ended: the next result says which. */
  private readonly unnamed: string[] = [];
  /** The runs that ended well: LangGraph never runs their task again. */
  private readonly done = new Set<string>();

  /** The starts and ends an event tells; give it every event of the log, in order. */
  of(event: JsonObject): readonly StudioStepMark[] {
    const kind = String(event.kind);
    if (kind === STUDIO_LANGGRAPH_EVENT_KIND) return this.part(event);
    const started = kind === "workflow.step.started";
    const nodeId = text(event.nodeId);
    if (nodeId === undefined || (!started && !ENDS.has(kind))) return [];
    if (field(event.metadata, "langgraphDebug") !== true)
      return [{ mark: started ? "started" : "ended", nodeId, key: nodeId, status: undefined }];
    const task = taskOf(event);
    if (started)
      return task === undefined
        ? [{ mark: "started", nodeId, key: wholeGraphKey(nodeId), status: undefined }]
        : this.start(nodeId, task);
    const runs = this.open.get(nodeId) ?? [];
    if (task !== undefined)
      return runs.includes(taskKey(task)) ? [this.end(nodeId, taskKey(task), kind)] : [];
    // A node's end says `graph_update`; the failure and the wait of the whole graph carry LangGraph's own mark.
    const whole =
      kind === "workflow.step.finished"
        ? field(field(field(event, "step"), "output"), "event") !== "graph_update"
        : field(event.metadata, "langgraphNative") === true;
    if (whole) return [{ mark: "ended", nodeId, key: wholeGraphKey(nodeId), status: undefined }];
    if (runs.length > 1) {
      // Its result says which of them it was. A failure has none: the graph as a whole tells of it, no single run.
      if (kind === "workflow.step.finished") this.unnamed.push(nodeId);
      return [];
    }
    return runs.length === 0 ? [] : [this.end(nodeId, runs[0]!, kind)];
  }

  /** What a part of LangGraph's stream tells: a task that began beside others, or the result of one. */
  private part({ metadata }: JsonObject): readonly StudioStepMark[] {
    const ns = field(metadata, "ns");
    if (field(metadata, "mode") !== "debug" || !Array.isArray(ns) || ns.length > 0) return [];
    const data = field(metadata, "data"),
      payload = field(data, "payload");
    const id = text(field(payload, "id")),
      nodeId = text(field(payload, "name")),
      type = field(data, "type");
    if (field(metadata, "truncated") === true) {
      const waiting = this.unnamed.shift(),
        oldest = waiting === undefined ? undefined : this.open.get(waiting)?.[0];
      return waiting === undefined || oldest === undefined
        ? []
        : [this.end(waiting, oldest, "workflow.step.finished", "succeeded")];
    }
    if (id === undefined || nodeId === undefined) return [];
    const isOpen = this.open.get(nodeId)?.includes(taskKey(id)) === true;
    if (type === "task") return isOpen ? [] : this.start(nodeId, id);
    if (type !== "task_result") return [];
    const at = this.unnamed.indexOf(nodeId);
    if (at >= 0) this.unnamed.splice(at, 1);
    if (!isOpen) return [];
    const asks = field(payload, "interrupts"),
      error = field(payload, "error");
    const status =
      Array.isArray(asks) && asks.length > 0
        ? "waiting"
        : error !== undefined && error !== null
          ? "failed"
          : "succeeded";
    return [
      this.end(nodeId, taskKey(id), status === "succeeded" ? "workflow.step.finished" : "", status),
    ];
  }

  private start(nodeId: string, task: string): readonly StudioStepMark[] {
    const key = taskKey(task);
    if (this.done.has(key)) return [];
    this.open.set(nodeId, [...(this.open.get(nodeId) ?? []).filter((item) => item !== key), key]);
    return [{ mark: "started", nodeId, key, status: undefined }];
  }

  /** `kind` is that of the event that tells the end, or stands for it. */
  private end(
    nodeId: string,
    key: string,
    kind: string,
    status: StudioStepMark["status"] = undefined,
  ): StudioStepMark {
    if (kind === "workflow.step.finished") this.done.add(key);
    this.open.set(
      nodeId,
      (this.open.get(nodeId) ?? []).filter((item) => item !== key),
    );
    return { mark: "ended", nodeId, key, status };
  }
}

/** The error a step's own end tells of. */
export function stepErrorOf(event: JsonObject): string | undefined {
  const step = field(event, "step");
  return field(step, "status") === "failed" ? text(field(step, "error")) : undefined;
}

/** What a graph's node was given or returned, as LangGraph's task events tell it; `key` is that of its step's marks. */
export interface StudioGraphValue {
  readonly key: string;
  readonly input?: JsonValue;
  readonly output?: JsonValue;
}

/**
 * The value an event tells of one run of a graph's node. None where it was not stored: with content capture off, or when it
 * was too long.
 */
export function graphValueOf({ kind, metadata }: JsonObject): StudioGraphValue | undefined {
  const ns = field(metadata, "ns"),
    data = field(metadata, "data"),
    payload = field(data, "payload"),
    id = text(field(payload, "id"));
  if (
    kind !== STUDIO_LANGGRAPH_EVENT_KIND ||
    field(metadata, "mode") !== "debug" ||
    !Array.isArray(ns) ||
    ns.length > 0 ||
    id === undefined
  )
    return undefined;
  const type = field(data, "type");
  const name = type === "task" ? "input" : type === "task_result" ? "result" : undefined;
  if (name === undefined || !isObject(payload) || !Object.hasOwn(payload, name)) return undefined;
  const value = payload[name] as JsonValue;
  return name === "input"
    ? { key: taskKey(id), input: value }
    : { key: taskKey(id), output: value };
}
