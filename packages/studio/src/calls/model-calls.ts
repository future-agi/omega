// Model calls in a run's stream: one concern. The run options Studio adds to each agent step so that every model
// call the step makes becomes one `studio.model.called` event at settlement: the model, the turn, when it
// was sent and how long it took, the tokens the model reported (thinking included, or none), and what it was asked
// and answered.
//
// The prompt of a turn after the first is the transcript the runtime committed before it (`onTurnCommitted`,
// system message included). A step's first call has no committed transcript yet, so its prompt is read as the
// runtime builds it for an agent: the agent's instructions, then the step's input, which for a chat turn is the
// conversation, message by message (`promptSource: "step-input"`; recalled memory or skills the runtime adds are not in it). A streaming model's text also goes out while it streams,
// as `studio.model.delta` events a few tokens at a time (flushed at most every DELTA_FLUSH_MS, and always before
// the call's `studio.model.called`); a draft withdrawn or failed before it was sent is dropped. Content is always
// produced here; the server keeps it only on the local content lane (content-lane/content-lane.ts strips it before
// anything is stored), and manifest env values in streamed text are held back across deltas (stream/modes/lane-redaction.ts).
// Given the entry's providers (`providerOf`), a call whose model runs on this machine and bills no provider (a function
// model, prices/local-model.ts) is marked so, by what its provider says about itself, and the server prices it at $0
// when you set no price for it (prices/priced-event.ts).

import type { ContentPart, Message, ModelUsage, OmegaAppRunOptions, WorkflowAgentRunOptions, WorkflowAgentStepHookContext } from "@omega/core";
import {
  studioChatTurnOf, type StudioAppliedDefaults, type StudioGatewayRequest, type StudioModelCall, type StudioModelDelta, type StudioModelUsage,
  type StudioPromptMessage
} from "@omega/studio-protocol";
import { markedRunsOnThisMachine, runsOnThisMachine, type StudioProviderLookup } from "../prices/local-model.js";
import { markedServedTier } from "../prices/service-tier.js";
import { studioRunNamespace } from "../stream/modes/subgraph-tap.js";
import { readStudioGatewayEvidence } from "./gateway-evidence.js";

/** The longest message (or response) text Studio keeps; longer text is cut and marked. */
export const MAX_CALL_TEXT = 16_000;
/** The most prompt messages one call keeps: the first (the system message) and the latest ones. */
export const MAX_PROMPT_MESSAGES = 60;

/** How often streamed text is sent on, at most. */
export const DELTA_FLUSH_MS = 50;

export interface ModelCallSink {
  readonly called: (call: StudioModelCall) => Promise<void>;
  readonly delta: (delta: StudioModelDelta) => Promise<void>;
  readonly gateway?: (request: StudioGatewayRequest) => Promise<void>;
}

/**
 * The listeners one agent step runs with so its model calls reach `send`, in order. `providerOf` names the entry's
 * provider for a model id (prices/local-model.ts `studioProviderLookup`); without it no call is marked.
 */
export function modelCallRunOptions(
  ctx: WorkflowAgentStepHookContext, send: ModelCallSink, now: () => number, providerOf?: StudioProviderLookup
): Required<Pick<WorkflowAgentRunOptions, "onModelStreamEvent" | "onModelResponse" | "onModelFailure" | "onTurnCommitted">> {
  const runsHere = (model: string): boolean => {
    if (providerOf === undefined) return false;
    try { return runsOnThisMachine(providerOf(model)); } catch { return false; } // A lookup that fails marks nothing.
  };
  // By the runtime's run id: a handoff inside the step runs another agent under its own id and turns.
  const transcripts = new Map<string, readonly Message[]>();
  const sentAt = new Map<string, number>();
  // The reasoning summary text streamed for each runtime turn, until its response is recorded.
  const reasonings = new Map<string, { readonly text: string; readonly part: string }>();
  const answers = new Map<string, number>();
  const responseRefusals = new Set<string>();
  type Context = { readonly runId: string; readonly model: string; readonly turn: number };
  const turnKey = (context: Context) => `${context.runId}:${context.turn}`;
  const callIdOf = (context: Context) => {
    const nth = (answers.get(turnKey(context)) ?? 0) + 1;
    return `model_${context.runId}_${context.turn}${nth > 1 ? `_${nth}` : ""}`;
  };
  // A step inside a nested Studio run names that run's namespace on its own text; a top-level step names none.
  const runNs = (): readonly string[] => studioRunNamespace(ctx.workflowRunId) ?? [];
  const scopeOf = (context: Context) => JSON.stringify([context.runId, context.model, context.turn]);
  // Only normalized rows are persisted. Replay tokens are weak, closure-local references, not transport identities.
  const requests = new Map<string, StudioGatewayRequest>();
  const emissions = new Map<string, Promise<void>>();
  const anonymous = new Map<string, { ordinal: number; tokens: WeakMap<object, string> }>();
  const observe = (subject: unknown, context: Context, callId = callIdOf(context)) => {
    const observation = readStudioGatewayEvidence(subject);
    if (observation.phase === "absent") return undefined;
    const id = observation.evidence.gatewayRequestId;
    let requestKey: string;
    if (id !== null) {
      // The endpoint's durable run is the outer scope. Two different gateway ULIDs always have different keys.
      requestKey = JSON.stringify(["gateway", id]);
    } else {
      const callScope = JSON.stringify([ctx.workflowRunId, ctx.node.id, context.runId, callId]);
      let group = anonymous.get(callScope);
      if (group === undefined) { group = { ordinal: 0, tokens: new WeakMap() }; anonymous.set(callScope, group); }
      const prior = observation.token === undefined ? undefined : group.tokens.get(observation.token);
      requestKey = prior ?? JSON.stringify(["studio", ctx.workflowRunId, ctx.node.id, context.runId, callId, ++group.ordinal]);
      if (observation.token !== undefined) group.tokens.set(observation.token, requestKey);
    }
    let request = requests.get(requestKey);
    let emitted = emissions.get(requestKey) ?? Promise.resolve();
    if (request === undefined) {
      request = Object.freeze({ requestKey, callId, executionId: ctx.workflowRunId, runtimeRunId: context.runId,
        model: context.model, turn: context.turn, phase: "final", evidence: observation.evidence });
      requests.set(requestKey, request); // Claim first final synchronously, before an await or reentrant callback.
      const row = request;
      emitted = emitted.then(() => send.gateway?.(row));
      emissions.set(requestKey, emitted);
    }
    // No value-based deduplication: a new anonymous observation cannot replace an earlier final row.
    return { request, emitted };
  };
  type Pending = { scope: string; delta: StudioModelDelta; timer: ReturnType<typeof setTimeout> };
  const pending = new Map<string, Pending>();
  const flush = (key: string): Promise<void> => {
    const item = pending.get(key);
    if (item === undefined) return Promise.resolve();
    clearTimeout(item.timer); pending.delete(key);
    return send.delta(item.delta);
  };
  const drop = (key: string) => {
    const item = pending.get(key);
    if (item !== undefined) { clearTimeout(item.timer); pending.delete(key); }
  };
  return {
    onModelStreamEvent: async (event, context) => {
      // Includes stream-start evidence and failed-event error/cause carriers; the adapter alone opens them.
      const owner = observe(event, context);
      if (owner !== undefined) await owner.emitted; // Core must await the hook before consuming body bytes.
      const scope = scopeOf(context);
      const bufferKey = owner?.request.requestKey ?? `legacy:${scope}`;
      // Header receipt and transport retries are later notifications of the same call, not a new send (Core r6f):
      // keep the first send time; onModelResponse removes the entry, so the next call in this turn starts afresh.
      if (event.kind === "model.stream.started" && !sentAt.has(turnKey(context))) sentAt.set(turnKey(context), now());
      if (event.kind === "model.stream.retracted" || event.kind === "model.stream.failed") {
        // A terminal notification need not repeat the start snapshot. Drop this context's text, never its evidence.
        for (const [key, item] of pending) if (item.scope === scope) drop(key);
        reasonings.delete(turnKey(context)); // a retried attempt streams its summary again
        const refused = event.kind === "model.stream.failed" ? refusedResponse(event) : undefined;
        if (refused !== undefined) {
          // The response came back and showed a denied tool: the call was made, so it is one of the step's calls.
          const key = turnKey(context), callId = callIdOf(context), begun = sentAt.get(key);
          responseRefusals.add(key);
          answers.set(key, (answers.get(key) ?? 0) + 1);
          sentAt.delete(key);
          const transcript = transcripts.get(context.runId);
          await send.called({ callId, model: context.model, turn: context.turn,
            startedAt: begun === undefined ? null : new Date(begun).toISOString(), durationMs: begun === undefined ? null : Math.max(0, now() - begun),
            usage: null, costUsd: null, toolCalls: [],
            content: { promptSource: transcript === undefined ? "step-input" : "transcript", prompt: promptOf(transcript ?? firstPrompt(context.agent.instructions, ctx)), response: "" },
            ...appliedDefaultsOf(context), refused });
        }
        return;
      }
      // The reasoning summary OpenAI streams apart from the answer (not other providers' raw thinking); the record keeps it on the local lane.
      if (event.kind === "model.stream.reasoning" && event.metadata?.source === "openai.responses.reasoning_summary" && event.metadata?.synthetic !== true && context.provisional !== true) {
        const piece = text(event.content);
        // Each part of the summary is a paragraph, as in the whole text of a finished response.
        const part = JSON.stringify([event.metadata.outputIndex ?? null, event.metadata.summaryIndex ?? null]), before = reasonings.get(turnKey(context));
        if (piece !== "") reasonings.set(turnKey(context), { text: before === undefined ? piece : `${before.text}${before.part === part ? "" : "\n\n"}${piece}`, part });
        return;
      }
      // Synthetic deltas repeat the whole answer at once; the call's own event carries it.
      if (event.kind !== "model.stream.delta" || event.metadata?.synthetic === true || context.provisional === true) return;
      const piece = text(event.content);
      if (piece === "") return;
      if (owner === undefined) for (const key of pending.keys()) if (key.startsWith("legacy:") && key !== bufferKey) await flush(key);
      const before = pending.get(bufferKey);
      if (before !== undefined) {
        pending.set(bufferKey, { ...before, delta: { ...before.delta, text: before.delta.text + piece } });
      } else {
        const timer = setTimeout(() => { void flush(bufferKey).catch(() => undefined); }, DELTA_FLUSH_MS);
        timer.unref?.();
        pending.set(bufferKey, { scope, timer, delta: { model: context.model, turn: context.turn, text: piece,
          ...(owner === undefined ? {} : { callId: owner.request.callId, requestKey: owner.request.requestKey }),
          ...(runNs().length === 0 ? {} : { ns: runNs() }) } });
      }
    },
    onModelFailure: async (failure) => {
      const key = turnKey(failure), scope = scopeOf(failure);
      for (const [bufferKey, item] of pending) if (item.scope === scope) drop(bufferKey);
      sentAt.delete(key);
      reasonings.delete(key);
      // A denial that showed up on a response has its own row, even though Core throws to stop the run.
      if (responseRefusals.delete(key)) return;
      const callId = callIdOf(failure);
      answers.set(key, (answers.get(key) ?? 0) + 1);
      await send.called({ callId, model: failure.model, turn: failure.turn, startedAt: failure.startedAt,
        durationMs: failure.durationMs, status: "failed", usage: null, costUsd: null, toolCalls: [], content: null });
    },
    onModelResponse: async (response, context) => {
      const key = turnKey(context);
      responseRefusals.delete(key);
      const callId = callIdOf(context);
      const owner = observe(response, context, callId);
      // Reserve the legacy completion identity before awaiting a queued emission (concurrent completions stay distinct).
      answers.set(key, (answers.get(key) ?? 0) + 1);
      const begun = sentAt.get(key);
      sentAt.delete(key);
      const streamedReasoning = reasonings.get(key)?.text;
      reasonings.delete(key);
      if (owner !== undefined) await owner.emitted;
      for (const pendingKey of pending.keys()) await flush(pendingKey);
      // r6d supplies no invocation/HTTP identity besides requestId. Do not adopt every row from the same turn:
      // only this response's explicit observation can attach, and never an earlier call's final row.
      const request = owner?.request;
      const owned = request !== undefined && request.callId === callId && request.runtimeRunId === context.runId;
      const transcript = transcripts.get(context.runId);
      const response_ = text(response.content);
      const recorded: StudioModelCall = {
        callId,
        ...(owned ? { gatewayRequests: [request] } : {}),
        model: context.model,
        turn: context.turn,
        startedAt: begun === undefined ? null : new Date(begun).toISOString(),
        durationMs: begun === undefined ? null : Math.max(0, now() - begun),
        usage: usageOf(response.usage),
        costUsd: null,
        toolCalls: (response.toolCalls ?? []).map((call) => ({ id: call.id, name: call.name })),
        content: {
          promptSource: transcript === undefined ? "step-input" : "transcript",
          prompt: promptOf(transcript ?? firstPrompt(context.agent.instructions, ctx)),
          response: cut(response_),
          ...(response_.length > MAX_CALL_TEXT ? { responseTruncated: true } : {}),
          ...reasoningSummaryOf(response, streamedReasoning)
        },
        ...appliedDefaultsOf(context)
      };
      const tiered = markedServedTier(recorded, response);
      return send.called(runsHere(context.model) ? markedRunsOnThisMachine(tiered) : tiered);
    },
    onTurnCommitted: (turn, context) => { transcripts.set(context.runId, turn.messages); }
  };
}

/** Records delegation accounting without retaining the child's private prompt, reply, or tool plans. */
export function agentToolModelCallRunOptions(
  called: ModelCallSink["called"], now: () => number
): Pick<OmegaAppRunOptions, "onModelStreamEvent" | "onModelResponse"> {
  const startedAt = new Map<string, number>();
  const attempts = new Map<string, number>();
  const keyOf = (context: { readonly runId: string; readonly turn: number }) => `${context.runId}_${context.turn}`;
  return {
    onModelStreamEvent: (event, context) => {
      const key = keyOf(context);
      if (event.kind === "model.stream.started" && !startedAt.has(key)) startedAt.set(key, now());
    },
    onModelResponse: (response, context) => {
      const key = keyOf(context);
      const index = (attempts.get(key) ?? 0) + 1;
      attempts.set(key, index);
      const start = startedAt.get(key);
      startedAt.delete(key);
      return called(markedServedTier({
        callId: `model_${key}${index > 1 ? `_${index}` : ""}`, model: context.model, turn: context.turn,
        startedAt: start === undefined ? null : new Date(start).toISOString(), durationMs: start === undefined ? null : Math.max(0, now() - start),
        usage: usageOf(response.usage), costUsd: null, toolCalls: [], content: null
      }, response));
    }
  };
}

/**
 * The reasoning summary text the provider returned (`metadata.reasoningSummary`), else the summary text its stream sent
 * (`model.stream.reasoning`), cut like the answer; nothing when neither is there.
 */
function reasoningSummaryOf(response: object, streamed: string | undefined): { readonly reasoningSummary?: string } {
  const metadata: unknown = Object.hasOwn(response, "metadata") ? (response as { readonly metadata?: unknown }).metadata : undefined;
  const given: unknown = metadata !== null && typeof metadata === "object" && Object.hasOwn(metadata, "reasoningSummary")
    ? (metadata as { readonly reasoningSummary?: unknown }).reasoningSummary : undefined;
  const summary = typeof given === "string" && given !== "" ? given : streamed;
  return summary !== undefined && summary !== "" ? { reasoningSummary: cut(summary) } : {};
}

const strings = (value: unknown): readonly string[] | undefined =>
  Array.isArray(value) && value.every((item) => typeof item === "string") ? [...value as string[]] : undefined;

/** The provider defaults the runtime says the call's request applied (`context.appliedDefaults`), in the record's shape; nothing when absent or malformed. */
function appliedDefaultsOf(context: object): { readonly appliedDefaults?: StudioAppliedDefaults } {
  const given: unknown = Object.hasOwn(context, "appliedDefaults") ? (context as { readonly appliedDefaults?: unknown }).appliedDefaults : undefined;
  if (given === null || typeof given !== "object" || Array.isArray(given)) return {};
  const field = (key: string): unknown => Object.hasOwn(given, key) ? (given as Record<string, unknown>)[key] : undefined;
  const provider = field("provider"), betas = strings(field("betas")), edits = strings(field("contextManagement"));
  const serverTools = strings(field("serverTools")), optedOut = strings(field("optedOut"));
  if (typeof provider !== "string" || betas === undefined || edits === undefined || serverTools === undefined || optedOut === undefined) return {};
  const text = (key: string): Record<string, string> => typeof field(key) === "string" ? { [key]: field(key) as string } : {};
  return { appliedDefaults: { provider, betas, contextManagement: edits, ...text("cacheTtl"), serverTools, ...text("reasoningSummary"), ...text("serviceTier"), ...text("effort"), ...text("effortSource"), ...effortOverridesOf(field("effortOverrides")), optedOut, ...optOutOf(field("optOut")), ...costsOf(field("costs")),
    ...text("serverToolsLeftOut"), ...text("agentOptOutIgnored") } };
}

/** `{ effortOverrides }` when the value is a non-empty list of `{ source, effort }` strings (own entries only), else nothing. */
function effortOverridesOf(value: unknown): { readonly effortOverrides?: readonly { readonly source: string; readonly effort: string }[] } {
  if (!Array.isArray(value)) return {};
  const own = (item: unknown, key: string): unknown => item !== null && typeof item === "object" && Object.hasOwn(item, key) ? (item as Record<string, unknown>)[key] : undefined;
  const list = value.map((item) => ({ source: own(item, "source"), effort: own(item, "effort") }));
  const valid = list.every((item) => typeof item.source === "string" && typeof item.effort === "string");
  return valid && list.length > 0 ? { effortOverrides: list as { source: string; effort: string }[] } : {};
}

/** `{ optOut }` when the value is a map of strings (own entries only), else nothing. */
function optOutOf(value: unknown): { readonly optOut?: Readonly<Record<string, string>> } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
  const entries = Object.keys(value).map((key) => [key, Object.getOwnPropertyDescriptor(value, key)?.value] as const);
  return entries.every(([, entry]) => typeof entry === "string") ? { optOut: Object.fromEntries(entries) as Record<string, string> } : {};
}

/** The recorded cost of each billed default, kept only when every value is a string. */
function costsOf(value: unknown): { readonly costs?: Readonly<Record<string, string>> } {
  const { optOut } = optOutOf(value);
  return optOut !== undefined && Object.keys(optOut).length > 0 ? { costs: optOut } : {};
}

/** Core's DeniedToolUnavailableError message for a response that showed a denied tool (reason `provider_override_prevented`). */
const DENIED_ON_RESPONSE = /^Agent \S+ denies [a-z][a-z0-9_]*, but provider \S+ [^.]* anyway \(its response shows [^)]*\)\. The run stops\.$/;

/**
 * The refusal a failed model stream carries when the runtime stopped the run on the response because it shows a tool the
 * agent denies (Core's DeniedToolUnavailableError with reason `provider_override_prevented`): the call was made. Undefined
 * for any other failure, and for a refusal made before the call (the model searches on every request).
 */
function refusedResponse(event: object): string | undefined {
  const own = (value: unknown, key: string): unknown =>
    value !== null && typeof value === "object" && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
  const error = own(event, "error");
  // The streamed failure carries the error's message: Core words only that refusal "…, but provider … anyway (its response shows …)".
  if (typeof error === "string") return DENIED_ON_RESPONSE.test(error) ? cut(error) : undefined;
  const thrown = own(error, "code") === undefined ? own(error, "cause") : error;
  if (own(thrown, "code") !== "OMEGA_DENIED_TOOL_UNAVAILABLE" || own(thrown, "reason") !== "provider_override_prevented") return undefined;
  const message = own(thrown, "message");
  return typeof message === "string" && message !== "" ? cut(message) : undefined;
}

/** What an agent's first model call is sent, for an agent without recalled memory or skills. */
function firstPrompt(instructions: string, ctx: WorkflowAgentStepHookContext): Message[] {
  // A chat turn's run starts from the conversation (chat/chat-app.ts), never from the turn's own record.
  const turn = studioChatTurnOf(ctx.input?.input);
  return [
    ...(instructions === "" ? [] : [{ role: "system" as const, content: instructions }]),
    ...(turn === undefined
      ? [{ role: "user" as const, content: ctx.runInput.input }]
      : [...turn.history.map(({ role, content }) => ({ role, content })), { role: "user" as const, content: turn.message }])
  ];
}

function promptOf(messages: readonly Message[]): StudioPromptMessage[] {
  const kept = messages.length <= MAX_PROMPT_MESSAGES
    ? messages
    : [messages[0]!, ...messages.slice(messages.length - (MAX_PROMPT_MESSAGES - 1))];
  const shown = kept.map(promptMessage);
  if (kept.length === messages.length) return shown;
  const dropped = messages.length - kept.length;
  return [shown[0]!, { role: "note", content: `${dropped} earlier ${dropped === 1 ? "message is" : "messages are"} not kept.` }, ...shown.slice(1)];
}

function promptMessage(message: Message): StudioPromptMessage {
  const body = text(message.content);
  return {
    role: message.role,
    content: cut(body),
    ...(message.toolCallId === undefined ? {} : { toolCallId: message.toolCallId }),
    ...(message.toolCalls === undefined || message.toolCalls.length === 0 ? {} : {
      toolCalls: message.toolCalls.map((call) => ({ id: call.id, name: call.name }))
    }),
    ...(body.length > MAX_CALL_TEXT ? { truncated: true } : {})
  };
}

/** Text parts as they are; any other part as `[image]`, `[file]`, ... */
export function text(content: string | readonly ContentPart[] | undefined): string {
  if (content === undefined) return "";
  if (typeof content === "string") return content;
  return content.map((part) => (part.type === "text" && "text" in part ? String(part.text) : `[${part.type}]`)).join("");
}

function cut(value: string): string {
  return value.length > MAX_CALL_TEXT ? textStart(value, MAX_CALL_TEXT) : value;
}

/**
 * The counts a model reported, thinking included: a thinking model's reasoning tokens are generated and billed at the
 * output rate but are not in its output count, so dropping them would leave a total (and a cost) its parts cannot
 * explain. They are carried only when reported (absent otherwise, never 0 or null).
 */
export function usageOf(usage: ModelUsage | undefined): StudioModelUsage | null {
  if (usage === undefined) return null;
  const counts = { inputTokens: count(usage.inputTokens), outputTokens: count(usage.outputTokens), totalTokens: count(usage.totalTokens) };
  const reasoning = count(usage.reasoningTokens);
  if (counts.inputTokens === null && counts.outputTokens === null && counts.totalTokens === null && reasoning === null) return null;
  return {
    inputTokens: counts.inputTokens,
    outputTokens: counts.outputTokens,
    ...(reasoning === null ? {} : { reasoningTokens: reasoning }),
    totalTokens: counts.totalTokens ?? (counts.inputTokens !== null && counts.outputTokens !== null
      ? counts.inputTokens + counts.outputTokens + (reasoning ?? 0) : null)
  };
}

function count(value: number | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}
import { textStart } from "../whole-text.js";
