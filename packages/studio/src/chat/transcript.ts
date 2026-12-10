// A thread's chat, derived from its runs: one concern, pure. Every chat turn's run names its turn and the
// reply it follows, so the runs form a tree: turns (user messages; an edit is a sibling turn after the same
// reply) with attempts (replies; a retry is another attempt of the same turn). A transcript is the path from
// the top to one reply, the leaf. Nothing here is stored: the same runs always give the same transcript.

import { createHash } from "node:crypto";
import { canonicalJson } from "@omega/core";
import type {
  StudioChatAgentMessage, StudioChatChoice, StudioChatHistoryMessage, StudioChatMessage, StudioChatNavigation, StudioChatTurnInput
} from "@omega/studio-protocol";

/** One chat turn's run as the chat reads it: its turn, and its reply as far as it got. */
export interface StudioChatAttempt {
  readonly runId: string;
  readonly turn: StudioChatTurnInput;
  readonly reply: Omit<StudioChatAgentMessage, "role" | "turn" | "runId">;
  /** The raw step-output text this reply gives a later turn's history. Absent when the reply has only streamed
   * text: that copy is the stored content lane's masked display text and never becomes model input. */
  readonly historyText?: string;
}

interface Turn {
  readonly id: string;
  readonly message: string;
  readonly after: string | null;
  readonly history: readonly StudioChatHistoryMessage[];
  /** Run ids, oldest first. */
  readonly attempts: string[];
}

export class StudioChatTree {
  private readonly turns = new Map<string, Turn>();
  private readonly attempts = new Map<string, StudioChatAttempt>();
  /** Turns after each reply (null: at the top), oldest first. */
  private readonly children = new Map<string | null, string[]>();
  /** Run id to its position among the thread's runs (start order). */
  private readonly order = new Map<string, number>();

  /** `attempts` in the order their runs started. Runs that are not chat turns are not given. */
  constructor(attempts: readonly StudioChatAttempt[]) {
    attempts.forEach((attempt, index) => {
      this.attempts.set(attempt.runId, attempt);
      this.order.set(attempt.runId, index);
      const { turn: id, after } = attempt.turn.chat;
      let turn = this.turns.get(id);
      if (turn === undefined) {
        turn = { id, message: attempt.turn.message, after, history: attempt.turn.history, attempts: [] };
        this.turns.set(id, turn);
        this.children.set(after, [...(this.children.get(after) ?? []), id]);
      }
      turn.attempts.push(attempt.runId);
    });
  }

  get size(): number { return this.attempts.size; }
  attempt(runId: string): StudioChatAttempt | undefined { return this.attempts.get(runId); }
  hasTurn(turnId: string): boolean { return this.turns.has(turnId); }
  /** Where a turn sits and what it was sent with, for an edit (a new sibling) or a retry (a new attempt). */
  turnOf(turnId: string): { readonly after: string | null; readonly history: readonly StudioChatHistoryMessage[] } | undefined {
    const turn = this.turns.get(turnId);
    return turn === undefined ? undefined : { after: turn.after, history: turn.history };
  }

  /** The newest reply of the thread: the leaf a transcript ends at by default. */
  newest(): string | null {
    let newest: string | null = null;
    for (const runId of this.attempts.keys()) if (newest === null || this.rank(runId) > this.rank(newest)) newest = runId;
    return newest;
  }

  /** The transcript from the top to `leaf`, each message with what surrounds it. */
  transcript(leaf: string | null): { readonly messages: StudioChatMessage[]; readonly navigation: StudioChatNavigation[] } {
    const path: string[] = [];
    for (let at = leaf; at !== null;) {
      const attempt = this.attempts.get(at);
      if (attempt === undefined) break;
      path.unshift(at);
      at = attempt.turn.chat.after;
    }
    const messages: StudioChatMessage[] = [];
    const navigation: StudioChatNavigation[] = [];
    for (const runId of path) {
      const attempt = this.attempts.get(runId)!;
      const turn = this.turns.get(attempt.turn.chat.turn)!;
      const siblings = this.children.get(turn.after) ?? [];
      // Each attempt says the message it answered: a fork that edited it (attempts.ts editedTurnOf) reads as edited.
      messages.push({ role: "user", turn: turn.id, text: attempt.turn.message });
      navigation.push(choices(siblings.map((id) => ({ id, leaf: this.newestUnderTurn(id) })), siblings.indexOf(turn.id)));
      messages.push({ role: "agent", turn: turn.id, runId, ...attempt.reply });
      navigation.push(choices(turn.attempts.map((id) => ({ id, leaf: this.newestUnderReply(id) })), turn.attempts.indexOf(runId)));
    }
    return { messages, navigation };
  }

  /** The conversation a new message after `leaf` is sent with: each message on the way, answered replies only. */
  historyAfter(leaf: string | null): StudioChatHistoryMessage[] {
    return this.transcript(leaf).messages.flatMap((message): StudioChatHistoryMessage[] => {
      if (message.role === "user") return [{ role: "user", content: message.text }];
      const text = message.status === "succeeded" ? this.attempts.get(message.runId)?.historyText : undefined;
      return text === undefined ? [] : [{ role: "assistant", content: text }];
    });
  }

  private rank(runId: string): number { return this.order.get(runId) ?? -1; }

  private newestUnderTurn(turnId: string): string {
    return this.turns.get(turnId)!.attempts.map((id) => this.newestUnderReply(id)).reduce((a, b) => (this.rank(a) >= this.rank(b) ? a : b));
  }

  private newestUnderReply(runId: string): string {
    return (this.children.get(runId) ?? []).map((turnId) => this.newestUnderTurn(turnId))
      .reduce((a, b) => (this.rank(a) >= this.rank(b) ? a : b), runId);
  }
}

function choices(list: StudioChatChoice[], index: number): StudioChatNavigation {
  return { choices: list, index };
}

/** `sha256:` over the transcript's canonical JSON: the same messages always give the same hash. */
export function studioChatTranscriptHash(messages: readonly StudioChatMessage[]): string {
  return `sha256:${createHash("sha256").update(canonicalJson(messages)).digest("hex")}`;
}
