// The content lane's served/log text, redacted across pieces: one concern. Each raw model delta is persisted on its
// own event, and the per-body redactor only sees whole values, so a manifest env value a model echoes over two
// deltas would reach the browser in two halves. A served follower's events pass here in order (run-follow.ts), as
// does the separate log copy (run-execution.ts), never the resumable state: one model answer (one agent run and turn, top-level or in a
// nested graph) share a stream redactor (http/redaction.ts). What it still holds is always the possible start of a
// value, so it is released, redacted, only when an answer that never failed `completed` (as the `modelStream.text`
// of that event). An answer that is `retracted` (a live router route or a verifier withdrew the draft) drops what it
// held, and the draft after it starts clean. A `failed` answer drops what it held and sends no more text: core fails
// the call whatever follows (unless a retraction starts a new draft), so nothing after the failure is the answer,
// and a value it was echoing never reaches a client in part. A `started` event begins a new answer under its run
// and turn, so nothing an earlier one held or failed is carried into it. The Calls tab's `studio.model.delta` text
// (calls/model-calls.ts) is held back the same way, per step, model and turn: a `started`, `retracted` or `failed`
// answer of that turn drops what it held, and the call's `studio.model.called` (which carries the whole response,
// redacted as every body is) drops the rest, so a value cut off inside a withdrawn or failed draft never shows.

import { REDACTED_PLACEHOLDER, type AgentWorkflowStreamEvent, type JsonObject } from "@omega/core";
import { STUDIO_MODEL_CALL_EVENT_KIND, STUDIO_MODEL_DELTA_EVENT_KIND, STUDIO_SUBGRAPH_EVENT_KIND } from "@omega/studio-protocol";
import { studioLaneKey } from "./content-lane.js";
import { redactStudioValue, StudioStreamRedactor, type StudioSecretSet } from "../../http/redaction.js";

/** Events after which an answer's held text is dropped unsent and its text is sent again: a new answer, a new draft. */
const ANSWER_RESETS = new Set(["model.stream.started", "model.stream.retracted"]);

// Any object, JSON-safe or not: a field this lane protects must never slip past on a value it cannot vouch for.
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The most one streamed LangGraph field (tool-call args, reasoning, a text block, logprob tokens) may hold back; past it the tail is hidden. */
const MAX_HELD_BYTES = 8 * 1024;

/** A held-back stream of one LangGraph message field, and where its released tail goes on the message's completed event. */
interface FieldStream { readonly redactor: StudioStreamRedactor; readonly tail: (rest: string, message: JsonObject) => void }

/** An own string field, or undefined: an inherited field of a hostile object is never data. */
const ownText = (value: Record<string, unknown>, key: string): string | undefined => {
  const found = Object.hasOwn(value, key) ? value[key] : undefined;
  return typeof found === "string" ? found : undefined;
};

const identityOf = (message: JsonObject): JsonObject => ({ ...(typeof message.type === "string" ? { type: message.type } : {}),
  ...(typeof message.id === "string" ? { id: message.id } : {}) });

export type StudioLaneRedaction = (event: AgentWorkflowStreamEvent) => AgentWorkflowStreamEvent;

/** One attempt's redaction of model text; without values to redact, events pass unchanged. */
export function createLaneRedaction(secrets: StudioSecretSet | undefined, options?: {
  readonly placeholder: string;
  readonly redactValue: <T>(value: T) => T;
}): StudioLaneRedaction {
  if (secrets === undefined) return (event) => event;
  const maskValue = options?.redactValue ?? ((value) => redactStudioValue(value, secrets));
  const open = new Map<string, StudioStreamRedactor>();
  // Answers that reported a failure since they started (or were last retracted): their text is no longer sent.
  const failed = new Set<string>();
  // The Calls tab's streamed text, per step, model and turn.
  const deltas = new Map<string, StudioStreamRedactor>();
  const callKey = (nodeId: unknown, model: unknown, turn: unknown, ns?: unknown) => `${String(nodeId)}#${String(model)}#${String(turn)}${Array.isArray(ns) && ns.length > 0 && ns.every((part) => typeof part === "string") ? `#${ns.map((part) => `${part.length}:${part}`).join(",")}` : ""}`;
  const redactDelta = (event: JsonObject): JsonObject => {
    const metadata = event.metadata;
    if (!isObject(metadata)) return event;
    const delta = metadata.modelDelta;
    if (!isObject(delta) || typeof delta.text !== "string") return event;
    const key = callKey(event.nodeId, delta.model, delta.turn, delta.ns);
    const redactor = deltas.get(key) ?? new StudioStreamRedactor(secrets);
    deltas.set(key, redactor);
    return { ...event, metadata: { ...metadata, modelDelta: { ...delta, text: redactor.push(delta.text) } } };
  };
  // The tool-call content of LangGraph model pieces (metadata.langgraph.message), per answer: streamed strings (tool-call
  // args, reasoning kwargs, text blocks, logprob tokens) share the text lane's cross-piece redaction, each with its own
  // byte-capped redactor; whole values (tool_calls, tool_use input, artifact, echoes) get whole-value redaction.
  const fields = new Map<string, Map<string, FieldStream>>();
  const redactMessage = (key: string, message: JsonObject): JsonObject => {
    const dead = failed.has(key);
    const push = (name: string, text: string, tail: FieldStream["tail"]): string => {
      if (dead) return "";
      const group = fields.get(key) ?? new Map<string, FieldStream>();
      fields.set(key, group);
      const stream = group.get(name) ?? { redactor: new StudioStreamRedactor(secrets, MAX_HELD_BYTES), tail };
      group.set(name, stream);
      return stream.redactor.push(text);
    };
    const out: JsonObject = { ...message };
    if (Array.isArray(message.tool_call_chunks)) {
      out.tool_call_chunks = message.tool_call_chunks.map((call, position) => {
        if (!isObject(call) || typeof call.args !== "string") return call;
        const index = typeof call.index === "number" ? call.index : position;
        return { ...call, args: push(`args#${index}`, call.args, (rest, tail) => {
          tail.tool_call_chunks = [...(Array.isArray(tail.tool_call_chunks) ? tail.tool_call_chunks : []), { type: "tool_call_chunk", index, args: rest }];
        }) } as JsonObject;
      });
    }
    for (const name of ["tool_calls", "invalid_tool_calls", "artifact"] as const) {
      if (Object.hasOwn(message, name)) out[name] = maskValue(message[name]!);
    }
    if (isObject(message.additional_kwargs)) {
      const kwargs: JsonObject = {};
      for (const [name, value] of Object.entries(message.additional_kwargs)) {
        kwargs[name] = typeof value === "string" ? push(`kwarg#${name}`, value, (rest, tail) => {
          tail.additional_kwargs = { ...(isObject(tail.additional_kwargs) ? tail.additional_kwargs : {}), [name]: rest };
        }) : maskValue(value);
      }
      out.additional_kwargs = kwargs;
    }
    if (Array.isArray(message.content)) {
      out.content = message.content.map((block, position) => {
        if (!isObject(block)) return block;
        if (block.type !== "text" || typeof block.text !== "string") return maskValue(block);
        const index = typeof block.index === "number" ? block.index : position;
        return { ...block, text: push(`block#${index}`, block.text, (rest, tail) => {
          tail.content = [...(Array.isArray(tail.content) ? tail.content : []), { type: "text", index, text: rest }];
        }) } as JsonObject;
      });
    }
    const logprobs = isObject(message.response_metadata) && isObject(message.response_metadata.logprobs) ? message.response_metadata.logprobs : undefined;
    if (logprobs !== undefined && Array.isArray(logprobs.content)) {
      // Each token is the slice of the redacted token stream (a held token is "", a token inside a masked span becomes the
      // marker). An alternative token is masked on its own, and follows the chosen token's mask where that was changed.
      const noTail: FieldStream["tail"] = () => undefined;
      const content = logprobs.content.map((item) => {
        const itemToken = isObject(item) ? ownText(item, "token") : undefined;
        if (!isObject(item) || itemToken === undefined) return item;
        const chosen = push("logprobs", itemToken, noTail);
        const alternatives = Array.isArray(item.top_logprobs) ? item.top_logprobs.map((alt) => {
          const altToken = isObject(alt) ? ownText(alt, "token") : undefined;
          if (!isObject(alt) || altToken === undefined) return alt;
          const token = altToken === itemToken ? chosen : chosen === itemToken ? secrets.redact(altToken) : chosen === "" ? "" : options?.placeholder ?? REDACTED_PLACEHOLDER;
          return { ...alt, token };
        }) : item.top_logprobs;
        return { ...item, token: chosen, ...(alternatives === undefined ? {} : { top_logprobs: alternatives }) } as JsonObject;
      });
      out.response_metadata = { ...(message.response_metadata as JsonObject), logprobs: { ...logprobs, content } };
    }
    return out;
  };
  // The piece's chunk after the text lane has handled the event: redacted while the answer streams, replaced by its
  // identity plus released tails on `completed`, and dropped with what it held on a new answer, a retraction or a failure.
  const redactPiece = (event: JsonObject): JsonObject => {
    const stream = event.modelStream;
    const metadata = event.metadata;
    const langgraph = isObject(metadata) ? metadata.langgraph : undefined;
    if (!isObject(stream) || !isObject(metadata) || !isObject(langgraph) || !isObject(langgraph.message)) return event;
    const key = studioLaneKey(event.runtimeRunId, event.turn, event.path);
    const replace = (message: JsonObject, extra: JsonObject = {}): JsonObject => ({ ...event, metadata: { ...metadata, langgraph: { ...langgraph, message, ...extra } } });
    if ((typeof stream.kind === "string" && ANSWER_RESETS.has(stream.kind)) || stream.kind === "model.stream.failed") {
      fields.delete(key);
      return replace(identityOf(langgraph.message));
    }
    if (stream.kind === "model.stream.completed") {
      const tail = identityOf(langgraph.message);
      let released = false;
      for (const field of fields.get(key)?.values() ?? []) {
        const rest = field.redactor.flush();
        if (rest !== "") { field.tail(rest, tail); released = true; }
      }
      fields.delete(key);
      return replace(tail, released ? { tail: true } : {});
    }
    return replace(redactMessage(key, langgraph.message));
  };
  const redact = (event: JsonObject): JsonObject => {
    if (event.kind === "workflow.model.stream") return redactPiece(redactText(event));
    return redactText(event);
  };
  const redactText = (event: JsonObject): JsonObject => {
    if (event.kind === STUDIO_MODEL_DELTA_EVENT_KIND) return redactDelta(event);
    if (event.kind === STUDIO_MODEL_CALL_EVENT_KIND) {
      const call = isObject(event.metadata) ? event.metadata.modelCall : undefined;
      if (isObject(call)) {
        // The call's text is every namespace's of that node, model and turn: the call event names none of its own.
        const own = callKey(event.nodeId, call.model, call.turn);
        for (const key of [...deltas.keys()]) if (key === own || key.startsWith(`${own}#[`)) deltas.delete(key);
      }
      return event;
    }
    const stream = event.modelStream;
    if (event.kind !== "workflow.model.stream" || !isObject(stream)) return event;
    // A new answer, a withdrawn draft or a failure drops the Calls text it held; reasoning, tool-call and other events
    // between deltas leave it as it is.
    if ((typeof stream.kind === "string" && ANSWER_RESETS.has(stream.kind)) || stream.kind === "model.stream.failed") {
      deltas.delete(callKey(event.nodeId, event.model, event.turn, event.path));
    }
    const key = studioLaneKey(event.runtimeRunId, event.turn, event.path);
    if (stream.kind === "model.stream.delta" && typeof stream.text === "string") {
      if (failed.has(key)) return { ...event, modelStream: { ...stream, text: "" } };
      const redactor = open.get(key) ?? new StudioStreamRedactor(secrets);
      open.set(key, redactor);
      return { ...event, modelStream: { ...stream, text: redactor.push(stream.text) } };
    }
    if (typeof stream.kind === "string" && ANSWER_RESETS.has(stream.kind)) {
      open.delete(key);
      failed.delete(key);
      return event;
    }
    if (stream.kind === "model.stream.failed") {
      open.delete(key);
      failed.add(key);
      return event;
    }
    if (stream.kind !== "model.stream.completed") return event;
    const redactor = open.get(key);
    open.delete(key);
    failed.delete(key);
    const rest = redactor?.flush() ?? "";
    return rest === "" ? event : { ...event, modelStream: { ...stream, text: rest } };
  };
  return (event) => {
    const kind = event.kind as string;
    if (kind === "workflow.model.stream" || kind === STUDIO_MODEL_DELTA_EVENT_KIND || kind === STUDIO_MODEL_CALL_EVENT_KIND) {
      return redact(event as unknown as JsonObject) as unknown as AgentWorkflowStreamEvent;
    }
    const metadata = event.metadata;
    if ((event.kind as string) !== STUDIO_SUBGRAPH_EVENT_KIND || !isObject(metadata) || !isObject(metadata.event)) return event;
    const nested = redact(metadata.event as JsonObject);
    return nested === metadata.event ? event : { ...event, metadata: { ...metadata, event: nested } };
  };
}
