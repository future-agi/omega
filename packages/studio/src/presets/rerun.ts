// What "Run again" (runs/retry.ts) repeats of a run's preset: one concern. A run that used a preset repeats
// under the same preset version, named by id and version as a request names it; a run of the entry as written
// repeats as written (preset null), whatever the entry's default is now. The metadata the server wrote for the
// run (`studioPreset`, `configurable` on an entry that declares node fields, an experiment's `studioExperiment`, the entry's team `studioTeam`)
// is not the run's own: it is left out, and the new run's start writes the preset's again (a request carrying
// it is refused). The repeat is not a row of the experiment its run was; on a chat thread it is another reply
// to the same message, as a chat retry is.

import type { JsonObject } from "@omega/core";
import {
  STUDIO_CONFIGURABLE_METADATA_KEY, STUDIO_EXPERIMENT_METADATA_KEY, STUDIO_PRESET_METADATA_KEY, STUDIO_TEAM_METADATA_KEY, studioPresetRunOf, type StudioPresetRef
} from "@omega/studio-protocol";
import type { StudioServerState } from "../routes/route.js";

export interface StudioRerunPreset {
  /** The run's metadata without the keys the server wrote; undefined when it had none. */
  readonly metadata: JsonObject | undefined;
  readonly preset: StudioPresetRef | null;
}

export function studioRerunPreset(state: StudioServerState, entryId: string, metadata: JsonObject | undefined): StudioRerunPreset {
  const ran = studioPresetRunOf(metadata);
  const declaresNodeFields = Object.keys(state.entries.get(entryId)?.presetDeclarations?.configurable ?? {}).length > 0;
  const written = new Set([STUDIO_PRESET_METADATA_KEY, STUDIO_EXPERIMENT_METADATA_KEY, STUDIO_TEAM_METADATA_KEY, ...(declaresNodeFields ? [STUDIO_CONFIGURABLE_METADATA_KEY] : [])]);
  const kept = metadata === undefined ? undefined : Object.fromEntries(Object.entries(metadata).filter(([key]) => !written.has(key))) as JsonObject;
  return { metadata: kept, preset: ran === undefined ? null : { id: ran.id, version: ran.version, ...(ran.incarnation === undefined ? {} : { incarnation: ran.incarnation }) } };
}
