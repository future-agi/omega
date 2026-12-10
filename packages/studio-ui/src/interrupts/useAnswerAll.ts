// Answering a checkpoint's waiting questions together from the page: one concern. One request carries every answer, so
// sibling deadlines cannot fire between them; each interrupt is recorded from the receipt that names it. With a Command
// (goto or update) the answers go as one resume of the run, with `command.resume` mapping each interrupt's id to its answer.
// A refusal (another decision that won, an expired wait, a schema mismatch) is said in words, names the question when the
// server did, and nothing is recorded: the form keeps every edit.

import { useCallback, useState } from "react";
import {
  resolveInterrupts, StudioClientError, type StudioInterrupt, type StudioInterruptResolveRequest
} from "@omega/studio-protocol/client";
import { useWaiting } from "../changes/ProjectProvider.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import type { Json } from "../state/json-patch.js";
import { markDecidedHere, unmarkDecidedHere } from "./decided-here.js";
import { resumeManyRequestFor, type LangGraphCommandInput } from "./command-input.js";
import { answerProblemsOf, decidedFrom, decidedLine, decisionName, pointerOfPath } from "./decision-words.js";
import { notTakenWords } from "./useDecide.js";

export const COMMAND_NEEDS_IDS = "A Command goes with answers only when every question has an id of its own. Send the answers without it.";

export interface AnswerAllState {
  readonly busy: boolean;
  /** Why the batch was not taken, in words. */
  readonly problem: string | undefined;
  /** Fields the server refused, by interrupt id and then by pointer. */
  readonly problems: ReadonlyMap<string, ReadonlyMap<string, string>>;
  /** `ids`: the interrupts the answers went to. `resumed`: they went as one Command resume, so the change stream resolves them. */
  answerAll(items: readonly StudioInterrupt[], answers: ReadonlyMap<string, Json>, command: LangGraphCommandInput | undefined,
    onDecided: (ids: readonly string[], resumed: boolean) => void): void;
}

/** The server's refusal as words, naming the question it names (the interrupt id its details carry). */
function refusalWords(items: readonly StudioInterrupt[], error: unknown): string {
  const names = (id: unknown) => {
    const item = typeof id === "string" ? items.find((candidate) => candidate.id === id) : undefined;
    return item === undefined ? undefined : decisionName(item);
  };
  if (error instanceof StudioClientError) {
    const winner = decidedFrom(error);
    if (winner !== undefined) {
      const who = names(error.details?.interruptId);
      return `${who === undefined ? "A question" : who} was decided elsewhere. ${decidedLine(winner)}. Nothing was sent; your answers are kept.`;
    }
    const who = names(error.details?.interruptId);
    if (who !== undefined) return `${who}: ${notTakenWords(error)} Nothing was sent; your answers are kept.`;
  }
  return notTakenWords(error);
}

export function useAnswerAll(): AnswerAllState {
  const { connection } = useConnection();
  const waiting = useWaiting();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  const [problems, setProblems] = useState<ReadonlyMap<string, ReadonlyMap<string, string>>>(new Map());
  const answerAll = useCallback((items: readonly StudioInterrupt[], answers: ReadonlyMap<string, Json>, command: LangGraphCommandInput | undefined,
    onDecided: (ids: readonly string[], resumed: boolean) => void) => {
    if (busy || items.length < 2) return;
    const ids = items.map((item) => item.id);
    const resume = command === undefined ? undefined : resumeManyRequestFor(items, answers, command);
    if (command !== undefined && resume === undefined) { setProblem(COMMAND_NEEDS_IDS); return; }
    setBusy(true); setProblem(undefined); setProblems(new Map());
    markDecidedHere(ids);
    const failed = (error: unknown) => {
      unmarkDecidedHere(ids);
      const named = answerProblemsOf(error);
      const id = error instanceof StudioClientError ? error.details?.interruptId : undefined;
      if (named !== undefined && typeof id === "string") {
        setProblems(new Map([[id, new Map([...named].map(([path, text]) => [pointerOfPath(path), text] as const))]]));
        setProblem(refusalWords(items, error));
        return;
      }
      setProblem(refusalWords(items, error));
    };
    if (resume !== undefined) {
      connection.call((api) => api.resume(items[0]!.runId, resume, { background: true })).then(
        () => onDecided(ids, true), failed
      ).finally(() => setBusy(false));
      return;
    }
    const resolutions = items.map((item) => ({ interruptId: item.id, decision: "answer" as const, answer: answers.get(item.id) as NonNullable<StudioInterruptResolveRequest["answer"]> }));
    connection.call((api) => resolveInterrupts(api, { resolutions }, { background: true })).then(
      (resolved) => {
        const receipts = Object.hasOwn(resolved, "receipts") ? resolved.receipts : [];
        // Each receipt names its interrupt: match on that, never on the position in the answer.
        const byId = new Map(receipts.flatMap((receipt) => {
          const id = Object.hasOwn(receipt, "interruptId") ? (receipt as { readonly interruptId?: unknown }).interruptId : undefined;
          return typeof id === "string" ? [[id, receipt] as const] : [];
        }));
        items.forEach((item) => {
          const receipt = byId.get(item.id);
          if (receipt === undefined) { unmarkDecidedHere([item.id]); return; }
          waiting.record({ ...item, status: "resolved", updatedAt: receipt.at,
            resolution: { decision: "answer", reason: null, answer: (answers.get(item.id) ?? null) as NonNullable<StudioInterruptResolveRequest["answer"]>, actor: receipt.actor, resolvedAt: receipt.at, receiptId: receipt.id } });
        });
        onDecided(ids, false);
      }, failed
    ).finally(() => setBusy(false));
  }, [busy, connection, waiting]);
  return { busy, problem, problems, answerAll };
}
