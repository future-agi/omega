/** The renderer owns exit text; the terminal owner prints it only after Ink has stopped. */
const epilogues = new WeakMap<object, () => string>();

export function registerTuiExitEpilogue(controller: object, read: () => string): () => void {
  epilogues.set(controller, read);
  return () => { if (epilogues.get(controller) === read) epilogues.delete(controller); };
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
