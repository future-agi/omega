// What Home last read (its agents and their input schemas), kept for the page's life: one concern. Home is mounted again
// each time the page comes back to it (Back from a workspace, a link, a hash change). While the page cannot reach omega
// dev nothing can be read, so a Home mounted then shows what it last read instead of a loading state that would never
// end (STUDIO-10X §6.2 "Server stopped": Home keeps its words). What was read belongs to the key the server accepted
// (`epoch`): a restart with a new key may serve another project, so it is not kept across one. Kept per connection, so
// two pages (or two tests) never share it.

import type { StudioEntry, StudioEntrySchemas } from "@omega/studio-protocol/client";
import type { Loaded } from "../app/hooks.js";
import type { StudioConnection } from "../connection/connection.js";

export interface HomeSnapshot {
  readonly entries: readonly StudioEntry[];
  /** The agents' schemas as one read: `ids` names the agents it was read for (one per line); `states`, how each settled. */
  readonly schemas: {
    readonly ids: string;
    readonly list: readonly (StudioEntrySchemas | undefined)[];
    readonly states?: ReadonlyMap<string, Loaded<StudioEntrySchemas>>;
  };
}

const kept = new WeakMap<StudioConnection, { readonly epoch: number; readonly snapshot: HomeSnapshot }>();

/** What Home last read under this accepted key, or undefined. */
export function keptHome(connection: StudioConnection, epoch: number): HomeSnapshot | undefined {
  const held = kept.get(connection);
  return held?.epoch === epoch ? held.snapshot : undefined;
}

export function keepHome(connection: StudioConnection, epoch: number, snapshot: HomeSnapshot): void {
  kept.set(connection, { epoch, snapshot });
}

/** What Home shows: its agents as a load state, and their schemas when read. */
export interface HomeShown {
  readonly entries: Loaded<readonly StudioEntry[]>;
  readonly schemas: HomeSnapshot["schemas"] | undefined;
}

/**
 * What Home shows, pure. What it has just read (agents with their schemas). Else, while the page can reach omega dev, a
 * read that failed says so, and agents read without their schemas (that read failed) show as they are. Else what it last
 * read, while the new read is on its way or cannot be made (omega dev stopped: Home keeps its words). Else it is loading,
 * which Home words by `live`: skeletons and the worker's state while live, and only that it shows again once connected
 * while not.
 */
export function homeShown(input: {
  readonly fresh: HomeSnapshot | undefined;
  readonly entries: Loaded<readonly StudioEntry[]>;
  readonly schemasFailed: boolean;
  readonly memory: HomeSnapshot | undefined;
  readonly live: boolean;
}): HomeShown {
  const { fresh, entries, schemasFailed, memory, live } = input;
  if (fresh !== undefined) return { entries: { state: "ready", value: fresh.entries }, schemas: fresh.schemas };
  if (live && entries.state === "failed") return { entries, schemas: undefined };
  if (live && entries.state === "ready" && schemasFailed) return { entries, schemas: undefined };
  if (memory !== undefined) return { entries: { state: "ready", value: memory.entries }, schemas: memory.schemas };
  return { entries: { state: "loading" }, schemas: undefined };
}
