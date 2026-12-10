// Mode frames from stored events: one concern, pure. Every frame is made from one event of the run's durable log
// as the run executed (the same log a raw stream and a restart replay), never rebuilt from the finished record:
// `values` and `checkpoints` from each `workflow.checkpointed` (the state that checkpoint persisted), `updates`
// from each finished step (only that node), `messages` from each model delta (its text from the content lane;
// an answer's `completed` gives one more when it releases text the redaction held back, lane-redaction.ts, and a
// `retracted` gives one with `retracted: true` and no text: the call's earlier pieces were a withdrawn draft),
// `tasks` from step starts, retries and results (with a looping step's passes), `custom` from `studio.custom`, `ui` from a `studio.custom` whose data is a UI message or its removal (a graph's push_ui_message), `events` from every event, and
// `debug` from all of them with full state. A `studio.subgraph` event is its nested event under its namespace.
// A Python LangGraph bridge entry's run also stores LangGraph's own stream (adapter-bridge events.ts): `values` and
// `updates` come from its `studio.langgraph` parts (under LangGraph's namespace), and the bridge's own checkpoints and
// step results marked `langgraphNative` give none (its `studio.subgraph` task-status events give no mode frame at all); its model pieces carry LangGraph's chunk and metadata
// (`messages` adds them beside the usual fields, `messages-tuple` is the pair), and its custom data its namespace.
// When the run also asked for LangGraph's `debug` parts (events carry `langgraphDebug`), `debug` is each part as the SDK
// emitted it, `tasks` the payload of its task / task_result parts and `checkpoints` that of its checkpoint parts; the
// run's other events give no `tasks`, `checkpoints` or `debug` frame. A part stored truncated gives none.

import {
  STUDIO_CUSTOM_EVENT_KIND, STUDIO_LANGGRAPH_EVENT_KIND, parseStudioUiItem, STUDIO_SUBGRAPH_EVENT_KIND, isJsonObject, studioLoopPassesOf,
  type JsonObject, type JsonValue, type StudioContentLane, type StudioModeFrame, type StudioStreamMode, type StudioStreamModeRequest
} from "@omega/studio-protocol";
import { publicCheckpointState } from "../../checkpoint-public-state.js";
import { withChatMessages } from "../../chat-messages-state.js";
import type { ChatPrior } from "../../threads/thread-messages.js";
import type { AgentAnswer, AgentAnswerTracker } from "./agent-answer.js";

type Producer = (event: JsonObject, prior: ChatPrior | undefined, runId: string) => JsonValue | undefined;

/** Restores answer tracking from a replay prefix without emitting frames. */
export function primeAgentAnswers(answers: AgentAnswerTracker, stored: JsonObject): void {
  const unwrapped = unwrap(stored);
  if (unwrapped !== undefined) answers.observe(unwrapped.ns, unwrapped.event);
}

/** Only message modes on a content-enabled stream need to synthesize a whole reply. */
export function tracksAgentAnswers(request: StudioStreamModeRequest | undefined, contentLane: StudioContentLane | undefined): boolean {
  return contentLane !== "off" && (request?.modes.some((mode) => mode === "messages" || mode === "messages-tuple") ?? false);
}

/**
 * The frames one stored event gives for `request`, in mode order. With a stream's `answers` tracker, an agent step that ends without
 * having streamed gives its answer as one `messages` / `messages-tuple` frame (agent-answer.ts).
 */
export function studioModeFrames(runId: string, seq: number, stored: JsonObject, request: StudioStreamModeRequest, answers?: AgentAnswerTracker, prior?: ChatPrior): StudioModeFrame[] {
  const unwrapped = unwrap(stored);
  if (unwrapped === undefined) return [];
  const { ns, event } = unwrapped;
  const tokenNs = forwardedTokenNamespace(ns, event);
  if (ns !== null && ns.length > 0 && !request.subgraphs) return [];
  const frames: StudioModeFrame[] = [];
  const answer = answers !== undefined && request.modes.some((mode) => mode === "messages" || mode === "messages-tuple") ? answers.observe(ns, event) : undefined;
  for (const mode of request.modes) {
    // A forwarded token (an agent-as-tool child's, a team member's) names where it came from, so it is a nested frame.
    const own = tokenNs !== undefined && (mode === "messages" || mode === "messages-tuple") ? tokenNs : ns;
    if (own !== ns && !request.subgraphs) continue;
    const data = answer !== undefined && (mode === "messages" || mode === "messages-tuple") ? answerFrame(mode, answer) : PRODUCERS[mode](event, prior, runId);
    if (data !== undefined) frames.push({ mode, runId, seq, ns: own, data });
  }
  return frames;
}

/** An agent's whole answer in LangGraph's message shapes: Studio's `messages` piece, or the `[chunk, metadata]` pair. */
function answerFrame(mode: "messages" | "messages-tuple", answer: AgentAnswer): JsonValue {
  return mode === "messages"
    ? { nodeId: answer.nodeId, text: answer.text, model: null, turn: null, callId: answer.callId }
    : [{ type: "AIMessageChunk", content: answer.text, id: answer.callId }, { langgraph_node: answer.nodeId }];
}

/** The event a stored event stands for, and its namespace (null for custom data, whose graph is not known). */
function unwrap(stored: JsonObject): { readonly ns: readonly string[] | null; readonly event: JsonObject } | undefined {
  if (stored.kind === STUDIO_SUBGRAPH_EVENT_KIND) {
    const metadata = stored.metadata;
    // A Python LangGraph bridge run's live task status (adapter-bridge subgraph-status.ts) is for the raw stream and the UI:
    // LangGraph's own parts already serve those namespaces in its `node:task` dialect, and two dialects in one mode
    // stream would break `stream_subgraphs` parity.
    if (isJsonObject(metadata) && metadata.source === "langgraph-task-status") return undefined;
    if (!isJsonObject(metadata) || !isJsonObject(metadata.event) || !Array.isArray(metadata.ns)) return undefined;
    return { ns: metadata.ns.filter((part): part is string => typeof part === "string"), event: metadata.event };
  }
  // A LangGraph part, model piece or custom datum names LangGraph's namespace itself.
  const metadata = stored.metadata;
  const native = !isJsonObject(metadata) ? undefined
    : stored.kind === STUDIO_LANGGRAPH_EVENT_KIND || stored.kind === STUDIO_CUSTOM_EVENT_KIND ? metadata.ns
    : stored.kind === "workflow.model.stream" && isJsonObject(metadata.langgraph) ? metadata.langgraph.ns : undefined;
  if (Array.isArray(native)) return { ns: native.filter((part): part is string => typeof part === "string"), event: stored };
  return { ns: stored.kind === STUDIO_CUSTOM_EVENT_KIND ? null : [], event: stored };
}

/**
 * A LangGraph part of `mode` (values or updates): its data, as LangGraph emitted it. A part stored truncated (over the
 * bridge's size cap) gives no frame: its marker is not the graph's state, and a client keeps the last real one.
 */
function langgraphPart(event: JsonObject, mode: string): JsonValue | undefined {
  const metadata = event.metadata;
  return event.kind === STUDIO_LANGGRAPH_EVENT_KIND && isJsonObject(metadata) && metadata.mode === mode && Object.hasOwn(metadata, "data")
    && metadata.truncated !== true ? metadata.data ?? null : undefined;
}

/** An event of a run that asked for LangGraph's debug parts: its Omega `tasks` / `checkpoints` / `debug` shapes give no frame. */
const supersededByDebug = (event: JsonObject): boolean => isJsonObject(event.metadata) && event.metadata.langgraphDebug === true;

/** A LangGraph `debug` part's data (`{type, step, timestamp, payload}`), as LangGraph emitted it; none when truncated. */
function debugPart(event: JsonObject): JsonObject | undefined {
  const part = langgraphPart(event, "debug");
  return isJsonObject(part) && isJsonObject(part.payload) ? part : undefined;
}

/** An event whose `values` / `updates` frame the run's LangGraph parts replace. */
const supersededByLangGraph = (event: JsonObject): boolean => isJsonObject(event.metadata) && event.metadata.langgraphNative === true;

/** A LangGraph model piece's chunk (its content the piece's text) and metadata. */
function langgraphMessage(event: JsonObject, text: string | null): { readonly message: JsonObject; readonly metadata: JsonObject } | undefined {
  const langgraph = isJsonObject(event.metadata) ? event.metadata.langgraph : undefined;
  if (!isJsonObject(langgraph) || !isJsonObject(langgraph.message) || !isJsonObject(langgraph.metadata)) return undefined;
  // Content blocks (text redacted across pieces, tool_use input, other blocks by type) are the native list content; any other
  // piece's content is its text.
  return { message: { ...langgraph.message, content: Array.isArray(langgraph.message.content) ? langgraph.message.content : text ?? "" }, metadata: langgraph.metadata };
}

/** A completed piece that releases what the lane held back of its tool-call args, reasoning or text blocks. */
const langgraphTail = (event: JsonObject): boolean => isJsonObject(event.metadata) && isJsonObject(event.metadata.langgraph) && event.metadata.langgraph.tail === true;

/** The model a LangGraph chunk names in its response metadata (stored metadata keeps no `ls_model_name`), or null. */
function modelNameOf(message: JsonObject): string | null {
  const response = message.response_metadata;
  return isJsonObject(response) && typeof response.model_name === "string" ? response.model_name : null;
}

const STEP_RESULT_KINDS = new Set(["workflow.step.finished", "workflow.step.failed", "workflow.step.waiting"]);

const PRODUCERS: Readonly<Record<StudioStreamMode, Producer>> = {
  values: (event, prior, runId) => {
    const part = langgraphPart(event, "values");
    if (part !== undefined) return isJsonObject(part) ? { checkpointId: null, superstep: null, values: part } : undefined;
    const checkpoint = supersededByLangGraph(event) ? undefined : checkpointOf(event);
    return checkpoint === undefined ? undefined : { checkpointId: checkpoint.id, superstep: checkpoint.superstep, values: withChatMessages(publicCheckpointState(checkpoint.state), prior?.messages, prior?.scope ?? runId) };
  },
  updates: (event) => {
    const part = langgraphPart(event, "updates");
    if (part !== undefined) return part;
    if (event.kind !== "workflow.step.finished" || typeof event.nodeId !== "string" || supersededByLangGraph(event)) return undefined;
    const step = isJsonObject(event.step) ? event.step : undefined;
    if (step !== undefined && step.status !== "succeeded") return undefined;
    return { [event.nodeId]: step?.output ?? event.output ?? null };
  },
  messages: (event) => {
    const stream = event.modelStream;
    if (event.kind !== "workflow.model.stream" || !isJsonObject(stream)) return undefined;
    // A withdrawn draft: one frame, no text, telling a client to drop the earlier pieces of this call and turn.
    const retracted = stream.kind === "model.stream.retracted";
    if (!retracted && stream.kind !== "model.stream.delta" && typeof stream.text !== "string" && !langgraphTail(event)) return undefined;
    const text = !retracted && typeof stream.text === "string" ? stream.text : null;
    const langgraph = retracted ? undefined : langgraphMessage(event, text);
    if (langgraph !== undefined) {
      const { message, metadata } = langgraph;
      return {
        nodeId: typeof metadata.langgraph_node === "string" ? metadata.langgraph_node : "",
        text,
        model: typeof metadata.ls_model_name === "string" ? metadata.ls_model_name : modelNameOf(message),
        turn: typeof metadata.langgraph_step === "number" ? metadata.langgraph_step : null,
        callId: typeof message.id === "string" ? message.id : typeof event.runtimeRunId === "string" ? event.runtimeRunId : null,
        message, metadata
      };
    }
    return {
      nodeId: typeof event.nodeId === "string" ? event.nodeId : "",
      text,
      model: typeof event.model === "string" ? event.model : null,
      turn: typeof event.turn === "number" ? event.turn : null,
      callId: typeof event.runtimeRunId === "string" ? event.runtimeRunId : null,
      ...(retracted ? { retracted: true } : {})
    };
  },
  "messages-tuple": (event) => {
    const stream = event.modelStream;
    if (event.kind !== "workflow.model.stream" || !isJsonObject(stream) || stream.kind === "model.stream.retracted") return undefined;
    if (stream.kind !== "model.stream.delta" && typeof stream.text !== "string" && !langgraphTail(event)) return undefined;
    const text = typeof stream.text === "string" ? stream.text : null;
    const langgraph = langgraphMessage(event, text);
    if (langgraph !== undefined) return [langgraph.message, langgraph.metadata];
    // An Omega Agents model piece, in LangGraph's pair shape: an AI message chunk and the node it streamed in.
    return [
      { type: "AIMessageChunk", content: text ?? "", ...(typeof event.runtimeRunId === "string" ? { id: event.runtimeRunId } : {}) },
      { langgraph_node: typeof event.nodeId === "string" ? event.nodeId : "", ...(typeof event.turn === "number" ? { langgraph_step: event.turn } : {}),
        ...(typeof event.model === "string" ? { ls_model_name: event.model } : {}) }
    ];
  },
  ui: (event) => event.kind === STUDIO_CUSTOM_EVENT_KIND && isJsonObject(event.metadata) && parseStudioUiItem(event.metadata.data) !== undefined
    ? event.metadata.data as JsonObject
    : undefined,
  custom: (event) => event.kind === STUDIO_CUSTOM_EVENT_KIND && isJsonObject(event.metadata) && typeof event.metadata.name === "string"
    ? { name: event.metadata.name, data: event.metadata.data ?? null }
    : undefined,
  tasks: (event) => {
    const part = debugPart(event);
    if (part !== undefined) return part.type === "task" || part.type === "task_result" ? part.payload : undefined;
    return supersededByDebug(event) ? undefined : task(event);
  },
  checkpoints: (event) => {
    const part = debugPart(event);
    if (part !== undefined) return part.type === "checkpoint" ? part.payload : undefined;
    const checkpoint = supersededByDebug(event) ? undefined : checkpointOf(event);
    return checkpoint === undefined ? undefined : {
      checkpointId: checkpoint.id, phase: checkpoint.phase, superstep: checkpoint.superstep, next: checkpoint.nextNodeIds,
      completed: checkpoint.completedNodeIds, values: publicCheckpointState(checkpoint.state)
    };
  },
  debug: (event) => {
    const part = debugPart(event);
    if (part !== undefined) return part;
    if (supersededByDebug(event)) return undefined;
    const checkpoint = checkpointOf(event);
    if (checkpoint !== undefined) return { type: "checkpoint", checkpoint: checkpoint as unknown as JsonObject };
    const work = task(event);
    if (work !== undefined) return { type: STEP_RESULT_KINDS.has(String(event.kind)) ? "task_result" : "task", ...work, event };
    return { type: "event", event };
  },
  events: (event) => event
};

interface CheckpointShape {
  readonly id: string;
  readonly phase: string;
  readonly superstep: number;
  readonly nextNodeIds: JsonValue;
  readonly completedNodeIds: JsonValue;
  readonly state: JsonObject;
}

function checkpointOf(event: JsonObject): CheckpointShape | undefined {
  if (event.kind !== "workflow.checkpointed") return undefined;
  // A nested graph's trace event names its checkpoint without its state; only a full checkpoint gives values.
  const checkpoint = event.checkpoint;
  if (!isJsonObject(checkpoint) || typeof checkpoint.id !== "string" || !isJsonObject(checkpoint.state)) return undefined;
  return checkpoint as unknown as CheckpointShape;
}

/** A node starting, retrying, or ending (finished, failed, waiting), with its attempt. */
function task(event: JsonObject): JsonObject | undefined {
  const kind = String(event.kind);
  if (!kind.startsWith("workflow.step.") || typeof event.nodeId !== "string") return undefined;
  const step = isJsonObject(event.step) ? event.step : undefined;
  const phase = kind.slice("workflow.step.".length);
  const passes = studioLoopPassesOf(event);
  return {
    nodeId: event.nodeId,
    phase,
    superstep: typeof event.superstep === "number" ? event.superstep : null,
    attempt: typeof event.attempt === "number" ? event.attempt : typeof step?.attempts === "number" ? step.attempts : null,
    ...(typeof event.nextAttempt === "number" ? { nextAttempt: event.nextAttempt } : {}),
    ...(step === undefined ? {} : { status: step.status ?? null, ...(step.output === undefined ? {} : { output: step.output }) }),
    ...(typeof event.error === "string" ? { error: event.error } : typeof step?.error === "string" ? { error: step.error } : {}),
    // A step inside loops: the pass of each loop it runs in, outermost first ("pass 2 of 3").
    ...(passes === undefined ? {} : { loopPasses: passes as unknown as JsonValue })
  };
}

/** The namespace of a model piece a nested agent forwarded: where its run is, then the segments its event carries (`tool:<callId>`, `member:<id>`). */
function forwardedTokenNamespace(ns: readonly string[] | null, event: JsonObject): readonly string[] | undefined {
  if (event.kind !== "workflow.model.stream" || !Array.isArray(event.path)) return undefined;
  const segments = event.path.filter((part): part is string => typeof part === "string");
  return segments.length === 0 ? undefined : [...(ns ?? []), ...segments];
}
