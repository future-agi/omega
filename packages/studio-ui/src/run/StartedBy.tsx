// Who started a run, in words: one concern, from the run's own stamp (StudioRunView.startedBy). The person at this Studio
// is "You"; an API client is "API client" (with the userId and the metadata it sent, labelled as the caller's own words,
// which Studio does not check); a schedule is named by its cron expression and its entry. A run with no stamp names no one
// here: its screens keep what they said before.

import { useEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import type { StudioRunRequestView, StudioRunStarter } from "@omega/studio-protocol/client";
import { useOptionalConnection } from "../connection/ConnectionProvider.js";
import { When } from "../app/when-words.js";
import { openSchedule } from "../app/header-actions.js";
import { ownerFirst } from "./reader-words.js";

type JsonObject = NonNullable<StudioRunRequestView["metadata"]>;

/** The short who of a turn's label: "You", a person's name, "API client", "Schedule" or "Caller unknown". */
export function starterWho(starter: StudioRunStarter): string {
  if (starter.kind === "person") return starter.name ?? ownerFirst();
  if (starter.kind === "api") return starter.channel === undefined ? "API client" : starterNoun(starter);
  if (starter.kind === "schedule") return "Schedule";
  return "Caller unknown";
}

/** Who started it, as the noun after "started by": "you", "Ada", "API client", "schedule 0 6 * * *", "an unknown caller". */
export function starterNoun(starter: StudioRunStarter): string {
  if (starter.kind === "person") return starter.name ?? "you";
  if (starter.kind === "api" && starter.channel !== undefined) return `${starter.channel} user ${starter.name}`;
  if (starter.kind === "api") return starter.name === undefined ? "API client" : `API client ${starter.name}`;
  if (starter.kind === "schedule" && starter.schedule !== undefined) return `schedule ${starter.schedule.cron}`;
  if (starter.kind === "schedule") return "a schedule";
  return "an unknown caller";
}

/** The Started by sentence: "Started by API client", "Started by you in Graph", "Started by schedule 0 6 * * * · Run now". */
export function startedByWords(starter: StudioRunStarter): string {
  if (starter.kind === "unknown") return "Caller unknown";
  const where = (starter.kind === "person" || starter.kind === "api") && starter.via === "graph" ? " in Graph" : starter.kind === "api" && (starter.via === "chat" || starter.via === "edit" || starter.via === "retry") ? " in Chat" : "";
  // A schedule deleted since keeps its type and the cron expression it had, marked deleted: not "You", not "Caller unknown".
  const deleted = starter.kind === "schedule" && starter.schedule?.deleted === true ? " (deleted)" : "";
  const runNow = starter.kind === "schedule" && starter.schedule?.runNow === true ? " · Run now" : "";
  return `Started by ${starterNoun(starter)}${where}${deleted}${runNow}`;
}

/** Whether a stamp is the page's own Graph start, which the chat marks "Started in Graph" as before. */
export function startedInGraph(starter: StudioRunStarter | undefined): boolean {
  return starter !== undefined && starter.kind === "person" && starter.via === "graph";
}

const MAX_KEYS = 6;
const MAX_VALUE = 80;
/** The caller's metadata as `key = value` pairs, values cut at 80 characters; past six keys, how many more. */
export function metadataWords(metadata: JsonObject | undefined): string | undefined {
  const keys = Object.keys(metadata ?? {});
  if (metadata === undefined || keys.length === 0) return undefined;
  const pairs = keys.slice(0, MAX_KEYS).map((key) => {
    const value = metadata[key];
    const text = typeof value === "string" ? value : JSON.stringify(value);
    return `${key} = ${text.length > MAX_VALUE ? `${text.slice(0, MAX_VALUE - 1)}…` : text}`;
  });
  return keys.length > MAX_KEYS ? `${pairs.join(", ")} and ${keys.length - MAX_KEYS} more` : pairs.join(", ");
}

/** The caller's metadata, read with the run's request (?include=request) only when the stamp says it sent some. */
function CallerMetadata({ runId }: { readonly runId: string }): ReactElement {
  const value = useOptionalConnection();
  const connection = useRef(value?.connection);
  connection.current = value?.connection;
  const [shown, setShown] = useState<string | null | undefined>(undefined);
  // Read once per run, and again after a reconnect: not on every render.
  useEffect(() => {
    const current = connection.current;
    if (current === undefined) return undefined;
    let live = true;
    void current.call((api) => api.getRunRequest(runId)).then(
      (request) => { if (live) setShown(metadataWords(request?.metadata) ?? null); },
      () => { if (live) setShown(null); });
    return () => { live = false; };
  }, [runId, value?.epoch]);
  if (shown === undefined) return <span className="quiet">Metadata (sent by the caller): reading…</span>;
  if (shown === null) return <span className="quiet">Metadata (sent by the caller) could not be read.</span>;
  return <span>Metadata (sent by the caller): {shown}</span>;
}

export interface StartedByLineProps {
  readonly runId: string;
  readonly starter: StudioRunStarter;
  readonly className: string;
  readonly testId: string;
}

/** The Started by line: who, then what the caller sent about itself, each part after a " · ". */
export function StartedByLine({ runId, starter, className, testId }: StartedByLineProps): ReactElement {
  const parts: Array<{ readonly key: string; readonly node: ReactNode }> = [];
  const schedule = starter.kind === "schedule" ? starter.schedule : undefined;
  if (schedule !== undefined) {
    if (schedule.scheduledAt !== undefined) parts.push({ key: "at", node: <span>Scheduled for <When at={schedule.scheduledAt} /></span> });
    // A live schedule opens in the Schedules dialog, at its row; a deleted one has nothing to open.
    parts.push({ key: "schedule", node: schedule.deleted === true
      ? <span title={`${schedule.cron} in ${schedule.timezone}`}>Schedule: {schedule.entry}</span>
      : <button type="button" className="link-button" data-testid="started-by-schedule" title={`${schedule.cron} in ${schedule.timezone}`}
        onClick={() => openSchedule(schedule.id)}>Schedule: {schedule.entry}</button> });
  }
  if (starter.userId !== undefined) parts.push({ key: "user", node: <span>User ID (sent by the caller): {starter.userId}</span> });
  if (starter.hasMetadata === true) parts.push({ key: "metadata", node: <CallerMetadata runId={runId} /> });
  return (
    <p className={className} data-testid={testId}>
      <span>{startedByWords(starter)}</span>
      {parts.map((part) => <span key={part.key}>{" · "}{part.node}</span>)}
    </p>
  );
}
