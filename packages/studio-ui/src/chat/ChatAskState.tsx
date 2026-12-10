// Where a chat reply's asks stand, under its tool calls and over its text (chat-asks.ts): while it runs, the turn's line
// ("Trip Planner is working on it · asked Travel Desk: waiting (3.0 s limit) · 1 of 4 asks sent"). It also shows each ask
// without a visible tool row. Nothing without an ask.
// An open or answered ask shows its question beside its call ID. A stopped ask with its answer still to collect and a
// known askId offers Collect (AskCollectAction), which Chat turns into a collection message in the same thread. An answer appears as one line, from the sending
// call's own result or from the collector's result if the ask timed out and was collected.

import { useEffect, useState, type ReactElement } from "react";
import type { StudioChatAgentMessage, StudioChatMessage, StudioNodeToolCall } from "@omega/studio-protocol/client";
import { ownText } from "../calls/ask-words.js";
import { AskedRunLink, askedRunOf } from "../calls/AskedRunLink.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { own } from "../deployment/stop-words.js";
import { StatusMark } from "../run/StatusMark.js";
import { AskCollectAction } from "./AskCollectAction.js";
import { AskLimitAction } from "./AskLimitAction.js";
import { AskSteerAction } from "./AskSteerAction.js";
import { askLimitNext, chatAskCalls, chatAskLine, chatAskRows, collectableAsk, streamFacts, type ChatAskRow, type CollectableAsk } from "./chat-asks.js";

/** Whether a transcript has a reply that asked another agent (only then are the agents' names read). */
export function hasAsks(messages: readonly StudioChatMessage[], tools: readonly StudioNodeToolCall[] | undefined): boolean {
  return messages.some((message) => message.role === "agent" && chatAskCalls(message.toolCalls).length > 0) || chatAskCalls([], tools).length > 0;
}

/** The project's agents by id with their labels, read once while `enabled`: who an ask names before its outcome does. */
export function useAgentNames(enabled: boolean): ReadonlyMap<string, string> {
  const context = useConnection();
  const { connection, epoch } = context;
  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map());
  // A context with no gate (a test's own) reads at once.
  const ready = !Object.hasOwn(context, "gate") || context.gate.kind === "ready";
  useEffect(() => {
    if (!enabled || !ready) return;
    let live = true;
    connection.call((api) => api.entries()).then(
      (read) => { if (live) setNames(new Map(read.entries.flatMap((entry) => [...(entry.agents ?? []).map((agent) => [agent.id, agent.name] as const), [entry.id, entry.label] as const]))); },
      () => undefined
    );
    return () => { live = false; };
  }, [connection, epoch, ready, enabled]);
  return names;
}

/**
 * The line under an answered ask's row: `Travel Desk: "An aisle seat on the 7:40 train…"`. Who answered is the ask
 * outcome's agent name, else the project's label for the asked agent, else the answer's own agent name, else its id.
 */
function answerLine(call: StudioNodeToolCall, preview: string, names: ReadonlyMap<string, string>): string {
  const agent = own(call.result, "agent");
  const id = ownText(call.arguments, "agent") ?? call.ask?.agentId ?? ownText(agent, "id");
  const who = call.ask?.agentName ?? (id === undefined ? undefined : names.get(id)) ?? ownText(agent, "name") ?? id ?? "An agent";
  return `${who}: "${preview}"`;
}

export function ChatAskState({ message, agent, tools, names, toolsShown, asked, onDraftQuestion, onCollect, collectDisabled }: {
  readonly message: StudioChatAgentMessage; readonly agent: string; readonly tools: readonly StudioNodeToolCall[] | undefined;
  readonly names: ReadonlyMap<string, string>; readonly toolsShown: boolean;
  /** The run each waiting ask started, by call id (useAskedRuns): a waiting row offers Steer to it. */
  readonly asked?: ReadonlyMap<string, { readonly runId: string; readonly agentId: string }> | undefined;
  readonly onDraftQuestion?: ((question: string) => void) | undefined;
  /** Collect a stopped ask from its row (AskCollectAction); without it, no row offers Collect. */
  readonly onCollect?: ((ask: CollectableAsk) => void) | undefined;
  /** Collect shows but is disabled (a turn is being sent or answered). */
  readonly collectDisabled?: boolean | undefined;
}): ReactElement | null {
  const running = message.status === "running";
  const calls = chatAskCalls(message.toolCalls, tools).map((call) => {
    const run = call.status === "running" && call.toolName === "ask_agent" && call.askedRunId === undefined ? asked?.get(call.callId) : undefined;
    return run === undefined ? call : { ...call, askedRunId: run.runId, askedAgentId: run.agentId };
  });
  if (calls.length === 0 || (!running && toolsShown)) return null;
  const line = running ? chatAskLine(agent, calls, names) : undefined;
  // chatAskCalls lists visible tool occurrences first, followed by any stream-only ones.
  const shown = toolsShown ? chatAskCalls(message.toolCalls).length : 0;
  const rows = shown >= calls.length ? [] : chatAskRows(calls, running, names, agent).slice(shown);
  if (line === undefined && rows.length === 0) return null;
  return (
    <div className="chat-asks" data-testid="chat-asks">
      {line !== undefined && <p className="quiet chat-ask-line" role="status" data-testid="chat-ask-line">{line}</p>}
      {rows.length > 0 && <ul className="chat-calls" aria-label="Asks">
        {rows.map((row, index) => (
          <AskRow key={`${shown + index}:${row.id}`} row={row} call={calls[shown + index]} names={names} onDraftQuestion={onDraftQuestion} onCollect={onCollect} collectDisabled={collectDisabled} />
        ))}
      </ul>}
    </div>
  );
}

/**
 * One ask's row (chatAskRows): how it went, its call ID and question, the asked run's link and the answer's line. Chat
 * and the story's turn (story/TurnAsks.tsx) show the same row; with no `onDraftQuestion` it offers no control.
 */
export function AskRow({ row, call, names, onDraftQuestion, onCollect, collectDisabled }: {
  readonly row: ChatAskRow; readonly call: StudioNodeToolCall | undefined; readonly names: ReadonlyMap<string, string>;
  readonly onDraftQuestion?: ((question: string) => void) | undefined;
  readonly onCollect?: ((ask: CollectableAsk) => void) | undefined;
  readonly collectDisabled?: boolean | undefined;
}): ReactElement {
  const answer = row.answer;
  const ask = call !== undefined && Object.hasOwn(call, "ask") ? call.ask : undefined;
  const next = askLimitNext(ask);
  const collectable = call === undefined ? undefined
    : collectableAsk({ ...streamFacts(call), ask }, call.askId, names);
  const steered = call === undefined || row.state !== "waiting" ? undefined : askedRunOf(call);
  return (
    <li className="chat-state" data-testid="chat-ask" data-state={row.state}>
      <StatusMark look={row.look} compact />
      <span className="quiet chat-ask-label"> · {row.id}{row.question !== undefined && <> · <span data-testid="chat-ask-question" title={row.question.full}>“{row.question.text}”</span></>}</span>
      {row.askedRun !== undefined && <AskedRunLink ask={row.askedRun} />}
      {call !== undefined && answer !== undefined && <span className="quiet chat-ask-answer" data-testid="chat-ask-answer" title={answer.full}>{answerLine(call, answer.line, names)}</span>}
      {next !== undefined && <span className="quiet chat-ask-next">{next}</span>}
      {call?.toolName === "ask_agent" && next !== undefined && <AskLimitAction question={row.question?.full} onDraftQuestion={onDraftQuestion} />}
      <AskCollectAction ask={collectable} onCollect={onCollect} disabled={collectDisabled} />
      <AskSteerAction runId={(row.askedRun ?? steered)?.runId ?? undefined} waiting={steered !== undefined}
        agentName={(row.askedRun ?? steered)?.agentName ?? names.get(steered?.agentId ?? "") ?? steered?.agentId ?? "agent"} />
    </li>
  );
}
