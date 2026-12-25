/** The model calls that wait on a local server right now, and what the server does meanwhile, for the busy line. */
const waits = new Set<{ readonly model: string; readonly doing: string }>();

/** Note that a call to `model` waits; the returned function ends the note. */
export function noteLocalModelWait(model: string, doing: string): () => void {
  const wait = { model, doing };
  waits.add(wait);
  return () => void waits.delete(wait);
}

/** What the local server of `model` does while a call waits on it. */
export function localModelWait(model: string): string | undefined {
  for (const wait of waits) {
    if (wait.model === model) return wait.doing;
  }
  return undefined;
}
