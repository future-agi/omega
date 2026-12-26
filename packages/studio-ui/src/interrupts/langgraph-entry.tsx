// Whether the entry a decision belongs to is a LangGraph bridge: one concern. The server treats a wait as the graph's own
// only when its entry is a LangGraph bridge AND its key is a LangGraph pause's (studio interrupts/langgraph-pause.ts
// isLangGraphPauseOf); the screens that show decisions say which entry they are, here, and the cards read it.
// Undefined (no screen said, or its read of the entry has not landed) leaves the key alone to decide, as before.

import { createContext, useContext } from "react";
import type { StudioEntrySchemas } from "@omega/studio-protocol/client";

const LangGraphEntryContext = createContext<boolean | undefined>(undefined);
const StateNamesContext = createContext<readonly string[] | undefined>(undefined);

/** Provided by an entry's screen: true for a LangGraph bridge entry, false for any other, undefined while unknown. */
export const LangGraphEntryScope = LangGraphEntryContext.Provider;

/** What the nearest screen said about its entry. */
export function useLangGraphEntry(): boolean | undefined {
  return useContext(LangGraphEntryContext);
}

/** Provided by a LangGraph entry's screen: the names of the graph's state, the only ones its bridge takes in a Command's update. */
export const StateNamesScope = StateNamesContext.Provider;

/** The names the nearest screen gave; undefined where they are not known, and then nothing is held against them. */
export function useStateNames(): readonly string[] | undefined {
  return useContext(StateNamesContext);
}

/** The names of a LangGraph entry's state, from its schemas (`GET /studio/v1/entries/{id}/schemas`). */
export function stateNamesOf(schemas: Pick<StudioEntrySchemas, "state"> | undefined): readonly string[] | undefined {
  const state = schemas?.state;
  if (state === null || state === undefined || state.source !== "langgraph" || !Object.hasOwn(state.schema, "properties")) return undefined;
  const { properties } = state.schema;
  return typeof properties === "object" && properties !== null && !Array.isArray(properties) ? Object.keys(properties) : undefined;
}

/** An entry as `GET /studio/v1/entries/{id}` reports it is a LangGraph bridge: its own `kind` and `framework` fields. */
export function isLangGraphEntry(entry: unknown): boolean {
  const own = (key: string): unknown => typeof entry === "object" && entry !== null && Object.hasOwn(entry, key) ? (entry as Record<string, unknown>)[key] : undefined;
  return own("kind") === "bridge" && own("framework") === "langgraph";
}
