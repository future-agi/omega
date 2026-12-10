// How a chat turn executes: one concern. The turn's run goes through the module's own app.runWorkflow (tools
// scoped, guardrails attached, the same in the worker as in process) on a conversation view of the app: the
// agent's top-level model run starts from the turn's history and its message (core's RunInput.history), so
// the model sees the conversation as messages. The reply's streamed text is the local content lane's
// (`modelStream.text`, stream/modes/content-lane.ts): the app's runtime is handed to the attempt's taps, so the
// text is redacted across pieces before it is stored or shown (lane-redaction.ts) and `--content-lane=off`
// keeps none of it. With the lane on, the view copies the tool calls the model streams (whole, with their
// arguments) onto the turn's `workflow.model.stream` events as `metadata.chat`; core's events keep only their
// argument keys, the lane off copies nothing, and the trace is never given this copy.

import type {
  AgentSpec, AgentWorkflowRunInput, AgentWorkflowStreamEvent, AgentWorkflowStreamEventHandler, Message, ModelStreamEvent, OmegaApp,
  OmegaRuntime, OmegaWorkflowLike, OmegaWorkflowResumeOptions, OmegaWorkflowRunOptions, RunInput
} from "@omega/core";
import { studioChatTurnOf, type StudioChatStreamPiece } from "@omega/studio-protocol";
import type { StudioWorkflowApp } from "../runs/executor.js";
import { studioContentLaneOn } from "../stream/modes/attempt-taps.js";

type RuntimeRunOptions = Parameters<OmegaRuntime["run"]>[2];

/** The conversation one run carries: earlier messages, then the new one. */
export interface StudioChatConversation {
  readonly history: readonly Message[];
  readonly message: string;
}

/** A chat turn's input as a conversation; any other input is one message with no history. */
export function conversationOf(input: AgentWorkflowRunInput["input"]): StudioChatConversation {
  const turn = studioChatTurnOf(input);
  if (turn !== undefined) return { history: turn.history.map((item) => ({ role: item.role, content: item.content })), message: turn.message };
  return { history: [], message: typeof input === "string" ? input : JSON.stringify(input) };
}

/**
 * What the entry's team needs of the app behind a chat view (team/carried.ts, team/register.ts): its agents, one agent's spec,
 * and registering an agent again. The view answers each from the app itself, so a chat entry has a team like any other.
 */
function teamAccess(app: OmegaApp): Pick<OmegaApp, "getAgent" | "registerAgent"> & { readonly studioAgents: () => readonly AgentSpec[] } {
  const registered = (app as unknown as { readonly agents?: ReadonlyMap<string, AgentSpec> }).agents;
  return {
    getAgent: (id?: string) => app.getAgent(id),
    registerAgent: (item) => app.registerAgent(item),
    studioAgents: () => registered instanceof Map ? [...registered.values()] : []
  };
}

export function studioChatApp(app: OmegaApp, agentId: string): StudioWorkflowApp & Pick<OmegaApp, "runtime" | "tools" | "getAgent" | "registerAgent"> {
  return {
    ...teamAccess(app),
    // The runtime the turn's code runs on: the attempt's taps (content lane, nested graphs, handoffs) wrap it.
    runtime: app.runtime,
    // The step hooks look up the actual tool inside the workflow's scope, including the injected ask tool.
    tools: app.tools,
    runWorkflow: (workflow: OmegaWorkflowLike, input, options: OmegaWorkflowRunOptions = {}) => {
      const turn = new ChatTurnCapture(studioContentLaneOn() ? options.onEvent : undefined);
      return app.runWorkflow.call(conversationApp(app, agentId, conversationOf(input), turn), workflow, input, turn.options(options));
    },
    resumeWorkflow: (workflow: OmegaWorkflowLike, input, options: OmegaWorkflowResumeOptions) => {
      const turn = new ChatTurnCapture(studioContentLaneOn() ? options.onEvent : undefined);
      return app.resumeWorkflow.call(conversationApp(app, agentId, conversationOf(input), turn), workflow, input, turn.options(options));
    }
  };
}

/**
 * The app as one turn sees it: everything is the app's own (its tools, agents, registries, stores), except that
 * its runtime is a view whose `run` of the chat agent starts from the conversation. Nothing on the app changes.
 */
function conversationApp(app: OmegaApp, agentId: string, conversation: StudioChatConversation, turn: ChatTurnCapture): OmegaApp {
  const runtime = app.runtime;
  const run = (agent: AgentSpec, input: RunInput, options: RuntimeRunOptions = {}) => {
    if (agent.id !== agentId) return runtime.run(agent, input, options);
    const onModelStreamEvent = options.onModelStreamEvent;
    return runtime.run(agent, { ...input, input: conversation.message, history: [...conversation.history] }, {
      ...options,
      ...(onModelStreamEvent === undefined ? {} : {
        onModelStreamEvent: async (event, context) => turn.during(pieceOf(event), () => onModelStreamEvent(event, context))
      })
    });
  };
  const view = new Proxy(runtime, {
    get(target, property) {
      if (property === "run") return run;
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    }
  });
  return Object.create(app, { runtime: { value: view, enumerable: true } }) as OmegaApp;
}

/**
 * The tool call a provider stream event carries; synthetic events (a provider without stream()) carry none. Text
 * deltas carry none either: their text is the content lane's, redacted across pieces and off with the lane.
 */
function pieceOf(event: ModelStreamEvent): StudioChatStreamPiece | undefined {
  if (event.metadata?.synthetic === true) return undefined;
  if (event.kind === "model.stream.tool_call" && event.toolCall !== undefined) {
    const { id, name, arguments: args } = event.toolCall;
    return { toolCall: { id, name, arguments: JSON.parse(JSON.stringify(args)) as Record<string, never> } };
  }
  return undefined;
}

/**
 * Pairs each piece with the one `workflow.model.stream` event the runner emits for it: the runner emits that
 * event inside the stream callback the piece came from, so the piece is pending exactly while it does. With the
 * content lane off there is no handler to enrich for, so the events keep only what core keeps (argument keys).
 */
class ChatTurnCapture {
  private pending: StudioChatStreamPiece | undefined;

  constructor(private readonly onEvent: AgentWorkflowStreamEventHandler | undefined) {}

  options<T extends OmegaWorkflowRunOptions>(options: T): T {
    const onEvent = this.onEvent;
    if (onEvent === undefined) return options;
    return { ...options, onEvent: (event: AgentWorkflowStreamEvent) => onEvent(this.enrich(event)) };
  }

  async during(piece: StudioChatStreamPiece | undefined, emit: () => Promise<void> | void): Promise<void> {
    this.pending = piece;
    try { await emit(); } finally { this.pending = undefined; }
  }

  private enrich(event: AgentWorkflowStreamEvent): AgentWorkflowStreamEvent {
    const piece = this.pending;
    if (event.kind !== "workflow.model.stream" || piece === undefined) return event;
    this.pending = undefined;
    return { ...event, metadata: { ...(event.metadata ?? {}), chat: piece } };
  }
}
