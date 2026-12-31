/**
 * A fact can also stand in an earlier request, such as "please remember that ...": turns that did work are given to later chats
 * as earlier work (trajectdb-bridge.ts). `/forget` takes those turns out of their files (past-turns-erasure.ts). The window keeps
 * them for as long as it is open, so that an undo can put them back. The model's own `forget` tool leaves the files as they are and
 * only keeps the turns out of every chat, and so does `/forget` with a turn of another folder.
 */
import type { MemoryStore } from "@omega/core";
import { ownField } from "../own-fields.js";
import { unfilteredChatMemory } from "./chat-user-memory.js";
import type { NamesTurn } from "./deleted-chat-turns.js";
import type { PastTurnsErased, PlacesOfTurns, TurnsFound } from "./past-turns-erasure.js";
import type { TrajectDbBridge } from "./trajectdb-bridge.js";
import type { TakenRow } from "./trajectory-erasure.js";

/** Which chats are deleted, also in another window. */
interface Deletions {
  readonly look: () => Promise<void>;
  /** Tells later whether a chat was deleted after this call. */
  readonly since: () => (sessionId: string) => boolean;
}

interface Taken extends TakenRow {
  readonly isDeleted: (sessionId: string) => boolean;
}

/** What a window has of its turns beside the memory. */
interface TurnsBeside {
  bridge?: Pick<TrajectDbBridge, "forgetTurns" | "recallTurnsAgain" | "placesOfTurns">;
  deletions?: Deletions | undefined;
  /** The rows that an undo can put back. They are nowhere else. */
  taken: readonly Taken[];
  /** Empties what the window itself remembers of its turns. */
  readonly ofWindow: (() => void)[];
  /** Something was erased, and no turn has begun since. */
  isNew: boolean;
}

const byMemory = new WeakMap<MemoryStore, TurnsBeside>();

function beside(memory: MemoryStore): TurnsBeside {
  const whole = unfilteredChatMemory(memory);
  const turns = byMemory.get(whole) ?? { taken: [], ofWindow: [], isNew: false };
  byMemory.set(whole, turns);
  return turns;
}

/** The past turns that go with `memory`: an erase there reaches them too. */
export function pastTurnsGoWith(
  memory: MemoryStore,
  bridge: TrajectDbBridge,
  deletions?: Deletions,
): void {
  const turns = beside(memory);
  turns.bridge = bridge;
  turns.deletions = deletions;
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
  emptyWindow(turns);
  try {
    return { ids: turns.bridge?.forgetTurns?.(is) ?? [] };
  } catch (error) {
    return { ids: [], failed: error instanceof Error ? error.message : String(error) };
  }
}

function emptyWindow(turns: TurnsBeside): void {
  for (const forget of turns.ofWindow) forget();
  turns.isNew = true;
}

/** The project folder and the environment of the chat, where its past turns say so. */
export function placesBeside(memory: MemoryStore): PlacesOfTurns | undefined {
  return beside(memory).bridge?.placesOfTurns?.();
}

/** What {@link eraseTurns} would do. */
export async function turnsToErase(memory: MemoryStore, is: NamesTurn): Promise<TurnsFound> {
  const places = placesBeside(memory);
  if (places === undefined) return { goes: 0, stays: turnsStillGiven(memory, is) };
  return (await import("./past-turns-erasure.js")).lookForPastTurns(places, is);
}

/** What `/forget` did with the turns, and `ids`, those that an undo gives back. */
export interface TurnsErased extends Omit<PastTurnsErased, "taken" | "fields"> {
  readonly ids: readonly string[];
}

/** Takes the turns that `is` names out of their files. `facts` are the erased texts. */
export async function eraseTurns(
  memory: MemoryStore,
  is: NamesTurn,
  facts: readonly string[],
): Promise<TurnsErased> {
  const turns = beside(memory),
    places = placesBeside(memory);
  if (places === undefined) {
    const { ids, failed } = keepTurnsOut(memory, is),
      left = turnsStillGiven(memory, is),
      { eraseSocietyRuns, omegaHomeResiduals } = await import("./omega-home-residuals.js"),
      _society = eraseSocietyRuns({ env: process.env, facts }),
      residuals = omegaHomeResiduals({ env: process.env, facts });
    return {
      ...{
        ids,
        keptOut: ids,
        erased: 0,
        left,
        lines:
          residuals.length === 0
            ? []
            : [`Not erased here: ${residuals.join(", ")} still contains the erased words`],
        isClean: left === 0 && residuals.length === 0,
      },
      ...(failed === undefined ? {} : { failed }),
    };
  }
  const { erasePastTurns } = await import("./past-turns-erasure.js");
  const { eraseSocietyRuns, omegaHomeResiduals } = await import("./omega-home-residuals.js");
  emptyWindow(turns);
  const isDeleted = turns.deletions?.since() ?? (() => false);
  const { taken, fields: _, ...done } = erasePastTurns(places, is, facts);
  eraseSocietyRuns({ env: places.env, facts });
  const residuals = omegaHomeResiduals({
    ...(places.workspaceRoot === undefined ? {} : { workspaceRoot: places.workspaceRoot }),
    env: places.env,
    facts,
  });
  turns.taken = [...turns.taken, ...taken.map((row) => ({ ...row, isDeleted }))];
  return {
    ...done,
    lines: [
      ...done.lines,
      ...(residuals.length === 0
        ? []
        : [`Not erased here: ${residuals.join(", ")} still contains the erased words`]),
    ],
    isClean: done.isClean && residuals.length === 0,
    ids: [...new Set([...taken.map(({ id }) => id), ...done.keptOut])],
  };
}

/** A turn or a command begins: the one before can have been the request to forget something, and the window remembers it by now. */
export function turnBeginsAfterForget(memory: MemoryStore): void {
  const turns = beside(memory);
  if (turns.isNew) for (const forget of turns.ofWindow) forget();
  turns.isNew = false;
}

/** Lets the turns `ids` count again. Throws when the file cannot be changed. A turn of a chat that was deleted since stays away. */
export async function giveTurnsAgain(memory: MemoryStore, ids: readonly string[]): Promise<void> {
  const turns = beside(memory),
    asked = new Set(ids),
    rows = turns.taken.filter(({ id }) => asked.has(id));
  turns.bridge?.recallTurnsAgain?.(ids);
  const places = placesBeside(memory);
  if (rows.length === 0 || places === undefined) return;
  const [{ putRowsBack }, { defaultTrajectDbStorePath }] = await Promise.all([
    import("./deleted-chat-turns.js"),
    import("./trajectdb-bridge.js"),
  ]);
  await turns.deletions?.look();
  const back = rows.filter((row) => !row.isDeleted(sessionOf(row)));
  for (const file of new Set(back.map((row) => row.file)))
    putRowsBack(
      file,
      back.filter((row) => row.file === file),
      defaultTrajectDbStorePath(places.env),
    );
  turns.taken = turns.taken.filter(({ id }) => !asked.has(id));
}

function sessionOf({ line }: TakenRow): string {
  return String(ownField(JSON.parse(line) as Record<string, unknown>, "sessionId"));
}

const requestsOf = (count: number): string =>
  count === 1 ? "an earlier request of yours" : `${count} earlier requests of yours`;

/** What a person reads of turns that go, before and after. */
export const erasedTurnsWords = (count: number): string =>
  `${requestsOf(count)} with it (${count === 1 ? "its record goes" : "their records go"} from the file of past turns, too)`;

/** The same of turns that stay in their file. */
export const pastTurnsWords = (count: number): string =>
  `${requestsOf(count)} with it (given to no chat from now on; the file of past turns keeps ${count === 1 ? "its" : "their"} text)`;

/** The same of turns that could not be taken out. */
export const turnsLeftWords = (count: number): string =>
  `${requestsOf(count)} with it, in the file of past turns`;

/** The same after an undo. */
export const pastTurnsBackWords = (count: number): string =>
  `${requestsOf(count)} with it (chats can be given ${count === 1 ? "it" : "them"} again)`;
