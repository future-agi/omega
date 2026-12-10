/** The renderer owns exit text; the terminal owner prints it only after Ink has stopped. */
const epilogues = new WeakMap<object, () => string>();

export function registerTuiExitEpilogue(controller: object, read: () => string): () => void {
  epilogues.set(controller, read);
  return () => { if (epilogues.get(controller) === read) epilogues.delete(controller); };
}

export function readTuiExitEpilogue(controller: object): string {
  return epilogues.get(controller)?.() ?? "";
}
