// The Events drawer's rows: one concern, pure. Each mode frame becomes one row with internal names (the
// drawer is for looking under the hood): the seq it came from, the mode, the namespace of the graph that made
// it, the event kind and node. "Parent only" keeps the run's own graph's rows and hides nested graphs' rows.

import type { StudioModeFrame, StudioStreamMode } from "@omega/studio-protocol/client";

export interface EventRow {
  readonly key: string;
  readonly seq: number;
  readonly mode: StudioStreamMode;
  /** `[]` for the run's own graph; null when the code that sent it did not say (custom data). */
  readonly ns: readonly string[] | null;
  readonly what: string;
  readonly node: string | null;
  readonly detail: string;
}

/** The most rows the drawer keeps; older ones are dropped first. */
export const MAX_EVENT_ROWS = 2_000;

/** The rows kept, newest last, and how many older ones were dropped to keep them. */
export interface KeptRows<T> {
  readonly rows: readonly T[];
  readonly dropped: number;
}

/** `kept` with `row` added: past `max`, the oldest is dropped and counted. */
export function keepRow<T>(kept: KeptRows<T>, row: T, max = MAX_EVENT_ROWS): KeptRows<T> {
  const rows = [...kept.rows, row];
  const over = Math.max(0, rows.length - max);
  return { rows: over === 0 ? rows : rows.slice(over), dropped: kept.dropped + over };
}
export const DEFAULT_EVENT_MODES: readonly StudioStreamMode[] = ["events"];

export function eventRow(frame: StudioModeFrame, index: number): EventRow {
  const data = (typeof frame.data === "object" && frame.data !== null && !Array.isArray(frame.data) ? frame.data : {}) as Record<string, unknown>;
  const event = (typeof data.event === "object" && data.event !== null ? data.event : data) as Record<string, unknown>;
  const node = typeof data.nodeId === "string" ? data.nodeId : typeof event.nodeId === "string" ? event.nodeId : null;
  return {
    key: `${frame.seq}:${frame.mode}:${index}`, seq: frame.seq, mode: frame.mode, ns: frame.ns,
    what: whatOf(frame.mode, data, event), node, detail: detailOf(frame.mode, data)
  };
}

function whatOf(mode: StudioStreamMode, data: Record<string, unknown>, event: Record<string, unknown>): string {
  if (mode === "events" || mode === "debug") return String(event.kind ?? data.type ?? mode);
  if (mode === "tasks") return `task ${String(data.phase ?? "")}`.trim();
  if (mode === "custom") return `custom ${String(data.name ?? "")}`.trim();
  if (mode === "updates") return `update ${Object.keys(data).join(", ")}`;
  if (mode === "values" || mode === "checkpoints") return `checkpoint ${String(data.checkpointId ?? "")}`;
  return mode;
}

function detailOf(mode: StudioStreamMode, data: Record<string, unknown>): string {
  if (mode === "messages" && data.retracted === true) return "(withdrawn: this call's earlier pieces were a draft)";
  if (mode === "messages") return typeof data.text === "string" ? data.text : "(text kept off: --content-lane=off)";
  if (mode === "custom") return compact(data.data);
  if (mode === "tasks") return [data.attempt === null || data.attempt === undefined ? "" : `attempt ${String(data.attempt)}`,
    typeof data.error === "string" ? data.error : ""].filter(Boolean).join(" · ");
  return "";
}

function compact(value: unknown): string {
  const text = JSON.stringify(value) ?? "";
  return text.length > 120 ? `${text.slice(0, 117)}…` : text;
}

/** The rows shown: every row, or with `parentOnly` only those of the run's own graph (and custom data). */
export function visibleRows(rows: readonly EventRow[], parentOnly: boolean): readonly EventRow[] {
  return parentOnly ? rows.filter((row) => row.ns === null || row.ns.length === 0) : rows;
}

/** A namespace as the drawer writes it: `outer › inner`, or nothing for the run's own graph. */
export function namespaceLabel(ns: readonly string[] | null): string {
  return ns === null ? "?" : ns.join(" › ");
}
