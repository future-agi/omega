// Where a chat reply's asks stand (ask_agent, ask_agent_result): one concern, pure. While the reply runs, the run
// stream the chat follows gives each call's `studio.tool.started` (with its wait, `askWait`) and `studio.tool.finished`
// (with how its ask went, `ask`); the chat's own tool calls give the calls the model asked for before they start, and,
// once the run ends, each call's final outcome. A row per ask: being sent, waiting, else its outcome in the protocol's
// words (askOutcomeWords: answered, timed out, refused, not sent, ...). The turn line says who is asked and how many
// asks were sent (askProgressWords), as the graph's steps line does. An ask_agent_result call's finish names the open
// ask it collected (`collects`); that ask reads collected (`ask.collectedBy`), applied when the rows are read, so the
// order the two calls' events came in does not matter. A status poll of that ask (an ask_agent_result call that came
// back with it open, its `askId` argument the ask's own) reads collected by the same call. The reply's tool rows
// (shown with "Show tool calls") take the same outcomes, results and collects (withStreamTools). The chat words some
// outcomes in full (chatAskLook: a policy refusal's own summary, a timeout with an answer the caller can collect later), names
// each row by its call id and an answered call by its question (askQuestion); the graph and trace keep the protocol's words.

import {
  collectedAsk, collectedResult, type StudioAskCollectedBy, type StudioAskOutcome, type StudioAskWait, type StudioChatToolCall, type StudioNodeToolCall,
  type StudioToolCall
} from "@omega/studio-protocol/client";
import type { NamedAskedRun } from "../calls/AskedRunLink.js";
import { ASK_TOOLS, askCallTimeoutMs, askIdOf, askOutcomeLook, limitWords, askProgressWords, askedAgent, ownText } from "../calls/ask-words.js";
import type { StatusLook } from "../run/status.js";
import { seconds } from "../story/run-line.js";
import { askAnswerPreview } from "./tool-answer.js";

/** An ask call's state: being sent, waiting for its answer, an ask outcome's status, or a call that ended with none. */
export type ChatAskState = "sending" | "waiting" | StudioAskOutcome["status"] | "no_result";

/**
 * A tool call as the run stream told of it. An ask_agent_result call whose finish collected an earlier call's open ask
 * keeps which call that was (`collects`), for withAskCollections to mark the matching ask collected.
 */
export type ChatStreamToolCall = StudioNodeToolCall & {
  readonly collects?: StudioAskCollectedBy;
  readonly askId?: string;
  readonly nodeId?: string;
};

export interface ChatAskRow {
  readonly id: string;
  readonly state: ChatAskState;
  readonly look: StatusLook;
  /** The question the ask sent or held back by the ask limit (askQuestion). */
  readonly question?: AskQuestion;
  readonly answer?: NonNullable<ReturnType<typeof askAnswerPreview>>;
  readonly askedRun?: NamedAskedRun;
}

/** An ask's display question (`text`) and the original recorded question (`full`). */
export interface AskQuestion {
  readonly text: string;
  readonly full: string;
}

/** One `studio.tool.*` event of the run stream applied to the calls it told of before (in the order they began). */
export function applyToolEvent(tools: readonly ChatStreamToolCall[], data: Record<string, unknown>, unsequenced: boolean): readonly ChatStreamToolCall[] {
  const kind = data.kind;
  if (kind !== "studio.tool.started" && kind !== "studio.tool.finished") return tools;
  const metadata = data.metadata as { toolCall?: StudioToolCall } | null | undefined;
  const call = typeof metadata === "object" && metadata !== null ? metadata.toolCall : undefined;
  if (typeof call !== "object" || call === null || typeof call.callId !== "string" || typeof call.toolName !== "string") return tools;
  const at = typeof data.timestamp === "string" ? data.timestamp : null;
  const nodeId = typeof data.nodeId === "string" ? data.nodeId : undefined;
  const row = { ...started(call, at), ...(nodeId === undefined ? {} : { nodeId }) };
  const sameTool = (item: ChatStreamToolCall) => item.callId === call.callId && item.toolName === call.toolName && item.nodeId === nodeId;
  if (kind === "studio.tool.started") {
    // Without a stream sequence, an identical dated start can be a replay of the recorded occurrence.
    if (unsequenced && at !== null && tools.some((item) => sameTool(item) && item.startedAt === at &&
        JSON.stringify(item.arguments) === JSON.stringify(row.arguments))) return tools;
    return [...tools, row];
  }
  const known = tools.findIndex((item) => sameTool(item) && item.status === "running");
  const next = finished(known >= 0 ? tools[known]! : row, call);
  return known >= 0 ? tools.map((item, index) => (index === known ? next : item)) : [...tools, next];
}

export const chatToolKey = (id: string, name: string) => JSON.stringify([id, name]);
const chatKey = (call: StudioChatToolCall) => chatToolKey(call.id, call.name);
const streamKey = (call: StudioNodeToolCall) => chatToolKey(call.callId, call.toolName);

/** The nth occurrence of a tool/id pair in each snapshot describes the same call. */
export function alignToolCalls<T, U>(left: readonly T[], right: readonly U[], leftKey: (call: T) => string, rightKey: (call: U) => string): {
  matches: readonly (U | undefined)[]; extra: readonly U[];
} {
  const byKey = new Map<string, { indexes: number[]; next: number }>();
  for (const [index, call] of right.entries()) {
    const key = rightKey(call);
    const found = byKey.get(key);
    if (found === undefined) byKey.set(key, { indexes: [index], next: 0 }); else found.indexes.push(index);
  }
  const used = new Set<number>();
  const matches = left.map((call) => {
    const found = byKey.get(leftKey(call));
    const index = found?.indexes[found.next++];
    if (index === undefined) return undefined;
    used.add(index);
    return right[index];
  });
  return { matches, extra: right.filter((_, index) => !used.has(index)) };
}

function started(call: StudioToolCall, at: string | null): StudioNodeToolCall {
  return {
    callId: call.callId, toolName: call.toolName, source: call.source, tag: call.tag ?? null, status: "running", startedAt: at, durationMs: null,
    progress: [], error: null, arguments: call.arguments ?? null, ...(call.askWait === undefined ? {} : { askWait: call.askWait })
  };
}

/** A call as its `studio.tool.finished` ends it: how it went, its result when the lane kept one, its ask's outcome and the ask it collected. */
function finished(row: ChatStreamToolCall, call: StudioToolCall): ChatStreamToolCall {
  return {
    ...row, status: call.ran === false ? "not-run" : call.ok === true ? "succeeded" : "failed", durationMs: call.durationMs ?? null, error: call.error ?? null,
    ...(call.result === undefined ? {} : { result: call.result as Exclude<StudioNodeToolCall["result"], undefined> }),
    ...(call.ask === undefined ? {} : { ask: call.ask }),
    ...(typeof call.askId === "string" ? { askId: call.askId } : {}),
    ...(call.collects === undefined ? {} : { collects: call.collects })
  };
}

/** Open and settled ask rows, using the same occurrence order as the reply's tool rows. */
export function chatAskCalls(toolCalls: readonly StudioChatToolCall[], tools: readonly ChatStreamToolCall[] = []): readonly ChatStreamToolCall[] {
  const asks = toolCalls.filter((call) => ASK_TOOLS.has(call.name));
  const { matches, extra } = alignToolCalls(asks, tools.filter((call) => ASK_TOOLS.has(call.toolName)), chatKey, streamKey);
  const fromChat = asks.map((call, index): ChatStreamToolCall => {
    const live = matches[index];
    if (live !== undefined) return withChatView(live, call);
    return {
      callId: call.id, toolName: call.name, source: "model", tag: null, status: call.ok === null ? "waiting" : call.ok ? "succeeded" : "failed",
      startedAt: null, durationMs: null, progress: [], error: call.error, arguments: call.arguments, ...(call.result === null ? {} : { result: call.result }),
      ...askFields(call.ask, call.askWait, askIdOf(call))
    };
  });
  return [...fromChat, ...extra];
}

/** What collection matching, askQuestion and chatAskLook read of a call, from a stream row or the chat view's call. */
export interface AskFacts {
  readonly id: string;
  readonly toolName: string;
  readonly arguments: unknown;
  readonly result: unknown;
  readonly ask: StudioAskOutcome | undefined;
  /** The configured wait on the sending call, rather than its wall-clock duration. */
  readonly askWait: StudioAskWait | undefined;
}

export function streamFacts(call: StudioNodeToolCall): AskFacts {
  return { id: call.callId, toolName: call.toolName, arguments: call.arguments, result: call.result, ask: call.ask, askWait: call.askWait };
}

export function chatFacts(call: StudioChatToolCall): AskFacts {
  return { id: call.id, toolName: call.name, arguments: call.arguments, result: call.result, ask: call.ask, askWait: call.askWait };
}

const QUESTION_CHARS = 56;

/**
 * An open, answered, or successfully collected ask_agent call shows its own `request` argument. An answered
 * ask_agent_result shows the question of the sending call with the same handle, or the unique sender marked collected
 * by it when the handles do not conflict. Whitespace is condensed and questions are cut at 56 characters with "…".
 * An ask held back by the request limit shows its full question if recorded.
 */
export function askQuestion(call: AskFacts, calls: readonly AskFacts[]): AskQuestion | undefined {
  const { ask } = call;
  const unsent = call.toolName === "ask_agent" && isAskRunLimit(ask);
  const openOrCollected = call.toolName === "ask_agent" && ask?.status === "timed_out" &&
    (ask.open || (ask.collectedBy !== undefined && collectorStatus(ask.collectedBy, call, calls) === "done"));
  if (!unsent && !openOrCollected && ask?.status !== "done") return undefined;
  let origin: AskFacts | undefined = call.toolName === "ask_agent" ? call : undefined;
  if (call.toolName === "ask_agent_result") {
    const handle = callHandle(call);
    if (handle === null) return undefined;
    const asks = calls.filter((item) => item.toolName === "ask_agent");
    const byHandle = handle === undefined ? [] : asks.filter((item) => askIdOf(item.result) === handle);
    const byCollect = asks.filter((item) => item.ask?.collectedBy?.callId === call.id);
    const theirs = byCollect.length === 1 ? askIdOf(byCollect[0]!.result) : undefined;
    const uniqueCollector = calls.filter((item) => item.toolName === "ask_agent_result" && item.id === call.id).length <= 1;
    origin = byHandle.length === 1 ? byHandle[0] : byHandle.length === 0 && byCollect.length === 1 && uniqueCollector &&
      (handle === undefined || theirs === undefined) ? byCollect[0] : undefined;
  }
  const full = ownText(origin?.arguments, "request");
  if (full === undefined) return undefined;
  const line = full.replace(/\s+/g, " ").trim();
  return { text: unsent || line.length <= QUESTION_CHARS ? line : `${line.slice(0, QUESTION_CHARS - 1).trimEnd()}…`, full };
}

function terminalCollectStatus(ask: StudioAskOutcome | undefined): StudioAskCollectedBy["status"] {
  if (ask === undefined || ask.open) return undefined;
  const status = ask.status;
  return status === "done" || status === "failed" || status === "timed_out" ? status : undefined;
}

/** Provider call IDs can recur. A collector must match the handle as well as the recorded call ID. */
function collectorOf(by: StudioAskCollectedBy, call: AskFacts, calls: readonly AskFacts[]): AskFacts | undefined {
  const handle = askIdOf(call.result);
  if (handle === undefined) return undefined;
  const matches = calls.filter((row) => row.id === by.callId && row.toolName === "ask_agent_result" && callHandle(row) === handle);
  return matches.length === 1 ? matches[0] : undefined;
}

/** A legacy link without a status needs the unique collector's outcome. */
function collectorStatus(by: StudioAskCollectedBy, call: AskFacts, calls: readonly AskFacts[]): StudioAskCollectedBy["status"] {
  return by.status ?? terminalCollectStatus(collectorOf(by, call, calls)?.ask);
}

/** The matching collector of a sending call, if it returned an answer. */
function answeredCollector(call: AskFacts, calls: readonly AskFacts[]): AskFacts | undefined {
  const ask = call.ask;
  if (call.toolName !== "ask_agent" || ask === undefined || ask.open || ask.collectedBy === undefined) return undefined;
  const by = ask.collectedBy;
  const collector = collectorOf(by, call, calls);
  if (collector === undefined) return undefined;
  const status = terminalCollectStatus(collector.ask);
  return (by.status ?? status) === "done" && (collector.ask === undefined || status === "done") ? collector : undefined;
}

/** A direct answer, or the answer from the matching collector on the original sending row. */
export function chatAskAnswer(call: AskFacts, calls: readonly AskFacts[]): ReturnType<typeof askAnswerPreview> {
  const ask = call.ask;
  if (ask?.status === "done") return askAnswerPreview(call.result, ask);
  const collector = ask?.status === "timed_out" ? answeredCollector(call, calls) : undefined;
  return collector === undefined ? undefined : askAnswerPreview(collector.result, collector.ask);
}

/** The asked run, using the matching successful collection if the sender did not record a run ID. */
export function chatAskedRun(call: AskFacts, calls: readonly AskFacts[]): NamedAskedRun | undefined {
  const { ask, toolName } = call;
  if (ask === undefined) return undefined;
  if (ask.status === "done") return ask;
  if (toolName !== "ask_agent" || !(ask.open ? ask.status === "timed_out" : ask.collectedBy !== undefined)) return undefined;
  if (ask.runId !== null && ask.runId !== "") return ask;
  const collected = answeredCollector(call, calls)?.ask;
  if (collected === undefined || (ask.agentId !== null && ask.agentId !== collected.agentId)) return undefined;
  return { agentId: collected.agentId, runId: collected.runId, agentName: ask.agentName ?? collected.agentName };
}

/**
 * An ask call's outcome as the chat words it (askOutcomeLook otherwise): a refusal by the asked agent's settings reads
 * as "Refused by policy" followed by the result's explanation and contact, if present. A collected answer leads
 * with the outcome and includes the configured wait if recorded. `calls` is the reply's list, used to check collector status on legacy records.
 */
export function chatAskLook(call: AskFacts, caller: string | undefined, calls: readonly AskFacts[]): StatusLook | undefined {
  const ask = call.ask;
  if (ask === undefined) return undefined;
  const look = askOutcomeLook(ask, null, call.toolName);
  const summary = ask.status === "refused" && ask.code === "ask_refused_by_target" ? ownText(call.result, "refusalSummary") : undefined;
  if (summary !== undefined) return { ...look, word: `Refused by policy · ${summary.replace(/^Not sent · /, "")}` };
  if (call.toolName !== "ask_agent" || ask.status !== "timed_out") return look;
  const by = ask.collectedBy;
  if (by !== undefined) {
    const status = collectorStatus(by, call, calls);
    if (status !== "done") {
      return status === undefined || status === by.status ? look : askOutcomeLook({ ...ask, collectedBy: { ...by, status } }, null, call.toolName);
    }
    const waitMs = askCallTimeoutMs(call);
    const stopped = caller === undefined || waitMs === null ? "" : ` · ${caller} stopped waiting at ${seconds(waitMs)}`;
    return { ...look, word: `Answer collected ${seconds(by.afterMs)} after the ask (${by.callId})${stopped}` };
  }
  return look;
}

/** The recorded handle, if the available fields agree; null for conflicting fields. */
function callHandle(call: AskFacts, eventHandle?: string): string | null | undefined {
  const result = askIdOf(call.result);
  const arg = call.toolName === "ask_agent_result" ? askIdOf(call.arguments) : undefined;
  const handle = eventHandle ?? result ?? arg;
  return (result === undefined || result === handle) && (arg === undefined || arg === handle) ? handle : null;
}

/** Attach live collections to the original sending occurrence and its polls across the whole transcript. */
export function withAskCollections(
  groups: readonly (readonly StudioChatToolCall[])[], active: number, tools: readonly ChatStreamToolCall[]
): readonly (readonly StudioChatToolCall[])[] {
  const collects = tools.filter((row) => row.toolName === "ask_agent_result" && row.collects !== undefined);
  if (collects.length === 0) return groups;
  const facts = groups.map((calls, index) => {
    const { matches } = alignToolCalls(calls, index === active ? tools : [], chatKey, streamKey);
    return calls.map((call, at) => {
      // The call's persisted `askId` (or its live row's) is the handle even when the result body was omitted.
      const own = ownHandle(call, matches[at]);
      return { call, handle: own === null ? null : callHandle(chatFacts(call), own), by: call.ask?.collectedBy };
    });
  });
  const senders = facts.flat().filter(({ call }) => call.name === "ask_agent");
  for (const collect of collects) {
    const link = collect.collects!;
    const status = link.status ?? terminalCollectStatus(collect.ask);
    const handle = callHandle(streamFacts(collect), collect.askId);
    if (handle === null) continue;
    const exact = handle === undefined ? [] : senders.filter((row) => row.handle === handle);
    const byId = senders.filter(({ call }) => call.id === link.callId);
    // A legacy link alone is safe only when the sender is unambiguous across turns and its handle does not conflict.
    const [legacy] = byId;
    const target = exact.length === 1 ? exact[0] : exact.length === 0 && byId.length === 1 && legacy?.handle !== null &&
      (handle === undefined || legacy?.handle === undefined) ? legacy : undefined;
    if (target?.call.ask?.open && target.by === undefined) {
      target.by = { callId: collect.callId, afterMs: link.afterMs, ...(status === undefined ? {} : { status }) };
    }
  }
  const byHandle = new Map<string, StudioAskCollectedBy>();
  for (const { handle, by } of senders) if (typeof handle === "string" && by !== undefined) byHandle.set(handle, by);
  return facts.map((rows) => rows.map(({ call, handle, by }) => {
    const marker = by ?? (call.name === "ask_agent_result" && typeof handle === "string" ? byHandle.get(handle) : undefined);
    const ask = (marker === undefined ? undefined : collectedAsk(call.ask, marker)) ?? call.ask;
    if (ask?.collectedBy === undefined) return call;
    const result = collectedResult(call.result, ask.collectedBy);
    return ask === call.ask && result === call.result ? call : { ...call, ask, result };
  }));
}

/** Chat success accounts for the ask outcome as well as tool execution, as the server does. */
function okOf(status: StudioNodeToolCall["status"], name: string, result: StudioChatToolCall["result"], ask: StudioAskOutcome | undefined): boolean | null {
  if (status !== "succeeded") return status === "failed" || status === "not-run" ? false : null;
  if (!ASK_TOOLS.has(name)) return true;
  const raw = ownText(result, "status");
  const outcome = raw === "done" || raw === "running" || raw === "timed_out" || raw === "refused" || raw === "not_sent" || raw === "failed" ? raw : ask?.status;
  return outcome !== "refused" && outcome !== "not_sent" && outcome !== "failed";
}

/** The chat row's outcome when the stream gave none or the row's is a collected one the stream lacks; else the stream's. */
function preferCall(own: StudioAskOutcome | undefined, live: StudioAskOutcome | undefined): StudioAskOutcome | undefined {
  return own !== undefined && (live === undefined || (own.collectedBy !== undefined && live.collectedBy === undefined)) ? own : live;
}

/** The ask fields a row carries, each only when set. */
function askFields(ask: StudioAskOutcome | undefined, askWait: StudioAskWait | undefined, askId: string | undefined) {
  return { ...(ask === undefined ? {} : { ask }), ...(askWait === undefined ? {} : { askWait }), ...(askId === undefined ? {} : { askId }) };
}

/** Merge the run's event rows into the reply, including non-streaming calls with no model plan. */
export function withStreamTools(toolCalls: readonly StudioChatToolCall[], tools: readonly ChatStreamToolCall[]): readonly StudioChatToolCall[] {
  if (tools.length === 0) return toolCalls;
  const { matches, extra } = alignToolCalls(toolCalls, tools, chatKey, streamKey);
  const folded = toolCalls.map((call, index): StudioChatToolCall => {
    const live = matches[index];
    if (live === undefined) return call;
    const ask = preferCall(call.ask, live.ask);
    const result = collectedResult(live.result ?? call.result, ask?.collectedBy);
    const ok = okOf(live.status, call.name, result, ask) ?? call.ok;
    const error = live.error ?? call.error;
    const args = call.arguments ?? live.arguments;
    const askWait = call.askWait ?? live.askWait;
    // The handle the stream stamped on the call, so a row whose result carries none can still name its ask (collectableAsk).
    const askId = call.askId ?? askIdOf(live);
    if (ok === call.ok && ask === call.ask && result === call.result && error === call.error && args === call.arguments && askWait === call.askWait &&
      askId === call.askId) return call;
    return { ...call, arguments: args, ok, result, error, ...askFields(ask, askWait, askId) };
  });
  for (const call of extra) {
    const result = Object.hasOwn(call, "result") ? call.result ?? null : null;
    const ask = Object.hasOwn(call, "ask") ? call.ask : undefined;
    const askId = askIdOf(call);
    folded.push({ id: call.callId, name: call.toolName, arguments: call.arguments, ok: okOf(call.status, call.toolName, result, ask), result, error: call.error,
      ...askFields(ask, call.askWait, askId) });
  }
  return folded;
}

/** A stream row with what the chat view adds: its outcome when the stream gave none or a collected one, its result when the stream gave none. */
function withChatView(live: ChatStreamToolCall, call: StudioChatToolCall): ChatStreamToolCall {
  const ask = preferCall(call.ask, live.ask);
  const result = live.result === undefined && call.result !== null ? call.result : live.result;
  const args = live.arguments ?? call.arguments;
  const askWait = call.askWait ?? live.askWait;
  const askId = live.askId ?? askIdOf(call);
  if (ask === live.ask && result === live.result && args === live.arguments && askWait === live.askWait && askId === live.askId) return live;
  return { ...live, arguments: args, ...(result === undefined ? {} : { result }), ...askFields(ask, askWait, askId) };
}

/** Agent names as the asks' outcomes give them, else as `known` (the project's agents) does, by id. */
function namesOf(calls: readonly StudioNodeToolCall[], known: ReadonlyMap<string, string>): (agentId: string) => string | undefined {
  const names = new Map<string, string>(known);
  for (const call of calls) if (call.ask?.agentId != null && call.ask.agentName != null) names.set(call.ask.agentId, call.ask.agentName);
  return (id) => names.get(id);
}

/** The handle a chat call and its live stream row stamp on the call itself: undefined for none, null when the two disagree. */
function ownHandle(call: StudioChatToolCall, live: ChatStreamToolCall | undefined): string | null | undefined {
  const own = askIdOf(call);
  const streamed = live === undefined ? undefined : askIdOf(live);
  return own !== undefined && streamed !== undefined && own !== streamed ? null : own ?? streamed;
}

/** A stopped ask a person can collect from its row: its exact handle and who was asked (collectableAsk). */
export interface CollectableAsk {
  /** The ask's own `askId`: the handle ask_agent_result takes, not the tool call's id. */
  readonly askId: string;
  /** The asked agent's name, else the project's label for it, else its id. */
  readonly agentName: string;
}

/**
 * The ask an ask_agent row can offer to collect: one that stopped waiting with its answer still to collect (`ask.open`
 * true, status `timed_out` or `open`, no `collectedBy`) and an exact handle, from the result's `askId` or the call's own
 * `askId` (`askId`, from the run stream); undefined otherwise, or when the two disagree. The tool call's id is not a handle.
 */
export function collectableAsk(call: AskFacts, askId: string | undefined, names: ReadonlyMap<string, string> = new Map()): CollectableAsk | undefined {
  const { ask } = call;
  if (call.toolName !== "ask_agent" || ask === undefined || !ask.open || ask.collectedBy !== undefined) return undefined;
  if (ask.status !== "timed_out" && ask.status !== "open") return undefined;
  const fromResult = askIdOf(call.result);
  const own = askId !== undefined && askId.trim() !== "" ? askId : undefined;
  if (fromResult !== undefined && own !== undefined && fromResult !== own) return undefined;
  const handle = fromResult ?? own;
  if (handle === undefined) return undefined;
  const id = ask.agentId ?? ownText(call.arguments, "agent");
  const agentName = ask.agentName ?? (id === undefined ? undefined : names.get(id)) ?? id ?? "the asked agent";
  return { askId: handle, agentName };
}

/**
 * The message Chat sends in the same thread to collect a stopped ask (the row's Collect): it names the exact askId so
 * the agent calls ask_agent_result with it. `Collect the answer of ask ask_1 from Travel Desk (ask_agent_result with askId "ask_1").`
 */
export function collectMessageText(askId: string, agentName: string): string {
  return `Collect the answer of ask ${askId} from ${agentName} (ask_agent_result with askId "${askId}").`;
}

/** The next step when this request has used its ask allowance. */
export function askLimitNext(ask: StudioAskOutcome | undefined): string | undefined {
  if (!isAskRunLimit(ask)) return undefined;
  const limit = Object.hasOwn(ask, "limit") ? ask.limit : undefined;
  const action = "To try again, send the unsent question as a new message after this turn finishes.";
  return typeof limit !== "number" ? action : `${action} A new request starts with ${limit} ${limit === 1 ? "ask" : "asks"}.`;
}

function isAskRunLimit(ask: StudioAskOutcome | undefined): ask is StudioAskOutcome & { status: "not_sent"; code: "ask_run_limit" } {
  return ask?.status === "not_sent" && ask.code === "ask_run_limit";
}

/**
 * A row per ask: "Asking Travel Desk · sending", "Asked Travel Desk · waiting (3.0 s limit)", "Collecting an ask ·
 * waiting", then its outcome's words ("Answered by Travel Desk", "Stopped waiting · answer can be collected later",
 * "Refused by policy · Payroll did not receive the question", "Not sent · ask limit 4 of 4") as chatAskLook words them.
 * An answered or ask-limited call has its question (askQuestion). A call the run ended without an outcome for: "Asked Travel Desk · no result".
 */
export function chatAskRows(calls: readonly StudioNodeToolCall[], running: boolean, known: ReadonlyMap<string, string> = new Map(), caller?: string): readonly ChatAskRow[] {
  const nameOf = namesOf(calls, known);
  const facts = calls.map(streamFacts);
  return calls.map((call, index): ChatAskRow => {
    const fact = facts[index]!;
    const look = chatAskLook(fact, caller, facts);
    if (call.ask !== undefined && look !== undefined) {
      const question = askQuestion(fact, facts);
      const answer = call.status === "succeeded" ? chatAskAnswer(fact, facts) : undefined;
      const askedRun = chatAskedRun(fact, facts);
      return { id: call.callId, state: call.ask.status, look, ...(question === undefined ? {} : { question }),
        ...(answer === undefined ? {} : { answer }), ...(askedRun === undefined ? {} : { askedRun }) };
    }
    const collect = call.toolName === "ask_agent_result";
    const who = askedAgent(call, nameOf);
    if (running && call.status === "waiting") {
      return { id: call.callId, state: "sending", look: { word: collect ? "Collecting an ask · sending" : `Asking ${who} · sending`, icon: "dot", tone: "info" } };
    }
    if (running && call.status === "running") {
      return { id: call.callId, state: "waiting", look: { word: collect ? "Collecting an ask · waiting" : `Asked ${who} · waiting${limitWords(call.askWait?.timeoutMs)}`, icon: "wait", tone: "info" } };
    }
    const words = call.status === "failed" ? (collect ? "Collecting an ask · failed" : `No answer from ${who}`)
      : collect ? "Collecting an ask · no result" : `Asked ${who} · no result`;
    return { id: call.callId, state: "no_result", look: { word: words, icon: call.status === "failed" ? "cross" : "none", tone: call.status === "failed" ? "error" : "muted" } };
  });
}

/** The running turn's line, naming the ask it describes: "Trip Planner is working on it · asked Travel Desk (ask-1): waiting (3.0 s limit) · 1 of 4 asks sent". */
export function chatAskLine(agent: string, calls: readonly StudioNodeToolCall[], known: ReadonlyMap<string, string> = new Map()): string | undefined {
  const words = askProgressWords(calls, namesOf(calls, known), true);
  return words === undefined || words === "" ? undefined : `${agent} is working on it · ${words}`;
}
