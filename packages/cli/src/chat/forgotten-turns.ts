/**
 * A fact can also stand in an earlier request, such as "please remember that ...": turns that did work are given to later chats
 * as earlier work (trajectdb-bridge.ts). An erase keeps those turns out of every chat from then on. The file of past turns keeps
 * their text, and an undo lets them count again.
 */
import type { MemoryStore } from "@omega/core";
import { unfilteredChatMemory } from "./chat-user-memory.js";
import type { NamesTurn } from "./deleted-chat-turns.js";
import type { TrajectDbBridge } from "./trajectdb-bridge.js";

/** What a window has of its turns beside the memory. */
interface TurnsBeside {
  bridge?: Pick<TrajectDbBridge, "forgetTurns" | "recallTurnsAgain">;
  /** Empties what the window itself remembers of its turns. */
  readonly ofWindow: (() => void)[];
  /** Something was erased, and no turn has begun since. */
  isNew: boolean;
}

const byMemory = new WeakMap<MemoryStore, TurnsBeside>();

function beside(memory: MemoryStore): TurnsBeside {
  const whole = unfilteredChatMemory(memory);
  const turns = byMemory.get(whole) ?? { ofWindow: [], isNew: false };
  byMemory.set(whole, turns);
  return turns;
}

/** The past turns that go with `memory`: an erase there reaches them too. */
export function pastTurnsGoWith(memory: MemoryStore, bridge: TrajectDbBridge): void {
  beside(memory).bridge = bridge;
}

/** `forget` empties what this window remembers of its turns. It does not say which of them had a fact, so all of it goes. */
export function windowTurnsGoWith(memory: MemoryStore, forget: () => void): void {
  beside(memory).ofWindow.push(forget);
}

/** How many turns that `is` names a chat can still be given. */
export function turnsStillGiven(memory: MemoryStore, is: NamesTurn): number {
  return beside(memory).bridge?.forgetTurns?.(is, { look: true }).length ?? 0;
}

export interface TurnsKeptOut {
  readonly ids: readonly string[];
  /** Why some of them are still given to chats. */
  readonly failed?: string;
}

/** Keeps the turns that `is` names out of every chat. */
export function keepTurnsOut(memory: MemoryStore, is: NamesTurn): TurnsKeptOut {
  const turns = beside(memory);
  const { bridge, ofWindow } = turns;
  for (const forget of ofWindow) forget();
  turns.isNew = true;
  try {
    return { ids: bridge?.forgetTurns?.(is) ?? [] };
  } catch (error) {
    return { ids: [], failed: error instanceof Error ? error.message : String(error) };
  }
}

/** A turn or a command begins: the one before can have been the request to forget something, and the window remembers it by now. */
export function turnBeginsAfterForget(memory: MemoryStore): void {
  const turns = beside(memory);
  if (turns.isNew) for (const forget of turns.ofWindow) forget();
  turns.isNew = false;
}

/** Lets the turns `ids` count again. Throws when the file cannot be changed. */
export function giveTurnsAgain(memory: MemoryStore, ids: readonly string[]): void {
  beside(memory).bridge?.recallTurnsAgain?.(ids);
}

/** What a person reads of these turns, before and after. */
export const pastTurnsWords = (count: number): string =>
  `${count === 1 ? "an earlier request of yours" : `${count} earlier requests of yours`} with it (given to no chat from now on; the file of past turns keeps ${count === 1 ? "its" : "their"} text)`;

/** The same after an undo. */
export const pastTurnsBackWords = (count: number): string =>
  `${count === 1 ? "an earlier request of yours" : `${count} earlier requests of yours`} with it (chats can be given ${count === 1 ? "it" : "them"} again)`;
