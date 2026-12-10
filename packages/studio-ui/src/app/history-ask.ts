// Opening a chat's checkpoint History from another view, one concern: the chat's ⋯ menu and a Runs row's menu ask for it
// on a chat (at one of its turns), then go to that chat's map; the map's page opens History once it shows that turn (on
// arrival, or at once when it already shows it), and only once.

const EVENT = "omega-studio:history-ask";
let asked: { readonly threadId: string; readonly runId: string | undefined } | undefined;

/** Asks the page that shows chat `threadId` (at turn `runId`, when given), now or next, to open its History. */
export function askHistory(threadId: string, runId?: string): void {
  asked = { threadId, runId };
  if (typeof window !== "undefined") window.dispatchEvent(new Event(EVENT));
}

/** Whether History was asked for on chat `threadId` (at turn `runId`); true only once per ask. */
export function takeHistoryAsk(threadId: string | undefined, runId?: string): boolean {
  if (asked === undefined || threadId === undefined || asked.threadId !== threadId) return false;
  if (asked.runId !== undefined && runId !== undefined && asked.runId !== runId) return false;
  asked = undefined;
  return true;
}

/** Calls `listener` on every ask. Returns the unsubscribe. */
export function onHistoryAsk(listener: () => void): () => void {
  window.addEventListener(EVENT, listener);
  return () => window.removeEventListener(EVENT, listener);
}
