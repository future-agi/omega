/**
 * Saves a turn while it runs. A chat whose process ends in the middle of one (a crash, a closed terminal, a machine that
 * restarts) had saved nothing of it, not even the question, however many tools had run. The save at the end of the turn
 * takes the place of this one.
 */
import type { Message } from "@omega/core";
import { ownField } from "../own-fields.js";
import { createRunningSteps } from "./running-steps.js";
import { endedTurnRow, type EndedTurnSteps } from "./turn-checkpoint.js";
import { LAST_STEPS_CAN_BE_MISSING } from "./turn-work.js";
import { TURN_LOST } from "./turn-work-done.js";

/** Calls that come close together are saved once. */
const FIRST_WAIT_MS = 500;
/** A long chat takes long to write: it is then written less often, so that the writes take a twentieth of the time. */
const REST_PER_WRITE = 20;

export interface UnfinishedTurn {
  /** Something ran or began to run: saves it in a moment. The calls are read then, not now. */
  note(read: () => EndedTurnSteps): void;
  /** The turn has ended. Resolves when no write of it is on its way any more. */
  end(): Promise<void>;
  /** The chat is being deleted: nothing of this turn stays beside it. */
  wipe(): void;
}

/** Said once in a turn whose steps cannot be written. */
export const STEPS_NOT_KEPT =
  "The steps of this message cannot be written beside the chat: the disk is full, or its folder is not writable. Omega works on. If it is cut off now, the chat knows only the newest steps.";

/**
 * `save` writes the chat as it stands with `row` behind the question; a failed write is left to the save at the end. `folder` is
 * where the steps stand meanwhile (running-steps.ts); `sayNotKept` tells the person when they cannot.
 */
export function createUnfinishedTurn(
  save: (row: Message) => Promise<unknown>,
  folder: () => string | undefined = () => undefined,
  sayNotKept: () => void = () => undefined,
): UnfinishedTurn {
  let steps = createRunningSteps(folder);
  let isSaid = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let later: ReturnType<typeof setTimeout> | undefined;
  let writing: Promise<void> = Promise.resolve();
  let again = false;
  let busy = false;
  /** What the last look at the steps took, and the last write of the whole chat; when that one had ended. */
  let stepsMs = 0;
  let saveMs = 0;
  let savedAt = 0;
  let read: Parameters<UnfinishedTurn["note"]>[0] | undefined;
  const plan = (): void => {
    timer = setTimeout(write, Math.max(FIRST_WAIT_MS, stepsMs * REST_PER_WRITE));
    timer.unref?.();
  };
  const stopWaiting = (): void => {
    for (const waiting of [timer, later]) if (waiting !== undefined) clearTimeout(waiting);
    timer = undefined;
    later = undefined;
  };
  const write = (): void => {
    stopWaiting();
    const now = read?.();
    if (now === undefined) return;
    const started = Date.now();
    const row = endedTurnRow(TURN_LOST, now, { note: LAST_STEPS_CAN_BE_MISSING });
    if (row === undefined) return;
    const own = steps;
    const kept = own.keep(row);
    stepsMs = Date.now() - started;
    if (!own.isDue()) return;
    // Only the whole chat rests: the steps stand in their files already.
    const begun = Date.now();
    const rest = savedAt + saveMs * REST_PER_WRITE - begun;
    if (busy) again = true;
    else if (rest > 0) {
      later = setTimeout(write, rest);
      later.unref?.();
    }
    if (busy || rest > 0) return;
    busy = true;
    writing = save(kept)
      .then(
        (saved) => {
          if (isWritten(saved)) own.isSaved();
          if (isOfDeletedChat(saved)) own.wipe();
          if (own !== steps || !own.hasFailed() || isSaid) return;
          isSaid = true;
          sayNotKept();
        },
        () => undefined,
      )
      .then(() => {
        busy = false;
        savedAt = Date.now();
        saveMs = savedAt - begun;
        if (again && read !== undefined && timer === undefined) plan();
        again = false;
      });
  };
  return {
    note(next) {
      read = next;
      if (timer === undefined) plan();
    },
    end() {
      read = undefined;
      stopWaiting();
      steps = createRunningSteps(folder);
      isSaid = false;
      return writing;
    },
    wipe: () => steps.wipe(),
  };
}

/** The store can be busy, or the disk full: a save does not throw then, it says so, and the next step tries again. */
const isWritten = (saved: unknown): boolean =>
  typeof saved !== "object" || saved === null || ownField(saved, "saved") !== false;

/** What a save says when another window has deleted the chat (session-controls.ts). */
const isOfDeletedChat = (saved: unknown): boolean =>
  typeof saved === "object" && saved !== null && ownField(saved, "isDeleted") === true;
