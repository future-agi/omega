import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { JsonObject, JsonValue } from "@omega/core";
import type { OmegaAgentEvent, OmegaAgentHandle, OmegaAgentInput, OmegaAgentRunResult } from "./types.js";

/**
 * `omega-agents-observation/v1`: the stable, JSON-only view of one invocation for a host UI to consume.
 * Studio has no Omega Agents adapter in this release. Each envelope is one actual `OmegaAgentEvent`, in order; nothing
 * is synthesized. Delegated specialists' events are flattened with their `agentPath`.
 */
export const OMEGA_AGENT_OBSERVATION_PROTOCOL = "omega-agents-observation/v1" as const;

export const OMEGA_AGENT_OBSERVATION_KINDS = [
  "run.started", "run.resumed", "model", "tool.started", "tool.finished", "approval.requested", "todo.updated",
  "turn.committed", "context", "memory", "delegation.started", "delegation.finished", "run.suspended", "run.budget", "run.finished", "handoff.transferred"
] as const;
export type OmegaAgentObservationKind = typeof OMEGA_AGENT_OBSERVATION_KINDS[number];

export interface OmegaAgentObservation {
  readonly protocol: typeof OMEGA_AGENT_OBSERVATION_PROTOCOL;
  /** One per observed invocation. */
  readonly streamId: string;
  /** 1, 2, 3, ... with no gaps, in emission order. */
  readonly seq: number;
  /** `${streamId}:${seq}`: unique, stable for the life of the record. */
  readonly id: string;
  /** ISO time the harness emitted the event. */
  readonly at: string;
  /** The named session, or the invocation's random correlation id (empty only before `run.started`). */
  readonly sessionId: string;
  /** `[]` for the main agent; `["north"]` for a specialist it delegated to; `["north", "sub"]` one level deeper. */
  readonly agentPath: readonly string[];
  /** For a specialist's event: the `delegation.started` callId it belongs to. */
  readonly delegationCallId?: string;
  readonly kind: OmegaAgentObservationKind;
  /** Kind-specific JSON; strings over 4000 characters are cut and marked. */
  readonly data: JsonObject;
}

const MAX_TEXT = 4000;
const MAX_ITEMS = 200;

/** JSON-only, bounded copy: long strings are cut and marked, non-JSON values dropped, depth capped. */
export function jsonSafe(value: unknown, depth = 0): JsonValue {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") return value.length <= MAX_TEXT ? value : `${value.slice(0, MAX_TEXT)}…[truncated ${value.length - MAX_TEXT} characters]`;
  if (depth >= 12) return "[depth limit]";
  if (value instanceof Error) return { error: jsonSafe(value.message, depth + 1) };
  if (Array.isArray(value)) return value.slice(0, MAX_ITEMS).map((item) => jsonSafe(item, depth + 1) ?? null);
  if (typeof value === "object") {
    const out: JsonObject = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (item === undefined || typeof item === "function" || typeof item === "symbol" || typeof item === "bigint") continue;
      out[key] = jsonSafe(item, depth + 1);
    }
    return out;
  }
  return null;
}

const object = (value: unknown): JsonObject => jsonSafe(value) as JsonObject;

/** The run result without its trace or configuration: what a UI shows when a run ends. */
export function runSummary(result: OmegaAgentRunResult): JsonObject {
  const { traceEvents: _trace, composition: _composition, capabilities: _capabilities, todos, ...rest } = result;
  return object({ ...rest, todos: todos.items });
}

function mapped(event: OmegaAgentEvent): { kind: OmegaAgentObservationKind; data: JsonObject } | undefined {
  switch (event.type) {
    case "start": return { kind: "run.started", data: {} };
    case "resumed": return { kind: "run.resumed", data: object({ approvalId: event.approvalId, decisions: event.decisions, turn: event.turn }) };
    case "model": {
      const e = event.event;
      const text = typeof e.content === "string" ? e.content : undefined;
      return { kind: "model", data: object({ turn: event.turn, ...(event.agent ? { agent: event.agent } : {}), type: e.kind.replace("model.stream.", ""), ...(text !== undefined ? { text } : {}),
        ...(e.toolCall ? { toolCall: { id: e.toolCall.id, name: e.toolCall.name } } : {}), ...(e.error ? { error: e.error } : {}) }) };
    }
    case "tool-start": return { kind: "tool.started", data: object({ turn: event.turn, tool: event.tool, callId: event.callId, ...(event.agent ? { agent: event.agent } : {}) }) };
    case "tool-result": {
      const r = event.result as { id?: unknown; content?: unknown; error?: unknown; metadata?: { replayed?: unknown } } | undefined;
      return { kind: "tool.finished", data: object({ turn: event.turn, tool: event.tool, ...(event.agent ? { agent: event.agent } : {}), callId: r?.id, ok: event.ok, replayed: r?.metadata?.replayed === true,
        ...(r?.content !== undefined ? { content: typeof r.content === "string" ? r.content : JSON.stringify(r.content) } : {}),
        ...(typeof r?.error === "string" ? { error: r.error } : {}) }) };
    }
    // A specialist's request is emitted by the shared approval gate, not inside its child stream: `agent` names it.
    // `decided` is present when a resume already holds the answer: show it, do not prompt.
    case "approval": return { kind: "approval.requested", data: object({ agent: event.agent ?? "main", callId: event.request.callId, toolName: event.request.toolName,
      arguments: event.request.arguments, reason: event.request.reason, ...(event.request.risk ? { risk: event.request.risk } : {}),
      ...(event.decided !== undefined ? { decided: event.decided } : {}) }) };
    case "todo": return { kind: "todo.updated", data: object({ items: event.state.items }) };
    case "turn": return { kind: "turn.committed", data: { turn: event.turn } };
    case "context": { const { type: _t, ...rest } = event; return { kind: "context", data: object(rest) }; }
    case "memory": { const { type: _t, ...rest } = event; return { kind: "memory", data: object(rest) }; }
    case "delegation": return event.action === "started"
      ? { kind: "delegation.started", data: object({ agent: event.agent, callId: event.callId, depth: event.depth, task: event.task }) }
      : { kind: "delegation.finished", data: object(event.record) };
    case "handoff": return { kind: "handoff.transferred", data: object({ from: event.from, to: event.to, depth: event.depth, reason: event.reason }) };
    case "suspended": return { kind: "run.suspended", data: object({ pendingApproval: event.pendingApproval }) };
    case "budget": return { kind: "run.budget", data: object(event.budget) };
    case "finish": return { kind: "run.finished", data: runSummary(event.result) };
    default: return undefined;
  }
}

/** Turns a handle's events into envelopes; one instance per observed invocation. */
export function observationMapper(options: { readonly streamId?: string; readonly now?: () => Date } = {}) {
  const streamId = options.streamId ?? randomUUID();
  const now = options.now ?? (() => new Date());
  let seq = 0;
  let sessionId = "";
  const map = (event: OmegaAgentEvent, agentPath: readonly string[], delegationCallId?: string): OmegaAgentObservation[] => {
    if (event.type === "child") return map(event.event, [...agentPath, event.agent], event.callId);
    if (event.type === "start" && agentPath.length === 0) sessionId = event.sessionId;
    const m = mapped(event);
    if (!m) return [];
    seq++;
    return [{ protocol: OMEGA_AGENT_OBSERVATION_PROTOCOL, streamId, seq, id: `${streamId}:${seq}`, at: now().toISOString(), sessionId,
      agentPath: [...agentPath], ...(delegationCallId !== undefined ? { delegationCallId } : {}), kind: m.kind, data: m.data }];
  };
  return { streamId, map: (event: OmegaAgentEvent) => map(event, []) };
}

/**
 * Observe one invocation (a task, or a resume of a suspended session). Stopping consumption cancels it, exactly
 * like stopping `handle.stream`.
 */
export function observeOmegaAgent(handle: Pick<OmegaAgentHandle, "stream">, input: OmegaAgentInput, options: { readonly streamId?: string } = {}): AsyncGenerator<OmegaAgentObservation> {
  let mapper: ReturnType<typeof observationMapper> | undefined;
  let source: AsyncIterator<OmegaAgentEvent> | undefined;
  const buffered: OmegaAgentObservation[] = [];
  let closed = false;
  let pending = Promise.resolve();
  let closing: Promise<IteratorResult<OmegaAgentEvent>> | undefined;
  const close = async () => {
    if (!closed) {
      closed = true; buffered.length = 0;
      // Do not queue cancellation behind next(): the provider may be silent indefinitely.
      closing = source?.return?.();
    }
    await closing;
  };
  return {
    next() {
      // Preserve generator ordering even when a consumer requests several observations at once.
      const next = pending.then(async (): Promise<IteratorResult<OmegaAgentObservation>> => {
        if (closed) return { done: true, value: undefined };
        try {
          // Like the original generator, do not start an invocation until first consumption.
          mapper ??= observationMapper(options);
          source ??= handle.stream(input)[Symbol.asyncIterator]();
          while (!closed) {
            const observation = buffered.shift();
            if (observation) return { done: false, value: observation };
            const event = await source.next();
            if (event.done) { closed = true; break; }
            if (!closed) buffered.push(...mapper.map(event.value));
          }
          return { done: true, value: undefined };
        } catch (error) {
          await close();
          throw error;
        }
      });
      pending = next.then(() => undefined, () => undefined);
      return next;
    },
    async return(value) { await close(); return { done: true, value: await value }; },
    async throw(error) { await close(); throw error; },
    [Symbol.asyncIterator]() { return this; }
  };
}

/** Throws unless `value` is a well-formed v1 envelope whose JSON round trip is identical. */
export function assertOmegaAgentObservation(value: unknown): asserts value is OmegaAgentObservation {
  const o = value as Partial<OmegaAgentObservation> | null;
  const fail = (why: string): never => { throw new TypeError(`Invalid omega-agents observation: ${why}`); };
  if (o === null || typeof o !== "object") fail("not an object");
  if (o!.protocol !== OMEGA_AGENT_OBSERVATION_PROTOCOL) fail("protocol");
  if (typeof o!.streamId !== "string" || !o!.streamId) fail("streamId");
  if (!Number.isSafeInteger(o!.seq) || o!.seq! < 1) fail("seq");
  if (o!.id !== `${o!.streamId}:${o!.seq}`) fail("id");
  if (typeof o!.at !== "string" || Number.isNaN(Date.parse(o!.at))) fail("at");
  if (typeof o!.sessionId !== "string") fail("sessionId");
  if (!Array.isArray(o!.agentPath) || o!.agentPath.some((a) => typeof a !== "string" || !a)) fail("agentPath");
  if ((o!.delegationCallId !== undefined) !== (o!.agentPath!.length > 0) || (o!.delegationCallId !== undefined && typeof o!.delegationCallId !== "string")) fail("delegationCallId");
  if (!OMEGA_AGENT_OBSERVATION_KINDS.includes(o!.kind as OmegaAgentObservationKind)) fail("kind");
  if (o!.data === null || typeof o!.data !== "object" || Array.isArray(o!.data)) fail("data");
  const allowed = new Set(["protocol", "streamId", "seq", "id", "at", "sessionId", "agentPath", "delegationCallId", "kind", "data"]);
  if (Object.keys(o!).some((key) => !allowed.has(key))) fail("unknown field");
  if (!isDeepStrictEqual(JSON.parse(JSON.stringify(o)), o)) fail("not plain JSON (a value does not survive a JSON round trip)");
}
