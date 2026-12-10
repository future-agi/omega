// Whether the entry a decision belongs to is a LangGraph bridge: one concern. The server treats a wait as the graph's own
// only when its entry is a LangGraph bridge AND its key is a LangGraph pause's (studio interrupts/langgraph-pause.ts
// isLangGraphPauseOf); the screens that show decisions say which entry they are, here, and the cards read it.
// Undefined (no screen said, or its read of the entry has not landed) leaves the key alone to decide, as before.

import { createContext, useContext } from "react";

const LangGraphEntryContext = createContext<boolean | undefined>(undefined);

/** Provided by an entry's screen: true for a LangGraph bridge entry, false for any other, undefined while unknown. */
export const LangGraphEntryScope = LangGraphEntryContext.Provider;

/** What the nearest screen said about its entry. */
export function useLangGraphEntry(): boolean | undefined {
  return useContext(LangGraphEntryContext);
}

/** An entry as `GET /studio/v1/entries/{id}` reports it is a LangGraph bridge: its own `kind` and `framework` fields. */
export function isLangGraphEntry(entry: unknown): boolean {
  const own = (key: string): unknown => typeof entry === "object" && entry !== null && Object.hasOwn(entry, key) ? (entry as Record<string, unknown>)[key] : undefined;
  return own("kind") === "bridge" && own("framework") === "langgraph";
}
