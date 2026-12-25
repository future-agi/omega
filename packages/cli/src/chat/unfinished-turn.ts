/**
 * Saves a turn while it runs. A chat whose process ends in the middle of one (a crash, a closed terminal, a machine that
 * restarts) had saved nothing of it, not even the question, however many tools had run. The save at the end of the turn
 * takes the place of this one.
 */
import type { Message, ToolResult } from "@omega/core";
import { turnWork } from "./turn-checkpoint.js";

/** Calls that come close together are saved once. */
const FIRST_WAIT_MS = 500;
/** A long chat takes long to write: it is then written less often, so that the writes take a twentieth of the time. */
const REST_PER_WRITE = 20;

export interface UnfinishedTurn {
  /** Something ran or began to run: saves it in a moment. The calls are read then, not now. */
  note(
    read: () => {
      readonly calls: Parameters<typeof turnWork>[1];
      readonly results: readonly ToolResult[];
    },
  ): void;
  /** The turn has ended. Resolves when no write of it is on its way any more. */
  end(): Promise<void>;
}

/** `save` writes the chat as it stands with `row` behind the question; a failed write is left to the save at the end. */
export function createUnfinishedTurn(save: (row: Message) => Promise<unknown>): UnfinishedTurn {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let writing: Promise<void> = Promise.resolve();
  let again = false;
  let busy = false;
  let lastMs = 0;
  let read: Parameters<UnfinishedTurn["note"]>[0] | undefined;
  const plan = (): void => {
    timer = setTimeout(write, Math.max(FIRST_WAIT_MS, lastMs * REST_PER_WRITE));
    timer.unref?.();
  };
  const write = (): void => {
    timer = undefined;
    const now = read?.();
    if (now === undefined) return;
    const started = Date.now();
    const work = turnWork("[the chat ended before this turn did]", now.calls, now.results);
    if (work === undefined) return;
    busy = true;
    writing = save({ role: "assistant", content: work })
      .then(
        () => undefined,
        () => undefined,
      )
      .then(() => {
        busy = false;
        lastMs = Date.now() - started;
        if (again && read !== undefined) plan();
        again = false;
      });
  };
  return {
    note(next) {
      read = next;
      if (busy) again = true;
      else if (timer === undefined) plan();
    },
    end() {
      read = undefined;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      return writing;
    },
  };
}
