import type { TuiTurnQueue } from "./turn-queue.js";
import type { ChatTuiController } from "./types.js";

/** The renderer owns exit text; the terminal owner prints it only after Ink has stopped. */
const epilogues = new WeakMap<object, (save: TuiExitSave) => string>();

/** What became of the conversation: it is in the session store, writing it failed or did not end in time, or it has no turn yet. */
export type TuiExitSave = "saved" | "failed" | "no-turn";

export function registerTuiExitEpilogue(controller: object, read: (save: TuiExitSave) => string): () => void {
  epilogues.set(controller, read);
  return () => {
    if (epilogues.get(controller) === read) epilogues.delete(controller);
  };
}

const lastWords = new WeakMap<object, () => string>();

/** What a full-screen chat leaves in the shell above the closing text: the terminal takes its screen away with everything on it. */
export function registerTuiLastWords(controller: object, take: () => string): () => void {
  lastWords.set(controller, take);
  return () => {
    if (lastWords.get(controller) === take) lastWords.delete(controller);
  };
}

export function readTuiExitEpilogue(controller: object, save: TuiExitSave = "saved"): string {
  return epilogues.get(controller)?.(save) ?? "";
}

/**
 * Print the exit text once it is known whether the conversation was saved. The texts are read while the renderer still
 * runs (`read`), the terminal is given back, and only then does the last write end (`print`). `flush` is for a process
 * that ends first: what is not known to be saved is not called saved.
 */
export function createTuiExitText(
  controller: object & Pick<ChatTuiController, "savedOnExit">,
  write: (text: string) => void,
): { readonly read: () => void; readonly print: () => void; readonly flush: () => void } {
  let texts: Readonly<Record<TuiExitSave, string>> | undefined;
  let known: TuiExitSave = "failed";
  let words = "";
  const show = (save: TuiExitSave): void => {
    const text = words + (texts?.[save] ?? "");
    words = "";
    texts = undefined;
    if (text.length > 0) write(text);
  };
  return {
    read: () => {
      try { words = lastWords.get(controller)?.() ?? ""; } catch { words = ""; } // leaving comes first
      texts = {
        saved: readTuiExitEpilogue(controller, "saved"),
        failed: readTuiExitEpilogue(controller, "failed"),
        "no-turn": readTuiExitEpilogue(controller, "no-turn"),
      };
    },
    print: () => {
      if (controller.savedOnExit === undefined) return show("saved");
      const save = controller.savedOnExit();
      if (save === undefined) return show("no-turn");
      if (save.now) known = "saved";
      void save.done.then((saved) => show(saved ? "saved" : "failed"));
    },
    flush: () => show(known),
  };
}

/** Leaving is what these ask for, so one that still waits is not missed. */
const LEAVES = /^\/(?:exit|quit)\b/iu;

/**
 * Commands that still wait when the chat ends. They are not saved with the session, because one can carry a key, so the
 * exit text says how many did not run. It never shows their text: that would put the same key on the screen. A permission
 * choice made while the chat started is no command to send again.
 */
export function waitingCommandsNotRun(
  queue: Pick<TuiTurnQueue, "snapshot" | "commandOf" | "isChoice">,
): readonly string[] {
  const count = queue
    .snapshot()
    .items.filter(
      (item) =>
        queue.commandOf(item.id) !== undefined &&
        !queue.isChoice(item.id) &&
        !LEAVES.test(item.input),
    ).length;
  return notSent(count, count === 1 ? "command was not run" : "commands were not run");
}

/** The same for the first screen, which ends before there is a session: its waiting messages are not saved either. */
export function waitingInputNotSent(texts: readonly string[]): readonly string[] {
  const waiting = texts.filter((text) => !LEAVES.test(text));
  const commands = waiting.filter((text) => /^[/!]/u.test(text)).length;
  if (commands === waiting.length)
    return notSent(commands, commands === 1 ? "command was not run" : "commands were not run");
  if (commands > 0) return notSent(waiting.length, "messages and commands were not sent");
  return notSent(
    waiting.length,
    waiting.length === 1 ? "message was not sent" : "messages were not sent",
  );
}

function notSent(count: number, what: string): readonly string[] {
  if (count === 0) return [];
  const them = count === 1 ? "it" : "them";
  return [`${count} waiting ${what}. Send ${them} again if you still want ${them}.\n`];
}
