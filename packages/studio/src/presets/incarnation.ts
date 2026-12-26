// A preset created again under a deleted id is another preset: one concern. Each preset has an incarnation id the server
// made when it was created (store.ts), and a run records the one it used (`metadata.studioPreset.incarnation`). Every
// resolver that takes a run's stored preset reference checks it here, so "Run again", a resume, a continue, a fork and an
// experiment do not pick up the configuration of a preset that only has the same id. A run recorded before presets had an
// incarnation has none: it is refused when the preset behind its id was created after the run started, since that
// preset cannot be the one the run used.

import type { JsonObject } from "@omega/core";
import { StudioProtocolError, studioPresetRunOf, type StudioPreset, type StudioPresetRef } from "@omega/studio-protocol";
import { runRow } from "../runs/run-row.js";
import type { StudioServerState } from "../routes/route.js";

/** A stored preset reference: the run's `studioPreset` (or a request's `preset`) and, for a run, when it started. */
export interface StudioStoredPresetRef {
  readonly id: string;
  readonly incarnation?: string;
  /** When the run that holds the reference was created; used only when it recorded no incarnation. */
  readonly runCreatedAt?: string;
}

/** True when `preset` is the preset the reference was made with. */
export function presetIncarnationMatches(ref: StudioStoredPresetRef, preset: Pick<StudioPreset, "incarnation" | "createdAt">): boolean {
  if (ref.incarnation !== undefined) return ref.incarnation === preset.incarnation;
  return ref.runCreatedAt === undefined || preset.createdAt <= ref.runCreatedAt;
}

/** The fixed refusal: no field of either preset is in it. */
export function presetReplacedError(ref: StudioStoredPresetRef): StudioProtocolError {
  const why = ref.incarnation === undefined
    ? "the preset with that id was created after this run started, so it is not the one the run used"
    : "the preset with that id is not the one the run used";
  return new StudioProtocolError("preset_replaced",
    `This run's preset was deleted and created again under the same id: ${why}. Start a new run with the preset you want`, 409);
}

/** Throws 409 `preset_replaced` when a preset now has the reference's id and is not the one the reference was made with. */
export function assertPresetIncarnation(state: StudioServerState, ref: StudioStoredPresetRef): void {
  const preset = state.devStore.presets.get(ref.id);
  if (preset !== undefined && !presetIncarnationMatches(ref, preset)) throw presetReplacedError(ref);
}

/** The preset a run recorded in its metadata, as a stored reference; undefined for a run of the entry as written. */
export function storedPresetRefOf(metadata: JsonObject | undefined, runCreatedAt: string | undefined): StudioStoredPresetRef | undefined {
  const ran = studioPresetRunOf(metadata);
  if (ran === undefined) return undefined;
  return { id: ran.id, ...(ran.incarnation === undefined ? {} : { incarnation: ran.incarnation }), ...(runCreatedAt === undefined ? {} : { runCreatedAt }) };
}

/** Checks a run's own stored preset reference (an action on an existing run: resume, continue). */
export async function assertRunPresetCurrent(state: StudioServerState, runId: string): Promise<void> {
  const stored = await runRow(state.devStore.runStore.index, runId);
  if (stored === undefined) return;
  const ref = storedPresetRefOf(stored.input.metadata, stored.createdAt);
  if (ref !== undefined) assertPresetIncarnation(state, ref);
}

/**
 * An experiment's pinned reference, checked before each row. A reference that carries an incarnation is checked by the
 * resolver; one recorded before incarnations has none, so it follows the legacy rule: refused when the preset behind its
 * id was created after the experiment began, since that preset cannot be the one the experiment pinned.
 */
export function assertExperimentPresetCurrent(state: StudioServerState, ref: StudioPresetRef, experimentCreatedAt: string): void {
  if (ref.incarnation !== undefined) return;
  assertPresetIncarnation(state, { id: ref.id, runCreatedAt: experimentCreatedAt });
}

/**
 * Pins a preset reference at create: resolves the preset now and returns its id, the version (the one named, else the
 * active one) and its incarnation, so a later use of the reference refuses a preset created again under the same id.
 * 404 `preset_not_found` for an unknown preset or version.
 */
export function pinPresetRef(state: StudioServerState, ref: { readonly id: string; readonly version?: number }): Required<StudioPresetRef> {
  const preset = state.devStore.presets.get(ref.id);
  if (preset === undefined) throw new StudioProtocolError("preset_not_found", `No preset has the id ${JSON.stringify(ref.id)}`, 404, { presetId: ref.id });
  const version = ref.version ?? preset.activeVersion;
  if (!preset.versions.some((item) => item.version === version)) {
    throw new StudioProtocolError("preset_not_found", `Preset ${preset.id} has no version ${version} (it has 1 to ${preset.latestVersion})`, 404, { presetId: preset.id, version });
  }
  return { id: preset.id, version, incarnation: preset.incarnation };
}
