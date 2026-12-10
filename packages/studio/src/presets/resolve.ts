// Which preset a run uses and what it gives the run: one concern. A request's `preset` names one (its
// active version unless it pins another); null runs the entry as written; absent uses the entry's default
// preset, if it has one; the entry's own id, when no preset has it, is its implicit assistant (as written).
// The version is checked against the entry as it is now (code may have changed since it was saved), and the
// run is started with `metadata.studioPreset` (id, name, version and what it changes per agent), the preset's
// context as `metadata.context`, node values as `metadata.configurable` and the preset's own metadata as plain keys.
// The request's own metadata keys win; `studioPreset` is the server's alone, and so is `configurable` on an
// entry that declares node fields (the run would apply the preset's agent settings while saying the request's).
// So is an experiment's `studioExperiment`: the experiment runner adds it to a request after this.

import type { JsonObject } from "@omega/core";
import {
  StudioProtocolError, STUDIO_CONFIGURABLE_METADATA_KEY, STUDIO_CONTEXT_METADATA_KEY, STUDIO_PRESET_METADATA_KEY,
  STUDIO_EXPERIMENT_METADATA_KEY, STUDIO_RECURSION_LIMIT_METADATA_KEY, checkStudioBridgeConfigurable, checkStudioBridgeRecursionLimit,
  checkStudioBridgeRunOptions, STUDIO_DURABILITY_METADATA_KEY, STUDIO_STREAM_MODES_METADATA_KEY,
  type StudioEntryRunRequest, type StudioPreset, type StudioPresetRunMetadata, type StudioPresetVersion
} from "@omega/studio-protocol";
import type { StudioServerState } from "../routes/route.js";
import { withStudioRunModel } from "../threads/run-model.js";
import { studioPresetOptions } from "./options.js";
import { presetIncarnationMatches, presetReplacedError } from "./incarnation.js";
import { checkStudioContext, studioPresetPlan } from "./plan.js";
import { studioPresetReadable, type StudioPresetDecision } from "./decision.js";

/**
 * The run request as it starts: the preset resolved into its metadata, `preset` itself gone. `scope`: the caller's, under omega serve.
 * `decisions`: the serve front's read decision on the one preset the run uses (presets/decision.ts). Under omega serve a start without
 * one, or whose preset is not the decided one, is refused; a preset the caller may not read is unusable, as a missing id is, so a
 * run's views never hand it back. Outside omega serve there are none.
 */
export function withStudioPreset(
  state: StudioServerState, entryId: string, request: StudioEntryRunRequest, threadModel?: string | null, scope?: Readonly<Record<string, string>>,
  decisions?: readonly StudioPresetDecision[]
): StudioEntryRunRequest {
  const { preset: ref, ...rest } = request;
  const metadata: JsonObject = rest.metadata ?? {};
  if (Object.hasOwn(metadata, STUDIO_PRESET_METADATA_KEY)) {
    throw new StudioProtocolError("invalid_run", `metadata.${STUDIO_PRESET_METADATA_KEY} is written by the server; name a preset with \`preset\``, 400,
      { field: `metadata.${STUDIO_PRESET_METADATA_KEY}`, reserved: true });
  }
  // An experiment's tag says which experiment row a run is; only the experiment runner writes it (after this).
  if (Object.hasOwn(metadata, STUDIO_EXPERIMENT_METADATA_KEY)) {
    throw new StudioProtocolError("invalid_run", `metadata.${STUDIO_EXPERIMENT_METADATA_KEY} is written by the server; start an experiment instead`, 400,
      { field: `metadata.${STUDIO_EXPERIMENT_METADATA_KEY}`, reserved: true });
  }
  const entry = state.entries.get(entryId);
  const contextSchema = entry?.presetDeclarations?.contextSchema;
  const bridge = entry?.kind === "bridge";
  const configurableCapable = bridge && entry?.framework === "langgraph";
  // A LangGraph bridge entry takes context with or without a declared schema (no schema: configurable's limits).
  const contextCapable = configurableCapable;
  // A bridge entry that is not LangGraph refuses the limit; any other entry keeps the key as free user metadata.
  if (bridge && Object.hasOwn(metadata, STUDIO_RECURSION_LIMIT_METADATA_KEY)) {
    if (!configurableCapable) {
      throw new StudioProtocolError("invalid_run", "This bridge supports recursionLimit only for LangGraph", 409);
    }
    checkStudioBridgeRecursionLimit(metadata[STUDIO_RECURSION_LIMIT_METADATA_KEY]);
  }
  if (bridge && ((Object.hasOwn(metadata, STUDIO_CONFIGURABLE_METADATA_KEY) && !configurableCapable)
      || (Object.hasOwn(metadata, STUDIO_CONTEXT_METADATA_KEY) && !contextCapable))) {
    throw new StudioProtocolError("invalid_run", "This bridge supports configurable and context only for LangGraph", 409);
  }
  if (configurableCapable && Object.hasOwn(metadata, STUDIO_CONFIGURABLE_METADATA_KEY)) {
    checkStudioBridgeConfigurable(metadata[STUDIO_CONFIGURABLE_METADATA_KEY]);
  }
  for (const key of [STUDIO_DURABILITY_METADATA_KEY, STUDIO_STREAM_MODES_METADATA_KEY]) {
    if (bridge && Object.hasOwn(metadata, key) && !configurableCapable) {
      throw new StudioProtocolError("invalid_run", `metadata.${key} is a LangGraph setting; this bridge entry is not LangGraph`, 409);
    }
  }
  if (configurableCapable) checkStudioBridgeRunOptions(metadata, "$.metadata");
  if (bridge && Object.hasOwn(metadata, STUDIO_CONTEXT_METADATA_KEY)) {
    const context = metadata[STUDIO_CONTEXT_METADATA_KEY];
    if (context === null || typeof context !== "object" || Array.isArray(context)) {
      throw new StudioProtocolError("invalid_context", "$.metadata.context must be an object", 422, { path: "$.metadata.context" });
    }
  }
  if (contextSchema !== undefined && Object.hasOwn(metadata, STUDIO_CONTEXT_METADATA_KEY)) {
    checkStudioContext(metadata[STUDIO_CONTEXT_METADATA_KEY]!, contextSchema, `$.metadata.${STUDIO_CONTEXT_METADATA_KEY}`);
  } else if (contextCapable && Object.hasOwn(metadata, STUDIO_CONTEXT_METADATA_KEY)) {
    checkStudioBridgeConfigurable(metadata[STUDIO_CONTEXT_METADATA_KEY], `$.metadata.${STUDIO_CONTEXT_METADATA_KEY}`);
    if (Object.keys(metadata[STUDIO_CONTEXT_METADATA_KEY]).some((key) => key.startsWith("langgraph_auth_"))) {
      throw new StudioProtocolError("invalid_context", `$.metadata.${STUDIO_CONTEXT_METADATA_KEY} must be a JSON object of at most 64 KiB with paired Unicode surrogates and without reserved keys`, 422, { path: `$.metadata.${STUDIO_CONTEXT_METADATA_KEY}` });
    }
  }
  if (Object.keys(entry?.presetDeclarations?.configurable ?? {}).length > 0 && Object.hasOwn(metadata, STUDIO_CONFIGURABLE_METADATA_KEY)) {
    throw new StudioProtocolError("invalid_run",
      `metadata.${STUDIO_CONFIGURABLE_METADATA_KEY} is written by the server on entry ${entryId}, which declares node fields; `
        + "set them in a preset and name it with `preset`",
      400, { field: `metadata.${STUDIO_CONFIGURABLE_METADATA_KEY}`, reserved: true });
  }
  // The implicit assistant (LangGraph's assistant_id == graph_id): naming the entry's own id, with no
  // version pinned, runs the entry as written. A preset can never take the id (create refuses it), and one stored
  // under it before that rule does not shadow it.
  const implicit = ref != null && ref.id === entryId && ref.version === undefined;
  // Under a scope (omega serve) a preset is usable only when stamped into it: the entry's default only if it is covered
  // (else the run has no preset), and a named one answers as a missing id does, so nothing says another scope's exists.
  const fallback = state.devStore.presets.defaultOf(entryId);
  // The one preset this run would use, decided by the serve front before it reached Studio: refused when it is not that one.
  const candidate = ref === undefined ? fallback : implicit ? null : ref?.id ?? null;
  const readable = studioPresetReadable(state.identity?.mode === "serve", decisions, candidate);
  const usable = (id: string) => state.devStore.presets.covered(id, scope) && readable;
  const presetId = ref === undefined ? (fallback !== null && usable(fallback) ? fallback : null) : candidate;
  if (bridge && presetId !== null && !configurableCapable) {
    throw new StudioProtocolError("invalid_run", "Configure this agent in its own process, not with a run preset", 409);
  }
  if (presetId === null || entry?.body === undefined) return withStudioRunModel(state, entryId, rest, threadModel);
  if (!usable(presetId)) {
    throw new StudioProtocolError("preset_not_found", `No preset has the id ${JSON.stringify(presetId)}`, 404, { presetId });
  }
  const preset = presetOf(state, presetId, entryId);
  // A reference that carries the incarnation it was made with (a rerun's, an experiment's) is for that preset only.
  if (ref?.incarnation !== undefined && !presetIncarnationMatches({ id: presetId, incarnation: ref.incarnation }, preset)) {
    throw presetReplacedError({ id: presetId, incarnation: ref.incarnation });
  }
  const version = versionOf(preset, ref?.version ?? preset.activeVersion);
  let plan;
  try { plan = studioPresetPlan(version.config, studioPresetOptions(entry, entry.body), entry.body); }
  catch (error) {
    if (!(error instanceof StudioProtocolError)) throw error;
    throw new StudioProtocolError(error.code, `Preset ${JSON.stringify(preset.name)} v${version.version} no longer fits entry ${entryId}: ${error.message}`,
      error.status, { ...(error.details ?? {}), presetId: preset.id, version: version.version });
  }
  const run: StudioPresetRunMetadata = { id: preset.id, name: preset.name, version: version.version, incarnation: preset.incarnation, agents: plan.agents };
  return withStudioRunModel(state, entryId, {
    ...rest,
    metadata: {
      // The preset's own metadata (never a server-written key: refused on create), under everything else.
      ...preset.metadata,
      ...(plan.context === undefined ? {} : { [STUDIO_CONTEXT_METADATA_KEY]: plan.context }),
      ...(Object.keys(plan.configurable).length === 0 ? {} : { [STUDIO_CONFIGURABLE_METADATA_KEY]: plan.configurable as JsonObject }),
      ...(plan.recursionLimit === undefined ? {} : { [STUDIO_RECURSION_LIMIT_METADATA_KEY]: plan.recursionLimit }),
      ...(plan.durability === undefined ? {} : { [STUDIO_DURABILITY_METADATA_KEY]: plan.durability }),
      ...(plan.streamModes === undefined ? {} : { [STUDIO_STREAM_MODES_METADATA_KEY]: [...plan.streamModes] }),
      ...metadata,
      [STUDIO_PRESET_METADATA_KEY]: run as unknown as JsonObject
    }
  }, threadModel);
}

/**
 * A preset of `entryId`: 404 when there is none with the id; 409 preset_moved when it was moved from `entryId` to another
 * entry (a version of it recorded `entryId`, so a run of that entry used it); 400 when it belongs to another entry.
 */
export function presetOf(state: StudioServerState, presetId: string, entryId?: string): StudioPreset {
  const preset = state.devStore.presets.get(presetId);
  if (preset === undefined) throw new StudioProtocolError("preset_not_found", `No preset has the id ${JSON.stringify(presetId)}`, 404, { presetId });
  if (entryId !== undefined && preset.entryId !== entryId && preset.versions.some((version) => version.entryId === entryId)) {
    throw new StudioProtocolError("preset_moved",
      `Preset ${presetId} was moved from entry ${entryId} to entry ${preset.entryId}: use it with ${preset.entryId}, or move it back to ${entryId} first`, 409,
      { presetId, entryId: preset.entryId, requestedEntryId: entryId });
  }
  if (entryId !== undefined && preset.entryId !== entryId) {
    throw new StudioProtocolError("invalid_request", `Preset ${presetId} is a preset of entry ${preset.entryId}, not ${entryId}`, 400,
      { presetId, entryId: preset.entryId });
  }
  return preset;
}

export function versionOf(preset: StudioPreset, version: number): StudioPresetVersion {
  const found = preset.versions.find((item) => item.version === version);
  if (found === undefined) {
    throw new StudioProtocolError("preset_not_found", `Preset ${preset.id} has no version ${version} (it has 1 to ${preset.latestVersion})`, 404,
      { presetId: preset.id, version });
  }
  return found;
}
