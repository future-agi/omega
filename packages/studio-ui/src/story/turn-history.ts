// A chat turn's history (STUDIO-10X §6.4 "Chat for workflows", the minimal piece of S2 that S1 needs): one concern,
// pure. When an agent declares a `messages` field beside its one message (input/composer-shape.ts), every turn sent
// after the first carries the conversation's earlier messages there: for each turn of the branch shown, oldest first,
// what the person asked and the answer it got. A turn with no answer (failed, cancelled, still waiting) gives only what
// was asked. Never the messages of another branch: only the turns the story shows above the new one.

import type { StudioRunView } from "@omega/studio-protocol/client";
import { answerShape, answerText } from "../render/answer-shape.js";
import { messageOf } from "../input/composer-shape.js";

export interface HistoryMessage {
  readonly role: "user" | "assistant";
  readonly content: string;
}

/** One turn as the history reads it: its run's record (undefined while unread). */
export interface HistoryTurn {
  readonly view: StudioRunView | undefined;
}

/** The earlier messages of the turns shown, oldest first; `key` is the agent's message field. */
export function turnHistory(turns: readonly HistoryTurn[], key: string): HistoryMessage[] {
  const messages: HistoryMessage[] = [];
  for (const { view } of turns) {
    if (view === undefined) continue;
    const asked = messageOf(view.steps.find((step) => step.kind === "input")?.input, key);
    if (asked !== undefined && asked.trim() !== "") messages.push({ role: "user", content: asked });
    if (view.status !== "succeeded") continue;
    const answer = answerText(answerShape(view.output)).trim();
    if (answer !== "") messages.push({ role: "assistant", content: answer });
  }
  return messages;
}

/**
 * The input a turn is sent with: the composer's own, plus the history when the agent chats and there is one. An input
 * that already holds its own history (typed as JSON) is sent as it is.
 */
export function withHistory(input: unknown, history: readonly HistoryMessage[], field: string | undefined): unknown {
  if (field === undefined || history.length === 0) return input;
  if (typeof input !== "object" || input === null || Array.isArray(input) || field in input) return input;
  return { ...(input as Record<string, unknown>), [field]: history };
}


/** A list-shaped input (`{ messages: [...] }`) with the earlier messages of the conversation in front of its own. */
export function withListHistory(input: { readonly [key: string]: unknown }, earlier: readonly HistoryMessage[], key: string): { readonly [key: string]: unknown } {
  const said = Object.hasOwn(input, key) ? input[key] : undefined;
  return Array.isArray(said) ? { ...input, [key]: [...earlier, ...said] } : input;
}
