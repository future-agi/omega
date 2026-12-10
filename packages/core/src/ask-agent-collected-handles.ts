import type { AskAgentHandleStore } from "./ask-agent-handle-store.js";

// Discovery of uncollected asks is process-local, even for a store shared across processes.
export const collectedByStore = new WeakMap<AskAgentHandleStore, Set<string>>();

/** Marks an ended result as collected and reports whether this was the first collection. */
export function noteCollected(store: AskAgentHandleStore, askId: string): boolean {
  let collected = collectedByStore.get(store);
  if (collected === undefined) { collected = new Set(); collectedByStore.set(store, collected); }
  if (collected.has(askId)) return false;
  collected.add(askId);
  return true;
}