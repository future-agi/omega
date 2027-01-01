/**
 * What is asked beside the chat with `/btw`, and the answers (in memory only). Each chat has a thread of its own: closing the panel keeps it,
 * another chat does not show it, and an answer always goes to the chat in which it was asked. Loaded with the panel, by the first question.
 */
import type { SideThreadTurn } from "../side-question-surface.js";
import { oneLine } from "../utils.js";
import type { ChatTuiController } from "./types.js";

/** So many earlier questions go along with a follow-up. */
const TURNS_SENT = 20;
/** Longer than this no reason is read. */
const REASON_CHARS = 200;

/** One question, and what came of it. Without `answer` and `failed` it is still being answered. */
export interface SideTurn {
  readonly id: number;
  readonly question: string;
  readonly answer?: string;
  /** Why there is no answer. */
  readonly failed?: string;
}

export interface SideThread {
  readonly isOpen: boolean;
  readonly turns: readonly SideTurn[];
  /** Answers that came while the panel was closed. */
  readonly unread: number;
}

export const isAnswered = ({ answer, failed }: SideTurn): boolean =>
  answer !== undefined || failed !== undefined;

const NOTHING_ASKED: SideThread = { isOpen: false, turns: [], unread: 0 };

export class SideThreads {
  /** One model turn without tools (the runner of `/btw`); nothing of it reaches the chat. */
  readonly #answer: NonNullable<ChatTuiController["askBeside"]>;
  readonly #over = new AbortController();
  readonly #threads = new Map<string, SideThread>();
  /** What was typed in the panel and not sent, for when it opens again. */
  readonly #drafts = new Map<string, string>();
  /** The chats that got their name after something was asked in them. */
  readonly #named = new Map<string, string>();
  readonly #listeners = new Set<() => void>();
  #lastId = 0;

  constructor(answer: NonNullable<ChatTuiController["askBeside"]>) {
    this.#answer = answer;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  readonly of = (chat: string): SideThread => this.#threads.get(chat) ?? NOTHING_ASKED;

  draftOf(chat: string): string {
    return this.#drafts.get(chat) ?? "";
  }

  keepDraft(chat: string, words: string): void {
    this.#drafts.set(chat, words);
  }

  open(chat: string): void {
    const thread = this.of(chat);
    if (!thread.isOpen || thread.unread > 0)
      this.#put(chat, { ...thread, isOpen: true, unread: 0 });
  }

  close(chat: string): void {
    const thread = this.of(chat);
    if (thread.isOpen) this.#put(chat, { ...thread, isOpen: false });
  }

  /** The model hears the question, the chat, and of this thread what has its answer. */
  ask(chat: string, question: string): void {
    const { turns } = this.of(chat);
    const thread = turns
      .flatMap((turn): readonly SideThreadTurn[] =>
        turn.answer === undefined ? [] : [{ question: turn.question, answer: turn.answer }],
      )
      .slice(-TURNS_SENT);
    const id = (this.#lastId += 1);
    this.#put(chat, { ...this.of(chat), turns: [...turns, { id, question }] });
    this.#answer(question, { thread, signal: this.#over.signal }).then(
      (answer) =>
        this.#ends(chat, id, answer === "" ? { failed: "The answer was empty." } : { answer }),
      (error: unknown) => {
        const why = oneLine(error instanceof Error ? error.message : String(error));
        this.#ends(chat, id, { failed: why.slice(0, REASON_CHARS) || "No answer came." });
      },
    );
  }

  /** The chat got its real name after its start: what was asked before goes along. */
  rename(from: string, to: string): void {
    const thread = this.#threads.get(from);
    if (thread === undefined || this.#threads.has(to)) return;
    this.#threads.delete(from);
    this.#named.set(from, to);
    this.#drafts.set(to, this.draftOf(from));
    this.#drafts.delete(from);
    this.#put(to, thread);
  }

  /** What the bottom row says while the panel is closed; undefined when there is no news. */
  badge(chat: string): string | undefined {
    const { isOpen, turns, unread } = this.of(chat);
    if (isOpen) return undefined;
    if (unread > 0) return `btw · ${unread} unread`;
    return turns.every(isAnswered) ? undefined : "btw · answering…";
  }

  /** Nobody waits for an answer any more. */
  end(): void {
    this.#over.abort();
  }

  /** The person can be in another chat by now, and the one in which it was asked can have got its name. */
  #ends(asked: string, id: number, how: Pick<SideTurn, "answer" | "failed">): void {
    const chat = this.#named.get(asked) ?? asked;
    const thread = this.of(chat);
    const turns = thread.turns.map((turn) => (turn.id === id ? { ...turn, ...how } : turn));
    this.#put(chat, { ...thread, turns, unread: thread.isOpen ? 0 : thread.unread + 1 });
  }

  #put(chat: string, thread: SideThread): void {
    this.#threads.set(chat, thread);
    for (const listener of this.#listeners) listener();
  }
}
