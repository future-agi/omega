// Deciding one interrupt from the page: one concern. Sends the decision (in the background, so the run carries on and
// its stream shows the rest), records the server's answer in the project store, and keeps what the person typed when
// the decision could not be sent. A 409 from another decision that won says how it was decided (never an error); a 422
// names the fields to fix; anything else says omega dev did not take it, in words.

import { isRefusalWords } from "../connection/caller-may.js";
import { useCallback, useState } from "react";
import { resolveInterrupt, type StudioInterrupt, type StudioInterruptResolution, type StudioInterruptResolveRequest } from "@omega/studio-protocol/client";
import { useWaiting } from "../changes/ProjectProvider.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { stopRefusalOf } from "../deployment/stop-state.js";
import { toolProblemsOf, type JsonRecord } from "../calls/tool-decision.js";
import type { Json } from "../state/json-patch.js";
import { markDecidedHere, unmarkDecidedHere } from "./decided-here.js";
import { resumeRequestFor, type LangGraphCommandInput } from "./command-input.js";
import { answerProblemsOf, decidedFrom, problemText } from "./decision-words.js";

export type Decision = "approve" | "reject" | "answer" | "respond";

export interface DecideState {
  readonly busy: boolean;
  /** Why the decision was not taken, in words (edits are kept). */
  readonly problem: string | undefined;
  /** Fields the server refused, by pointer. */
  readonly problems: ReadonlyMap<string, string>;
  /** This page sent a decision for it (so a resolution that arrives is ours, not another window's). */
  readonly sent: boolean;
  /** An answer with a LangGraph Command was taken (its resume started): the wait is not offered again. */
  readonly resumed: boolean;
  /** How another decision that won was made (the 409's answer). */
  readonly lost: StudioInterruptResolution | undefined;
  /** A respond decision sends `response`, its instruction to the agent. */
  decide(decision: Decision, reason: string, answer?: Json, edits?: JsonRecord, calls?: Readonly<Record<string, boolean>>, response?: string): void;
  /** A LangGraph wait's answer with a Command (goto or update): one resume of the run with it, never a resolve. */
  decideWithCommand(answer: Json, command: LangGraphCommandInput): void;
}

/**
 * "omega dev isn't answering…" for a request that never reached it; a stopped deployment's refusal as the stop words (it
 * names no server, and notes the stop so the notice shows); the server's own words otherwise.
 */
export function notTakenWords(error: unknown): string {
  const stop = stopRefusalOf(error);
  if (stop !== undefined) return stop;
  const text = problemText(error);
  if (isRefusalWords(text)) return text;
  return /fetch|network|failed to|load failed|ECONNREFUSED|abort/i.test(text)
    ? "omega dev isn't answering. Your edits are kept; press the button again when it is back."
    : `omega dev did not take the decision: ${text}`;
}

export function useDecide(interrupt: StudioInterrupt, onDecided: () => void): DecideState {
  const { connection } = useConnection();
  const waiting = useWaiting();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  const [problems, setProblems] = useState<ReadonlyMap<string, string>>(new Map());
  const [sent, setSent] = useState(false);
  const [lost, setLost] = useState<StudioInterruptResolution | undefined>();
  const [resumed, setResumed] = useState(false);
  const decide = useCallback((decision: Decision, reason: string, answer?: Json, edits?: JsonRecord, calls?: Readonly<Record<string, boolean>>, response?: string) => {
    if (busy) return;
    setBusy(true); setProblem(undefined); setProblems(new Map());
    const request = resolveRequestOf(decision, reason, answer, edits, calls, response);
    setSent(true); markDecidedHere([interrupt.id]);
    connection.call((api) => resolveInterrupt(api, interrupt.id, request, { background: true })).then(
      (resolved) => { waiting.record(resolved.interrupt); onDecided(); },
      (error: unknown) => {
        const winner = decidedFrom(error);
        if (winner !== undefined) { unmarkDecidedHere([interrupt.id]); setSent(false); setLost(winner); onDecided(); return; }
        unmarkDecidedHere([interrupt.id]); setSent(false);
        const named = answerProblemsOf(error) ?? toolProblemsOf(error);
        if (named !== undefined) setProblems(named); else setProblem(notTakenWords(error));
      }
    ).finally(() => setBusy(false));
  }, [busy, connection, interrupt.id, onDecided, waiting]);
  // The resume resolves the interrupt's row; the change stream brings that resolution to the card.
  const decideWithCommand = useCallback((answer: Json, command: LangGraphCommandInput) => {
    if (busy) return;
    setBusy(true); setProblem(undefined); setProblems(new Map());
    setSent(true); markDecidedHere([interrupt.id]);
    connection.call((api) => api.resume(interrupt.runId, resumeRequestFor(interrupt, answer, command), { background: true })).then(
      () => { setResumed(true); onDecided(); },
      (error: unknown) => { unmarkDecidedHere([interrupt.id]); setSent(false); setProblem(notTakenWords(error)); }
    ).finally(() => setBusy(false));
  }, [busy, connection, interrupt, onDecided]);
  return { busy, problem, problems, sent, resumed, lost, decide, decideWithCommand };
}

/** The resolve request a card's decision sends: each part only when given (a blank reason is left out). */
export function resolveRequestOf(
  decision: StudioInterruptResolveRequest["decision"], reason: string, answer?: Json, edits?: JsonRecord,
  calls?: Readonly<Record<string, boolean>>, response?: string
): StudioInterruptResolveRequest {
  return {
    decision, ...(reason.trim() === "" ? {} : { reason: reason.trim() }),
    ...(answer === undefined ? {} : { answer: answer as NonNullable<StudioInterruptResolveRequest["answer"]> }),
    ...(edits === undefined ? {} : { edits: edits as NonNullable<StudioInterruptResolveRequest["edits"]> }),
    ...(calls === undefined ? {} : { calls }),
    ...(response === undefined ? {} : { response })
  };
}
