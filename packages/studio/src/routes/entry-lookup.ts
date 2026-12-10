// Finding the entry a `/studio/v1/entries/{entryId}` route names, and refusing one that failed to load.

import { StudioProtocolError } from "@omega/studio-protocol";
import { decodePathSegment } from "../http/body.js";
import type { StudioEntryBody, StudioProjectEntry } from "../project/types.js";
import type { StudioRouteContext } from "./route.js";

export function entryFromRoute(context: StudioRouteContext): StudioProjectEntry {
  const id = decodePathSegment(context.params.entryId ?? "", "entry id");
  const entry = context.state.entries.get(id);
  if (entry === undefined) throw new StudioProtocolError("entry_not_found", `No entry has the id ${JSON.stringify(id)}`, 404, { entryId: id });
  return entry;
}

/** The entry's declaration; a 409 that carries the load error when it has none. */
export function loadedEntryFromRoute(context: StudioRouteContext): { readonly entry: StudioProjectEntry; readonly body: StudioEntryBody } {
  return loadedEntry(entryFromRoute(context));
}

/** The entry with its declaration; a 409 that carries the load error when it has none. */
export function loadedEntry(entry: StudioProjectEntry): { readonly entry: StudioProjectEntry; readonly body: StudioEntryBody } {
  if (entry.body === undefined) {
    const reason = entry.loadError?.message ?? "unknown error";
    throw new StudioProtocolError("entry_unavailable", `Entry ${JSON.stringify(entry.id)} failed to load: ${reason}`, 409, {
      entryId: entry.id, loadError: { ...(entry.loadError ?? { code: "module_failed", message: "unknown error", hint: null }) }
    });
  }
  return { entry, body: entry.body };
}
