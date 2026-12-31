// The project the page shows, for what this browser keeps per project (the model chosen for an agent). Several projects take turns on one
// address, omega dev's own port, and their agents often have the same name: a choice made in one, a paid model for example, must never reach
// another. The project is its name and the place of its store, as the server's info gives them; the connection sets it (connection.ts).
// A store that is in memory alone has no place, so nothing tells its project from another one of that name: a choice then holds on this page
// only, and until the server answers anew. Before the first info nothing is kept either.
import type { StudioInfo } from "@omega/studio-protocol/client";

export interface ProjectScope {
  /** A part of a key. */
  readonly id: string;
  /** Whether the browser may keep something under it. */
  readonly kept: boolean;
}

let active: ProjectScope = { id: "", kept: false };
let opened = 0;
const listeners = new Set<() => void>();

export const activeProject = (): ProjectScope => active;

/** `again`: the server was away or refused the key before this answer, so it can be another project's now. */
export function setActiveProject(info: StudioInfo, again: boolean): void {
  if (again) opened += 1;
  const name = info.project?.name ?? "",
    location = info.store?.location;
  const kept = typeof location === "string" && location !== "";
  const id = encodeURIComponent(JSON.stringify(kept ? [name, location] : [name, null, opened]));
  if (id === active.id && kept === active.kept) return;
  active = { id, kept };
  for (const listener of [...listeners]) listener();
}

export function onProjectChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
