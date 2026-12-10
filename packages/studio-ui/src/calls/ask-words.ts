// An ask_agent or ask_agent_result call in words: how the ask itself went, from the outcome the server stamped on the
// call (`ask`, protocol calls.ts), read from the result's structured fields and not from its message text. The tool
// call's own status says nothing of the ask (a refused, not-sent or timed-out ask returns a result, it does not throw),
// so where a call carries an outcome these words take the place of "Done". Only an answer has the success tone.

import type { StudioAskOutcome, StudioNodeToolCall } from "@omega/studio-protocol/client";
import type { StatusLook } from "../run/status.js";
import { seconds } from "../story/run-line.js";

/** The tools that ask another agent or collect its answer. */
export const ASK_TOOLS: ReadonlySet<string> = new Set(["ask_agent", "ask_agent_result"]);

/** A wait in milliseconds a person can read: a finite number, not below 0. */
const validMs = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

/** A value's own `key` text, if it has more than spaces. */
export function ownText(value: unknown, key: string): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value) || !Object.hasOwn(value, key)) return undefined;
  const text = (value as Record<string, unknown>)[key];
  return typeof text === "string" && text.trim() !== "" ? text : undefined;
}

/** Who was asked: the agent's name, else its id, else "the asked agent". */
function asked(outcome: StudioAskOutcome): string {
  return outcome.agentName ?? outcome.agentId ?? "the asked agent";
}

/** Why an ask was not sent, by its code. */
function notSentWhy(outcome: StudioAskOutcome): string | undefined {
  switch (outcome.code) {
    case "ask_run_limit":
      return outcome.sent !== null && outcome.limit !== null ? `ask limit ${outcome.sent} of ${outcome.limit}` : "ask limit";
    case "ask_depth_limit": return "ask depth limit";
    case "ask_concurrency_limit": return "too many asks at once";
    default: return outcome.code ?? undefined;
  }
}

/** Whether an ask still has an answer to collect; `collectedBy` records a collection that settled it. */
function isAskOpen(outcome: StudioAskOutcome): boolean {
  return outcome.open && outcome.collectedBy === undefined;
}

/** "collected by call-4, 5.6 s after the ask": the call that collected an open ask, and the time from the ask's start. */
function collectedWords(by: NonNullable<StudioAskOutcome["collectedBy"]>): string {
  return `collected by ${by.callId}, ${seconds(by.afterMs)} after the ask`;
}

const STOPPED = "stopped · resend the question";

/** The agent id core's ask_agent_result reports for an askId it does not know (no asked agent to name). */
const UNKNOWN_HANDLE_AGENT = "unknown";

/** Whether a collection's refusal names no single asked agent (core's `unknown` marker, or no agent at all). */
function namesNoPeer(outcome: StudioAskOutcome): boolean {
  return outcome.agentId === UNKNOWN_HANDLE_AGENT || (outcome.agentId === null && outcome.agentName === null);
}

/**
 * A refused ask or collection in words. A collection (ask_agent_result) with nothing to collect names the asked agent
 * ("Nothing to collect · no open ask to Travel Desk in this thread") or, for an askId the thread does not know, the
 * askId ("Nothing to collect · no open ask with that askId in this thread"); one that matched several open asks says to
 * pick one ("Not collected · several asks to Travel Desk are open; pick one by askId"), or, when those asks went to
 * more than one agent, "Not collected · several asks are open in this thread; pick one by askId".
 */
function refusedWords(outcome: StudioAskOutcome): string {
  switch (outcome.code) {
    case "ask_refused_by_target": return `Refused by policy · ${asked(outcome)} did not receive the question`;
    case "ask_unknown_handle":
      return namesNoPeer(outcome)
        ? "Nothing to collect · no open ask with that askId in this thread"
        : `Nothing to collect · no open ask to ${asked(outcome)} in this thread`;
    case "ask_ambiguous_handle":
      return namesNoPeer(outcome)
        ? "Not collected · several asks are open in this thread; pick one by askId"
        : `Not collected · several asks to ${asked(outcome)} are open; pick one by askId`;
    default: return `Refused by ${asked(outcome)} · not sent`;
  }
}

/** " (3.0 s limit)" for a wait with a limit, else nothing. */
export function limitWords(timeoutMs: number | null | undefined): string {
  return timeoutMs === null || timeoutMs === undefined ? "" : ` (${seconds(timeoutMs)} limit)`;
}

/**
 * How an ask went: "Answered by Travel Desk", "Refused by policy · Payroll did not receive the question", "Not sent · ask limit 2 of 2",
 * "Nothing to collect · no open ask to Travel Desk in this thread", "Not collected · several asks to Travel Desk are open; pick one by askId",
 * "Stopped waiting · answer can be collected later", or "Timed out after 3.0 s · collected by call-4, 5.6 s after the ask".
 * Pass the configured timeout when recorded; `collectedBy.afterMs` is the time from the ask's start to its collection.
 * An ask or status poll with a collection marker (`collectedBy`) describes that collection. A status poll (`toolName`
 * ask_agent_result, the ask still working) reads as a check on the ask, not as another ask: "Checked on the ask to
 * Travel Desk · still working", "Checked on the ask to Travel Desk · collected by h-collect, 6.4 s after the ask".
 */
export function askOutcomeWords(outcome: StudioAskOutcome, timeoutMs: number | null = null, toolName?: string): string {
  const by = outcome.collectedBy;
  if (by?.status === "failed" || by?.status === "timed_out") {
    const history = outcome.status !== "timed_out" ? "" : !validMs(timeoutMs)
      ? " · ask wait timed out" : ` · stopped waiting at ${seconds(timeoutMs)}`;
    return `Collect ${by.status === "failed" ? "failed" : "timed out"} ${seconds(by.afterMs)} after the ask (${by.callId})${history} · check the collect call for its code`;
  }
  if (outcome.status === "open" && toolName === "ask_agent_result") {
    const checked = `Checked on the ask to ${asked(outcome)}`;
    if (outcome.collectedBy !== undefined) return `${checked} · ${collectedWords(outcome.collectedBy)}`;
    return outcome.open ? `${checked} · still working` : `${checked} · ${STOPPED}`;
  }
  switch (outcome.status) {
    case "done": return `Answered by ${asked(outcome)}`;
    case "refused": return refusedWords(outcome);
    case "not_sent": {
      const why = notSentWhy(outcome);
      return why === undefined ? "Not sent" : `Not sent · ${why}`;
    }
    case "timed_out":
      if (outcome.collectedBy !== undefined) {
        const waited = !validMs(timeoutMs) ? "Timed out" : `Timed out after ${seconds(timeoutMs)}`;
        return `${waited} · ${collectedWords(outcome.collectedBy)}`;
      }
      return outcome.open ? "Stopped waiting · answer can be collected later" : `Timed out · ${STOPPED}`;
    case "open":
      if (outcome.collectedBy !== undefined) return `Asked ${asked(outcome)} · ${collectedWords(outcome.collectedBy)}`;
      return outcome.open ? `Asked ${asked(outcome)} · answer can be collected later` : `Asked ${asked(outcome)} · ${STOPPED}`;
    case "failed": return outcome.code === null ? `No answer from ${asked(outcome)}` : `No answer from ${asked(outcome)} · ${outcome.code}`;
  }
}

const ASK_LOOK: Readonly<Record<StudioAskOutcome["status"], Omit<StatusLook, "word">>> = {
  done: { icon: "check", tone: "success" },
  refused: { icon: "stop", tone: "warning" },
  not_sent: { icon: "stop", tone: "warning" },
  timed_out: { icon: "wait", tone: "warning" },
  open: { icon: "wait", tone: "info" },
  failed: { icon: "cross", tone: "error" }
};

/**
 * An ask's outcome as a status mark: its words, an icon and a tone; the check and the success tone are an answer's
 * alone. A failed collect uses an error tone; a collect timeout or stopped ask uses a warning tone.
 * `toolName` words a status poll as a check on the ask (askOutcomeWords).
 */
export function askOutcomeLook(outcome: StudioAskOutcome, timeoutMs: number | null = null, toolName?: string): StatusLook {
  const collectedStatus = outcome.collectedBy?.status;
  if (collectedStatus === "failed" || collectedStatus === "timed_out") {
    return { word: askOutcomeWords(outcome, timeoutMs, toolName), ...ASK_LOOK[collectedStatus] };
  }
  const look = (outcome.status !== "timed_out" && outcome.status !== "open") || isAskOpen(outcome) ? ASK_LOOK[outcome.status]
    : outcome.collectedBy !== undefined ? { icon: "stop" as const, tone: "muted" as const } : { icon: "stop" as const, tone: "warning" as const };
  return { word: askOutcomeWords(outcome, timeoutMs, toolName), ...look };
}

/** Whether the effective ask outcome is a problem to show under "Only problems". */
export function isAskProblem(status: StudioAskOutcome["status"]): boolean {
  return status !== "done" && status !== "open";
}

/** The wait an ask_agent call started with (`askWait` on the call), typed here as the call carries it. */
interface AskWait {
  readonly timeoutMs: number | null;
  readonly limit: number | null;
}

/** The call's own `askWait`, when it has one of the right shape. */
function askWaitOf(call: StudioNodeToolCall): AskWait | undefined {
  const wait = Object.prototype.hasOwnProperty.call(call, "askWait") ? (call as { readonly askWait?: unknown }).askWait : undefined;
  if (typeof wait !== "object" || wait === null) return undefined;
  const { timeoutMs, limit } = wait as Record<string, unknown>;
  return {
    timeoutMs: typeof timeoutMs === "number" && Number.isFinite(timeoutMs) ? timeoutMs : null,
    limit: typeof limit === "number" && Number.isFinite(limit) ? limit : null
  };
}

/** The recorded wait setting, distinct from wall time and collection elapsed time. */
export function askCallTimeoutMs(call: { readonly askWait?: unknown; readonly ask?: unknown; readonly result?: unknown }): number | null {
  for (const key of ["askWait", "ask", "result"] as const) {
    if (!Object.hasOwn(call, key)) continue;
    const value = call[key];
    if (typeof value !== "object" || value === null || !Object.hasOwn(value, "timeoutMs")) continue;
    const { timeoutMs } = value as { timeoutMs: unknown };
    if (validMs(timeoutMs)) return timeoutMs;
  }
  return null;
}

/** The agent an ask_agent call names: the project's name for its id, else the outcome's, else the id. */
export function askedAgent(call: StudioNodeToolCall, nameOf: (agentId: string) => string | undefined): string {
  const id = ownText(call.arguments, "agent") ?? call.ask?.agentId ?? undefined;
  return id === undefined ? (call.ask?.agentName ?? "an agent") : (nameOf(id) ?? call.ask?.agentName ?? id);
}

/**
 * Where a working turn's asks stand, from its ask_agent calls' own fields (tool name, arguments' agent, `ask`,
 * `askWait`), not from result text: "<state> · <count>". The state is the newest ask waiting for its agent, with its wait
 * ("asked Travel Desk: waiting (3.0 s limit)"), else the asks whose answers can be collected later. An open handle
 * does not tell us whether the asked agent's run ended. With every ask settled, the state is "no asks open"; each
 * row says how its ask settled. The count is how many asks were sent, of the limit when known ("1 of 2 asks sent", "2 of 2 asks sent
 * (limit reached)", "1 ask sent"). A refused or not-sent ask, or a call with no outcome that threw, did not run or waits
 * for approval, is not counted. Undefined with no ask_agent call. `labeled` (the chat's line) adds the call IDs of
 * the asks it describes.
 * In chat, an answer to the latest direct ask takes precedence over earlier open asks, whose own rows still show them.
 */
export function askProgressWords(calls: readonly StudioNodeToolCall[], nameOf: (agentId: string) => string | undefined, labeled = false): string | undefined {
  const asks = calls.filter((call) => call.toolName === "ask_agent");
  if (asks.length === 0) return undefined;
  // With no outcome, only a call that is running or returned counts: one that threw, did not run or waits for approval sent nothing.
  const counted = asks.filter((call) => call.ask === undefined ? call.status === "running" || call.status === "succeeded" : call.ask.status !== "refused" && call.ask.status !== "not_sent");
  const sent = Math.max(counted.length, ...asks.map((call) => call.ask?.sent ?? 0));
  const limits = asks.flatMap((call) => [call.ask?.limit ?? null, askWaitOf(call)?.limit ?? null]).filter((value): value is number => value !== null);
  const limit = limits.length === 0 ? undefined : limits.at(-1);
  const count = limit === undefined ? `${sent} ${sent === 1 ? "ask" : "asks"} sent`
    : `${sent} of ${limit} asks sent${sent >= limit ? " (limit reached)" : ""}`;
  const label = (named: readonly StudioNodeToolCall[]) => (labeled ? ` (${named.map((call) => call.callId).join(", ")})` : "");
  const waiting = asks.filter((call) => call.ask === undefined && call.status === "running").at(-1);
  if (waiting !== undefined) {
    const timeoutMs = askWaitOf(waiting)?.timeoutMs ?? null;
    return `asked ${askedAgent(waiting, nameOf)}${label([waiting])}: waiting${limitWords(timeoutMs)} · ${count}`;
  }
  const latest = asks.at(-1);
  if (labeled && latest !== undefined && Object.hasOwn(latest, "ask") && latest.ask?.status === "done") {
    return `answered by ${askedAgent(latest, nameOf)}${label([latest])} · ${count}`;
  }
  const open = asks.filter((call) => call.ask !== undefined && isAskOpen(call.ask));
  if (open.length === 1) return `asked ${askedAgent(open[0]!, nameOf)}${label(open)}: ${open[0]!.ask?.status === "timed_out" ? "stopped waiting, " : ""}answer can be collected later · ${count}`;
  if (open.length > 1) return `Answers from ${open.length} asks${label(open)} can be collected later · ${count}`;
  return `no asks open · ${count}`;
}

/**
 * How a turn's ask calls settled: one count per bucket, by the outcome the server stamped on each call (`ask`, with
 * `collectedBy`). A same-turn collection that returned an answer or a failure counts for the original ask, not as a
 * second ask. A collector that came back open or timed out is a status poll and does not get its own count.
 * Built by askTally, said by askSettledWords.
 */
export interface AskTally {
  /** Calls whose ask was answered (`done`), collected answers included. */
  readonly answered: number;
  /** The answered ask_agent_result calls among `answered`: answers collected after the ask's wait. */
  readonly collectedAnswers: number;
  /** Calls refused for a reason other than the asked agent's policy. */
  readonly refused: number;
  /** Calls refused by the asked agent's policy. */
  readonly refusedByPolicy: number;
  /** Calls whose ask was not sent (a limit, a depth, too many at once). */
  readonly notSent: number;
  /**
   * ask_agent calls whose open ask (timed out, or a handle) a later ask_agent_result call collected (`collectedBy`)
   * when the collecting call is not in this turn and its marker does not report a failure or timeout.
   */
  readonly collected: number;
  /** Calls whose asked agent gave no answer (`failed`). */
  readonly noAnswer: number;
  /** ask_agent calls whose ask timed out (or was left open) and has no answer to collect. */
  readonly timedOut: number;
  /** Ask calls with no outcome at all. */
  readonly noResult: number;
  /** ask_agent calls whose answer can still be collected. */
  readonly open: number;
}

/** The settled buckets after `answered`, in the order askSettledWords says them, with their words. */
const TALLY_WORDS: readonly (readonly [Exclude<keyof AskTally, "answered" | "collectedAnswers" | "open">, string])[] = [
  ["collected", "collected"], ["refusedByPolicy", "refused by policy"], ["refused", "refused"], ["notSent", "not sent (limit reached)"],
  ["noAnswer", "no answer"], ["timedOut", "timed out"], ["noResult", "no result"]
];

/** A value's own non-empty `askId` text, if any. */
export const askIdOf = (value: unknown) => ownText(value, "askId");

/** Provider IDs can recur. Use the handle to link calls, falling back to an unambiguous marker if content is missing. */
function hasSameTurnCollector(
  call: StudioNodeToolCall, by: NonNullable<StudioAskOutcome["collectedBy"]>,
  collectors: readonly StudioNodeToolCall[], uniqueSender: boolean
): boolean {
  const handle = askIdOf(call.result);
  return collectors.some((collector) => {
    if (by.status !== undefined && by.status !== collector.ask?.status) return false;
    const resultId = askIdOf(collector.result), argumentId = askIdOf(collector.arguments);
    if (resultId !== undefined && argumentId !== undefined && resultId !== argumentId) return false;
    const collectorId = resultId ?? argumentId;
    return handle !== undefined && collectorId !== undefined ? handle === collectorId : uniqueSender && collectors.length === 1;
  });
}

/** The bucket of one ask call, or undefined for a poll or a send represented by its same-turn collector. */
function tallyBucket(call: StudioNodeToolCall, representedByCollector: boolean): keyof AskTally | undefined {
  const outcome = call.ask;
  if (outcome === undefined) return "noResult";
  switch (outcome.status) {
    case "done": return "answered";
    case "refused": return outcome.code === "ask_refused_by_target" ? "refusedByPolicy" : "refused";
    case "not_sent": return "notSent";
    case "failed": return "noAnswer";
    case "timed_out":
    case "open":
      if (call.toolName !== "ask_agent") return undefined;
      const by = outcome.collectedBy;
      if (by === undefined) return isAskOpen(outcome) ? "open" : "timedOut";
      if (by.status === "timed_out") return "timedOut";
      if (representedByCollector) return undefined;
      return by.status === "failed" ? "noAnswer" : "collected";
  }
}

/**
 * Counts a turn's ask_agent and ask_agent_result calls by how each settled (AskTally); other tools' calls and status
 * polls are left out.
 * Pass the turn's own calls: a call a child workflow made is not the turn's.
 */
export function askTally(calls: readonly StudioNodeToolCall[]): AskTally {
  const tally: Record<keyof AskTally, number> = { answered: 0, collectedAnswers: 0, refused: 0, refusedByPolicy: 0, notSent: 0, collected: 0, noAnswer: 0, timedOut: 0, noResult: 0, open: 0 };
  const collectors = new Map<string, StudioNodeToolCall[]>();
  const sendersByMarker = new Map<string, number>();
  for (const call of calls) {
    if (call.toolName === "ask_agent") {
      const markerId = call.ask?.collectedBy?.callId;
      if (markerId !== undefined) sendersByMarker.set(markerId, (sendersByMarker.get(markerId) ?? 0) + 1);
    } else if (call.toolName === "ask_agent_result" && (call.ask?.status === "done" || call.ask?.status === "failed")) {
      const group = collectors.get(call.callId);
      if (group === undefined) collectors.set(call.callId, [call]);
      else group.push(call);
      if (call.ask.status === "done") tally.collectedAnswers += 1;
    }
  }
  for (const call of calls) {
    if (call.toolName !== "ask_agent" && call.toolName !== "ask_agent_result") continue;
    const by = call.toolName === "ask_agent" ? call.ask?.collectedBy : undefined;
    const representedByCollector = by !== undefined && hasSameTurnCollector(call, by, collectors.get(by.callId) ?? [], sendersByMarker.get(by.callId) === 1);
    const bucket = tallyBucket(call, representedByCollector);
    if (bucket !== undefined) tally[bucket] += 1;
  }
  return tally;
}

/**
 * A completed turn's asks in words: "2 asks answered (1 collected later); 1 refused by policy; 1 not sent (limit reached)".
 * With open asks, give their count once: "2 asks still open" or "1 ask still open (1 answered)". Omit zero counts
 * and keep the settled groups in a fixed order. Return undefined with no asks to report.
 */
export function askSettledWords(tally: AskTally): string | undefined {
  const answered = tally.answered === 0 ? [] : [
    `${tally.answered}${tally.open === 0 ? (tally.answered === 1 ? " ask" : " asks") : ""} answered` +
    (tally.collectedAnswers > 0 ? ` (${tally.collectedAnswers} collected later)` : "")
  ];
  const parts = [...answered, ...TALLY_WORDS.filter(([bucket]) => tally[bucket] > 0).map(([bucket, words]) => `${tally[bucket]} ${words}`)];
  const words = parts.join("; ");
  if (tally.open === 0) return words || undefined;
  const open = `${tally.open} ${tally.open === 1 ? "ask" : "asks"} still open`;
  return words === "" ? open : `${open} (${words})`;
}
