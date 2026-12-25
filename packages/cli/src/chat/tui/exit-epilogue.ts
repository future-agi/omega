import type { TuiTurnQueue } from "./turn-queue.js";

/** The renderer owns exit text; the terminal owner prints it only after Ink has stopped. */
const epilogues = new WeakMap<object, () => string>();

export function registerTuiExitEpilogue(controller: object, read: () => string): () => void {
  epilogues.set(controller, read);
  return () => {
    if (epilogues.get(controller) === read) epilogues.delete(controller);
  };
}

/**
 * The lines printed on exit. They say what is saved, so they wait while `saveIsOpen`: a save that still runs, or a failed
 * one that the close tries again. A process that ends before that prints what is known then.
 */
export function createTuiExitLines(
  controller: object,
  write: (text: string) => void,
  saveIsOpen: () => boolean,
): { readonly hold: () => string; readonly printSettled: () => void; readonly print: () => void } {
  let read: (() => string) | undefined;
  let first = "";
  const print = (): void => {
    const text = read?.() || first;
    read = undefined;
    first = "";
    if (text.length > 0) write(text);
  };
  return {
    /** Before the renderer stops, which takes the epilogue back. Once it has, the lines held before stay. */
    hold: () => {
      read = epilogues.get(controller) ?? read;
      first = read?.() || first;
      return first;
    },
    printSettled: () => {
      if (!saveIsOpen()) print();
    },
    print,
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
