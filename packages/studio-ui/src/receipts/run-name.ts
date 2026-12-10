// What the run record's title calls its run: the first line of the run's input, shortened, and its local start time
// ("11:04 AM" today, "Nov 20, 10:00 AM" on other days), with the full time for the hover. No run id (calm rule 9).

import type { StudioRunView } from "@omega/studio-protocol/client";

export interface RunName {
  readonly input: string | undefined;
  /** The ISO start time, its short local words and the full local time. */
  readonly at: string;
  readonly time: string;
  readonly full: string;
}

const MOST = 40;

function inputLine(view: StudioRunView): string | undefined {
  let input: unknown = view.request?.input ?? view.steps.find((step) => step.kind === "input")?.input;
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    const fields = Object.values(input);
    const message = (input as { readonly message?: unknown }).message;
    input = typeof message === "string" ? message : fields.length === 1 && typeof fields[0] === "string" ? fields[0] : undefined;
  }
  if (typeof input !== "string") return undefined;
  const line = input.trim().split("\n")[0]!.replace(/\s+/g, " ").trim();
  return line === "" ? undefined : line.length > MOST ? `${line.slice(0, MOST - 1).trimEnd()}…` : line;
}

export function runName(view: StudioRunView, clock = new Date()): RunName | undefined {
  const at = view.startedAt || view.createdAt;
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return undefined;
  const today = date.toDateString() === clock.toDateString();
  const time = today ? date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : date.toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  return { input: inputLine(view), at, time, full: date.toLocaleString() };
}

type RunReader = { readonly api?: object; call<T>(request: (client: { getRun(runId: string): Promise<StudioRunView> }) => Promise<T>): Promise<T> };
const reads = new WeakMap<object, Map<string, Promise<StudioRunView>>>();

/**
 * One read of a run for everything in the run record that opens together (its title and Run notifications): a read
 * asked for while the same client's read of that run, in the same connection epoch, is in flight shares it. A later
 * read, after it settles or in a new epoch, is new.
 */
export function readRun(connection: RunReader, runId: string, epoch: number): Promise<StudioRunView> {
  const key = connection.api ?? connection;
  let runs = reads.get(key);
  if (runs === undefined) reads.set(key, runs = new Map());
  const at = `${epoch}:${runId}`, held = runs.get(at);
  if (held !== undefined) return held;
  let read: Promise<StudioRunView>;
  try { read = connection.call((api) => api.getRun(runId)); } catch (error) { read = Promise.reject(error); }
  const kept = runs;
  const drop = () => { if (kept.get(at) === read) kept.delete(at); };
  read.then(drop, drop);
  kept.set(at, read);
  return read;
}
