// Replay collection from tool finishes, independently of call order and without changing recorded tool outcomes.
import type { JsonObject, JsonValue } from "@omega/core";
import { collectedAsk, collectedResult, isStudioAskCollectedBy, isStudioAskOutcome, type StudioAskCollectedBy, type StudioAskOutcome } from "@omega/studio-protocol";

function object(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function own(value: JsonObject, field: string): JsonValue | undefined {
  return Object.hasOwn(value, field) ? value[field] : undefined;
}

export function askIdOf(value: unknown): string | undefined {
  if (!object(value)) return undefined;
  const id = own(value, "askId");
  return typeof id === "string" && id.length > 0 && id.length <= 200 ? id : undefined;
}

type CollectionStatus = NonNullable<StudioAskCollectedBy["status"]>;

function collectionStatus(tool: unknown, { status, open }: Pick<StudioAskOutcome, "status" | "open">): CollectionStatus | undefined {
  return tool === "ask_agent_result" && !open && (status === "done" || status === "failed" || status === "timed_out") ? status : undefined;
}

export function isAskCollection(tool: unknown, ask: Pick<StudioAskOutcome, "status" | "open">): boolean {
  return collectionStatus(tool, ask) !== undefined;
}

export function toolFinish(event: JsonObject): JsonObject | undefined {
  if (own(event, "kind") !== "studio.tool.finished") return undefined;
  const metadata = own(event, "metadata");
  const call = object(metadata) ? own(metadata, "toolCall") : undefined;
  return object(call) ? call : undefined;
}

function eventAskId(call: JsonObject): string | undefined {
  // Earlier local-lane events kept the id in the result alone.
  return askIdOf(call) ?? askIdOf(own(call, "result"));
}

export function scopedToolCallKey(event: JsonObject, callId: string): string {
  // Keyed from strings only, so no toJSON can rewrite the key.
  const part = (value: unknown): string => (typeof value === "string" ? JSON.stringify(value) : "null");
  return `[${part(own(event, "workflowRunId"))},${part(own(event, "nodeId"))},${JSON.stringify(callId)}]`;
}

export function openAskCallOf(event: JsonObject): { callId: string; askId: string | undefined; tool: string } | undefined {
  const call = toolFinish(event);
  if (call === undefined) return undefined;
  const ask = own(call, "ask");
  const callId = own(call, "callId");
  const tool = own(call, "toolName");
  if (typeof callId !== "string" || (tool !== "ask_agent" && tool !== "ask_agent_result") || !isStudioAskOutcome(ask) || !ask.open) return undefined;
  return { callId, askId: eventAskId(call), tool };
}

/** Terminal collections and their asking calls, keyed by handle across a session's recorded runs. */
export class StudioAskCollections {
  private readonly began = new Map<string, number>();
  private readonly collected = new Map<string, { readonly callId: string; readonly at: number; readonly status: CollectionStatus; readonly afterMs?: number }>();

  add(events: Iterable<JsonObject>, wanted?: ReadonlySet<string>): void {
    for (const event of events) {
      const call = toolFinish(event);
      if (call === undefined) continue;
      const id = eventAskId(call);
      if (id === undefined || (wanted !== undefined && !wanted.has(id))) continue;
      const ask = own(call, "ask");
      const callId = own(call, "callId");
      if (!isStudioAskOutcome(ask) || typeof callId !== "string") continue;
      const timestamp = own(event, "timestamp");
      const at = typeof timestamp === "string" ? Date.parse(timestamp) : NaN;
      const tool = own(call, "toolName");
      if (wanted === undefined && tool === "ask_agent" && ask.open && Number.isFinite(at)) {
        const durationMs = own(call, "durationMs");
        const began = at - (typeof durationMs === "number" && Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0);
        this.began.set(id, Math.min(began, this.began.get(id) ?? began));
      }
      const status = collectionStatus(tool, ask);
      if (status === undefined) continue;
      const collects = own(call, "collects");
      const afterMs = isStudioAskCollectedBy(collects) ? collects.afterMs : undefined;
      if (!Number.isFinite(at) && afterMs === undefined) continue;
      const recordedAt = Number.isFinite(at) ? at : Infinity;
      const earlier = this.collected.get(id);
      if (earlier !== undefined && earlier.at <= recordedAt) continue;
      this.collected.set(id, { callId, at: recordedAt, status, ...(afterMs === undefined ? {} : { afterMs }) });
    }
  }

  /** Whether a recorded settlement precedes anything that could happen in a peer starting at `at`. */
  settledBy(id: string, at: number): boolean {
    const end = this.collected.get(id);
    return end !== undefined && end.at <= at && this.forAsk(id) !== undefined;
  }

  forAsk(id: string): StudioAskCollectedBy | undefined {
    const end = this.collected.get(id);
    if (end === undefined) return undefined;
    const began = this.began.get(id);
    const afterMs = end.afterMs ?? (began === undefined ? undefined : Math.max(0, end.at - began));
    return afterMs === undefined ? undefined : { callId: end.callId, afterMs, status: end.status };
  }

  /** Collection evidence for this run's individual tool finishes, including polls of the same handle. */
  forRun(events: readonly JsonObject[]): ReadonlyMap<JsonObject, StudioAskCollectedBy> {
    const opens = events.flatMap((event) => {
      const open = openAskCallOf(event);
      return open === undefined ? [] : [{ event, ...open }];
    });
    const byEvent = new Map<JsonObject, StudioAskCollectedBy>();
    if (opens.length === 0) return byEvent;

    // Older logs may have only `collects.callId`. A bare id can name an asking call only if there is one candidate.
    const targets = new Map<string, { key: string; askId: string | undefined } | null>();
    for (const { event, callId, askId, tool } of opens) {
      if (tool !== "ask_agent") continue;
      const key = scopedToolCallKey(event, callId);
      const previous = targets.get(callId);
      if (previous === undefined) targets.set(callId, { key, askId });
      else if (previous !== null && (previous.key !== key || previous.askId !== askId)) targets.set(callId, null);
    }
    const legacyByCall = new Map<string, StudioAskCollectedBy>();
    const legacyByHandle = new Map<string, StudioAskCollectedBy>();
    for (const event of events) {
      const call = toolFinish(event);
      if (call === undefined) continue;
      const collects = own(call, "collects");
      if (!isStudioAskCollectedBy(collects)) continue;
      const target = targets.get(collects.callId);
      if (target == null) continue;
      const id = eventAskId(call);
      // With handles at both ends, use the handle join only, even if the call ids match.
      if (id !== undefined && target.askId !== undefined) continue;
      const ask = own(call, "ask");
      const callId = own(call, "callId");
      if (typeof callId !== "string" || !isStudioAskOutcome(ask)) continue;
      const status = collectionStatus(own(call, "toolName"), ask);
      if (status === undefined) continue;
      const by = { callId, afterMs: collects.afterMs, status };
      if (target.askId === undefined && !legacyByCall.has(target.key)) legacyByCall.set(target.key, by);
      else if (target.askId !== undefined && !legacyByHandle.has(target.askId)) legacyByHandle.set(target.askId, by);
    }
    for (const { event, callId, askId, tool } of opens) {
      const by = askId !== undefined ? this.forAsk(askId) ?? legacyByHandle.get(askId) :
        tool === "ask_agent" ? legacyByCall.get(scopedToolCallKey(event, callId)) : undefined;
      if (by !== undefined) byEvent.set(event, by);
    }
    return byEvent;
  }
}

export function askSettlements(events: readonly JsonObject[], history?: StudioAskCollections): ReadonlyMap<JsonObject, StudioAskCollectedBy> {
  const collects = history ?? new StudioAskCollections();
  if (history === undefined) collects.add(events);
  return collects.forRun(events);
}

/** The outcome and its raw result get the same collection marker, without changing their historical status. */
export function settledAskCall<T extends { readonly ask?: StudioAskOutcome; readonly result?: JsonValue }>(call: T, by: StudioAskCollectedBy | undefined): T {
  const ask = (by === undefined ? undefined : collectedAsk(call.ask, by)) ?? call.ask;
  if (ask?.collectedBy === undefined) return call;
  const result = collectedResult(call.result, ask.collectedBy);
  return ask === call.ask && result === call.result ? call : { ...call, ask, ...(result === undefined ? {} : { result }) };
}
