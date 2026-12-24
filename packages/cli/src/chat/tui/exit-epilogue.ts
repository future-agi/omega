/** Exit text read while the renderer is still mounted. */
export interface TuiExitEpilogue {
  /** Printed as soon as the terminal is restored. */
  readonly text: string;
  /** Printed once shutdown has drained the session's writes (the save claim depends on them). */
  readonly afterShutdown?: () => string;
}

/** The renderer owns exit text; the terminal owner prints it only after Ink has stopped. */
const epilogues = new WeakMap<object, () => TuiExitEpilogue>();

export function registerTuiExitEpilogue(controller: object, read: () => TuiExitEpilogue): () => void {
  epilogues.set(controller, read);
  return () => { if (epilogues.get(controller) === read) epilogues.delete(controller); };
}

export function readTuiExitEpilogue(controller: object): TuiExitEpilogue {
  return epilogues.get(controller)?.() ?? { text: "" };
}
