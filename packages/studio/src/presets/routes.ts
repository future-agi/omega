// `/studio/v1` run presets: an entry's presets (with what they can set), a search and a count across entries, a new
// preset, the entry's default, one preset, its partial update, its next version, activation (rollback), the diff between two versions,
// and deletion. A version may also rename, describe or move the preset. Every configuration is checked against the entry before it is stored (422 with the path); versions
// are never changed once written; nothing here touches a graph or a source file.

import { createId } from "@omega/core";
import {
  diffStudioPresetConfigs, invalidPreset, mergeStudioPresetConfig, parseStudioPresetActivate, parseStudioPresetConfig, parseStudioPresetCreate, parseStudioPresetDefault, parseStudioPresetSearch, parseStudioPresetUpdate,
  parseStudioPresetVersionParam, parseStudioPresetVersionRequest, stableJson, StudioProtocolError, STUDIO_PRESETS_PROTOCOL, STUDIO_PRESET_NOT_FOUND_MESSAGE,
  type StudioPreset, type StudioPresetCatalog, type StudioPresetConfig, type StudioPresetDefaultAnswer, type StudioPresetCount, type StudioPresetDeleted, type StudioPresetDiff, type StudioPresetSearchResult
} from "@omega/studio-protocol";
import { decodePathSegment, drainRequest, parseJsonBody, readBody } from "../http/body.js";
import type { StudioEntryBody, StudioProjectEntry } from "../project/types.js";
import { presetThreadIds, removeThreads } from "../routes/threads.js";
import { studioReceiptActor } from "../receipts/receipt-actor.js";
import { loadedEntryFromRoute } from "../routes/entry-lookup.js";
import type { StudioRoute, StudioRouteContext, StudioServerState } from "../routes/route.js";
import { studioThreadScope, studioThreadStamp } from "../threads/thread-stamp.js";
import { studioPresetOptions } from "./options.js";
import { studioPresetPlan } from "./plan.js";
import { presetOf, versionOf } from "./resolve.js";
import { UNCHANGED_UPDATES } from "./unchanged-updates.js";
import { isServerOwnedMetadataKey } from "../threads/server-owned-metadata.js";

const presetIdOf = (context: StudioRouteContext) => decodePathSegment(context.params.presetId ?? "", "preset id");
const now = () => new Date().toISOString();

async function bodyOf(context: StudioRouteContext): Promise<unknown> {
  return parseJsonBody(await readBody(context.req, context.state.maxBodyBytes));
}

/** `scope` (omega serve, a scoped caller): only presets stamped into it, and a default that is not one of them is not named. */
export function presetCatalog(state: StudioServerState, entry: StudioProjectEntry, body: StudioEntryBody, scope?: Readonly<Record<string, string>>): StudioPresetCatalog {
  const defaultId = state.devStore.presets.defaultOf(entry.id);
  return {
    protocol: STUDIO_PRESETS_PROTOCOL, entryId: entry.id, defaultPresetId: defaultId !== null && state.devStore.presets.covered(defaultId, scope) ? defaultId : null,
    presets: state.devStore.presets.list(entry.id, scope), options: studioPresetOptions(entry, body)
  };
}

/** The one refusal of a default change by a scoped caller: the entry's default is a single row every scope resolves. */
function refuseScopedDefault(): never {
  throw new StudioProtocolError("invalid_request", "A scoped caller cannot change the entry's default assistant.", 403);
}

/**
 * A preset by id for this caller: under a scope, one stamped into it. Another scope's preset and an unstamped one answer
 * exactly as a missing one does, so nothing says it exists.
 */
function scopedPreset(context: StudioRouteContext, presetId: string): StudioPreset {
  const scope = studioThreadScope(context);
  if (!context.state.devStore.presets.covered(presetId, scope)) {
    throw new StudioProtocolError("preset_not_found", `No preset has the id ${JSON.stringify(presetId)}`, 404, { presetId });
  }
  return presetOf(context.state, presetId);
}

/** The loaded entry a preset belongs to: 409 when it failed to load or is no longer in the project. */
function presetEntry(state: StudioServerState, entryId: string): { readonly entry: StudioProjectEntry; readonly body: StudioEntryBody } {
  const entry = state.entries.get(entryId);
  if (entry?.body === undefined) {
    const why = entry === undefined ? "is no longer in this project" : `failed to load: ${entry.loadError?.message ?? "unknown error"}`;
    throw new StudioProtocolError("entry_unavailable", `Entry ${JSON.stringify(entryId)} ${why}`, 409, { entryId });
  }
  return { entry, body: entry.body };
}

async function createPreset(context: StudioRouteContext): Promise<void> {
  const { entry, body } = loadedEntryFromRoute(context);
  const request = parseStudioPresetCreate(await bodyOf(context));
  // Refused before anything is written when the front's stamp header cannot be validated.
  const stamp = studioThreadStamp(context);
  if (request.default === true && (stamp !== undefined || Object.keys(studioThreadScope(context) ?? {}).length > 0)) refuseScopedDefault();
  // ifExists do_nothing on a preset this entry already holds answers with it unchanged, before the new config is validated (a retry after the entry changed is not a 422).
  const held = request.id !== undefined && request.ifExists === "do_nothing" ? context.state.devStore.presets.get(request.id) : undefined;
  if (held?.entryId === entry.id && context.state.devStore.presets.covered(held.id, studioThreadScope(context))) return replyExistingPreset(context, held, stamp);
  studioPresetPlan(request.config, studioPresetOptions(entry, body), body);
  // An entry id is that entry's implicit assistant (LangGraph's assistant_id == graph_id): read-only, never shadowed or broken by a preset.
  if (request.id !== undefined && context.state.entries.has(request.id)) {
    throw presetExists(`The id ${JSON.stringify(request.id)} is an entry id, the entry's own implicit assistant: choose another id`);
  }
  const { preset, created } = context.state.devStore.presets.createIfAbsent({
    id: request.id ?? createId("preset"), entryId: entry.id, name: (request.name ?? entry.id).trim(), description: request.description ?? null,
    config: request.config, note: request.note ?? null, makeDefault: request.default === true, at: now(), stamp,
    ...(request.metadata === undefined ? {} : { metadata: request.metadata }), ...(request.tags === undefined ? {} : { tags: request.tags })
  });
  const location = { location: `/studio/v1/presets/${encodeURIComponent(preset.id)}` };
  if (created) return context.reply.json(201, preset, location);
  // A caller-chosen id that is taken: the existing preset (unchanged) for `do_nothing` on the same entry, else 409.
  if (request.ifExists === "do_nothing" && preset.entryId === entry.id && context.state.devStore.presets.covered(preset.id, studioThreadScope(context))) return replyExistingPreset(context, preset, stamp);
  throw presetExists("A preset already has this id");
}

/** The fixed 409 for a taken id: no preset fields, no presetId or entryId (what a caller may not read is never confirmed or shown). */
function presetExists(message: string): StudioProtocolError {
  return new StudioProtocolError("preset_exists", message, 409, { field: "id" });
}

/**
 * The ONE place `ifExists: "do_nothing"` answers with a preset that already exists (both the first lookup and the create
 * race). Under `omega dev` and under `omega serve` without authorization functions there is one caller, so it is the
 * preset unchanged (200). Under `omega serve` with authorization functions the request passed only `assistants:create`, and a
 * preset carries no per-user owner stamp to prove the caller made it, so it is the fixed 409 with no preset fields: a
 * create-only caller never receives another caller's configuration, metadata or tags. A caller whose own create stamp (the
 * front's decision, never the body) matches the stamp the preset carries is the proof: it gets the preset unchanged, and any
 * other stamp, an unstamped preset or one under another entry still gets the 409.
 */
function replyExistingPreset(context: StudioRouteContext, preset: StudioPreset, stamp?: Readonly<Record<string, string>>): void {
  const { identity } = context.state;
  if (identity.mode === "serve" && identity.authHandlers === true && !(stamp !== undefined && Object.keys(stamp).length > 0 && context.state.devStore.presets.covered(preset.id, stamp))) throw presetExists("A preset already has this id");
  context.reply.json(200, preset, { location: `/studio/v1/presets/${encodeURIComponent(preset.id)}` });
}

/**
 * `POST /studio/v1/entries/{entryId}/presets/default`: the answer carries the entry, the preset and its active version and carries no
 * configuration. A preset that does not exist and a preset of another entry answer one 404 (fixed message, no details); the
 * serve front forwards its decision on the preset, and a caller who may not read or update it gets the same answer (targetDecided).
 */
async function setDefault(context: StudioRouteContext): Promise<void> {
  const { entry } = loadedEntryFromRoute(context);
  const { presetId } = parseStudioPresetDefault(await bodyOf(context));
  if (Object.keys(studioThreadScope(context) ?? {}).length > 0) refuseScopedDefault();
  // The one lookup is a single row read for a known and an unknown id alike. A caller the front decided may not read and update
  // the preset gets the answer an unknown id gets, from this same line.
  const onEntry = presetId === null ? undefined : context.state.devStore.presets.entryOf(presetId) === entry.id, decided = targetDecided(context);
  if (presetId !== null && !(onEntry === true && decided)) {
    throw new StudioProtocolError("preset_not_found", STUDIO_PRESET_NOT_FOUND_MESSAGE, 404);
  }
  context.state.devStore.presets.setDefault(entry.id, presetId);
  const preset = presetId === null ? undefined : context.state.devStore.presets.get(presetId);
  const answer: StudioPresetDefaultAnswer = { entryId: entry.id, presetId, version: preset?.activeVersion ?? null };
  context.reply.json(200, answer);
}

/** Under omega serve the front forwards its read and update decisions on the target preset as `x-omega-preset-target` (1: allowed, 0: refused); without the header no policy decided. */
function targetDecided({ req }: Pick<StudioRouteContext, "req">): boolean {
  const raw = req.rawHeaders ?? [];
  for (let index = 0; index < raw.length; index += 2) if (raw[index]!.toLowerCase() === "x-omega-preset-target" && raw[index + 1] !== "1") return false;
  return true;
}

/**
 * Under omega serve, a request that moves a preset (`to` is not its entry now, `from`) is refused unless the front
 * decided that move: `x-omega-preset-move` names the entry whose create decision it asked (empty: none). The preset may
 * have moved between that decision and this answer, so the move is checked against the preset as it is here.
 */
function assertMoveDecided({ req, state }: Pick<StudioRouteContext, "req" | "state">, presetId: string, from: string, to: string): void {
  if (state.identity.mode !== "serve" || from === to) return;
  const raw = req.rawHeaders ?? [];
  const values: string[] = [];
  for (let index = 0; index < raw.length; index += 2) if (raw[index]!.toLowerCase() === "x-omega-preset-move") values.push(raw[index + 1]!);
  if (values.length === 0) return; // the front asks no decision without an auth policy
  if (values.length === 1 && values[0] === to) return;
  throw new StudioProtocolError("preset_moved", `Preset ${presetId} is on entry ${from} now, so this request would move it to ${to}: send it again`, 409,
    { presetId, entryId: from, requestedEntryId: to });
}

async function addVersion(context: StudioRouteContext): Promise<void> {
  const presetId = presetIdOf(context);
  scopedPreset(context, presetId); // an unknown id (or another scope's) answers 404 before its body is looked at
  const request = parseStudioPresetVersionRequest(await bodyOf(context));
  // Read again after the body: another write may have landed while it arrived. Nothing below awaits.
  const preset = presetOf(context.state, presetId);
  const own = (key: keyof typeof request) => Object.hasOwn(request, key);
  const entryId = own("entryId") ? request.entryId! : preset.entryId;
  // An entry the caller names must exist (404); the preset's own entry, gone or failed to load, stays a 409 as before.
  if (own("entryId") && !context.state.entries.has(entryId)) {
    throw new StudioProtocolError("entry_not_found", `No entry has the id ${JSON.stringify(entryId)}`, 404, { entryId });
  }
  const { entry, body } = presetEntry(context.state, entryId);
  assertMoveDecided(context, preset.id, preset.entryId, entryId);
  const latest = versionOf(preset, preset.latestVersion);
  // Without config the latest version's is kept; context and metadata set that configuration's own.
  const config: StudioPresetConfig = {
    ...(own("config") ? request.config : latest.config),
    ...(own("context") ? { context: request.context } : {}),
    ...(own("metadata") ? { metadata: request.metadata } : {})
  };
  studioPresetPlan(config, studioPresetOptions(entry, body), body);
  const owner = {
    name: own("name") ? request.name!.trim() : preset.name,
    description: own("description") ? request.description ?? null : preset.description,
    entryId
  };
  if (stableJson(latest.config) === stableJson(config) && owner.name === preset.name && owner.description === preset.description
    && owner.entryId === preset.entryId) {
    throw invalidPreset("$.config", `nothing changed: it is the same as v${latest.version}`);
  }
  const next = context.state.devStore.presets.addVersion(preset.id, config, request.note ?? null, now(), owner);
  if (next === undefined) throw new StudioProtocolError("preset_not_found", `No preset has the id ${JSON.stringify(preset.id)}`, 404, { presetId: preset.id });
  context.reply.json(201, next, { location: `/studio/v1/presets/${encodeURIComponent(next.id)}` });
}

/**
 * `PATCH /studio/v1/presets/{presetId}`: LangGraph's assistant update. The merged config (see mergeStudioPresetConfig)
 * is checked like a new version and becomes version latest+1 only when it differs from the active one; name and
 * description are fields of the preset row and make no version. A patch that changes nothing is 200 and writes nothing.
 */
async function updatePreset(context: StudioRouteContext): Promise<void> {
  const presetId = presetIdOf(context);
  scopedPreset(context, presetId); // an unknown id (or another scope's) answers 404 before its body is looked at
  const request = parseStudioPresetUpdate(await bodyOf(context));
  // Read again after the body: the preset must still exist. The merge itself is computed inside the store write from the stored
  // active version (store.update's mergeConfig), so it builds on what is stored at that moment, not on what was read here: a patch,
  // a new version or a rollback that lands first (in this process or another sharing the store) is merged into and kept.
  const preset = presetOf(context.state, presetId);
  const touchesConfig = request.config !== undefined || request.metadata !== undefined;
  const name = request.name === undefined ? undefined : request.name.trim();
  const row = {
    ...(name !== undefined && name !== preset.name ? { name } : {}),
    ...(request.description !== undefined && request.description !== preset.description ? { description: request.description } : {})
  };
  // Keys the server owns (threads/server-owned-metadata.ts) are not a caller's to set: the update leaves them as stored.
  const metadata = request.metadata === undefined ? undefined : Object.fromEntries(Object.entries(request.metadata).filter(([key]) => !isServerOwnedMetadataKey(key)));
  const mergeConfig = !touchesConfig ? undefined : (active: StudioPresetConfig): StudioPresetConfig | undefined => {
    const merged = mergeStudioPresetConfig(active, { ...(request.config === undefined ? {} : { config: request.config }), ...(metadata === undefined ? {} : { metadata }) });
    const { entry, body } = presetEntry(context.state, preset.entryId);
    parseStudioPresetConfig(merged);
    studioPresetPlan(merged, studioPresetOptions(entry, body), body);
    return merged;
  };
  if (mergeConfig === undefined && Object.keys(row).length === 0) { UNCHANGED_UPDATES.add(preset); context.reply.json(200, preset); return; }
  const updated = context.state.devStore.presets.update(preset.id, { ...row, ...(mergeConfig === undefined ? {} : { mergeConfig }), note: request.note ?? null }, now());
  if (updated === undefined) throw new StudioProtocolError("preset_not_found", `No preset has the id ${JSON.stringify(preset.id)}`, 404, { presetId: preset.id });
  // A patch that changed nothing is 200 and wrote nothing: no version, no new update time, and no receipt.
  if (updated.latestVersion === preset.latestVersion && updated.activeVersion === preset.activeVersion && updated.updatedAt === preset.updatedAt) UNCHANGED_UPDATES.add(updated);
  context.reply.json(200, updated);
}

async function activate(context: StudioRouteContext): Promise<void> {
  const preset = scopedPreset(context, presetIdOf(context));
  const { version } = parseStudioPresetActivate(await bodyOf(context));
  versionOf(preset, version);
  // A version that recorded another entry moves the preset back there: that entry must be in the project and loaded.
  const owner = context.state.devStore.presets.versionOwner(preset.id, version);
  if (owner !== undefined && owner.entryId !== preset.entryId) {
    presetEntry(context.state, owner.entryId);
    assertMoveDecided(context, preset.id, preset.entryId, owner.entryId);
  }
  context.state.devStore.presets.activate(preset.id, version, now());
  context.reply.json(200, presetOf(context.state, preset.id));
}

function diff(context: StudioRouteContext): void {
  const params = context.url.searchParams;
  const unknown = [...params.keys()].filter((key) => key !== "from" && key !== "to");
  if (unknown.length > 0) throw new StudioProtocolError("invalid_request", `diff takes only from and to, not ${unknown.join(", ")}`, 400);
  const from = parseStudioPresetVersionParam(params.get("from"), "from");
  const to = parseStudioPresetVersionParam(params.get("to"), "to");
  const preset = scopedPreset(context, presetIdOf(context));
  const result: StudioPresetDiff = {
    protocol: STUDIO_PRESETS_PROTOCOL, presetId: preset.id, from, to,
    changes: diffStudioPresetConfigs(versionOf(preset, from).config, versionOf(preset, to).config)
  };
  context.reply.json(200, result);
}

/** `deleteThreads` is the only key `DELETE /presets/{id}` takes, and only `true` or `false`; anything else is a 400. */
function deleteThreadsOf(context: StudioRouteContext): boolean {
  const params = context.url.searchParams;
  const unknown = [...params.keys()].filter((key) => key !== "deleteThreads");
  if (unknown.length > 0) throw new StudioProtocolError("invalid_request", `deletePreset takes only deleteThreads, not ${unknown.join(", ")}`, 400);
  const values = params.getAll("deleteThreads");
  if (values.length === 0) return false;
  if (values.length > 1 || (values[0] !== "true" && values[0] !== "false"))
    throw new StudioProtocolError("invalid_request", "deleteThreads is true or false", 400, { parameter: "deleteThreads" });
  return values[0] === "true";
}

async function deletePreset(context: StudioRouteContext): Promise<void> {
  const deleteThreads = deleteThreadsOf(context);
  await drainRequest(context.req);
  const presetId = presetIdOf(context);
  const preset = scopedPreset(context, presetId);
  // The entry's default is shared by every scope: a scoped caller cannot clear it by deleting the preset it names.
  if (Object.keys(studioThreadScope(context) ?? {}).length > 0 && context.state.devStore.presets.defaultOf(preset.entryId) === presetId) refuseScopedDefault();
  let threads: StudioPresetDeleted["threads"];
  if (deleteThreads) {
    const { state } = context;
    // The serve front authorizes each thread itself and calls Studio without the flag; reaching here with handlers set fails closed.
    if (state.identity.mode === "serve" && state.identity.authHandlers)
      throw new StudioProtocolError("forbidden", "Deleting a preset's threads is authorized per thread by the serve front.", 403);
    presetOf(state, presetId);
    const actor = studioReceiptActor(context);
    threads = await removeThreads(state, presetThreadIds(state, studioThreadScope(context), presetId), studioThreadScope(context), async (removed) => {
      await state.controls.receipts.append({ action: "thread.delete", operationId: "deleteThread",
        summary: `Deleted the conversation and ${removed.deletedRunIds.length} ${removed.deletedRunIds.length === 1 ? "turn" : "turns"}`,
        threadId: removed.threadId, actor, detail: { deletedRunIds: [...removed.deletedRunIds], keptRunIds: [...removed.keptRunIds], presetId } });
    });
  }
  const deleted = context.state.devStore.presets.delete(presetId);
  if (deleted === undefined) throw new StudioProtocolError("preset_not_found", `No preset has the id ${JSON.stringify(presetId)}`, 404, { presetId });
  const result: StudioPresetDeleted = { presetId, entryId: deleted.entryId, deletedVersions: deleted.versions, wasDefault: deleted.wasDefault, ...(threads === undefined ? {} : { threads }) };
  context.reply.json(200, result);
}

async function searchPresets(context: StudioRouteContext): Promise<void> {
  const query = parseStudioPresetSearch(await bodyOf(context));
  const matching = context.state.devStore.presets.search(query, studioThreadScope(context));
  const result: StudioPresetSearchResult = { presets: matching.slice(query.offset, query.offset + query.limit), total: matching.length };
  context.reply.json(200, result);
}

async function countPresets(context: StudioRouteContext): Promise<void> {
  const result: StudioPresetCount = { count: context.state.devStore.presets.search(parseStudioPresetSearch(await bodyOf(context), true), studioThreadScope(context)).length };
  context.reply.json(200, result);
}

export const presetRoutes: readonly StudioRoute[] = [
  {
    method: "GET", path: "/studio/v1/entries/{entryId}/presets", group: "api", operationId: "listPresets",
    handle: (context) => { const { entry, body } = loadedEntryFromRoute(context); context.reply.json(200, presetCatalog(context.state, entry, body, studioThreadScope(context))); }
  },
  { method: "POST", path: "/studio/v1/entries/{entryId}/presets", group: "api", operationId: "createPreset", handle: createPreset },
  { method: "POST", path: "/studio/v1/entries/{entryId}/presets/default", group: "api", operationId: "setDefaultPreset", handle: setDefault },
  { method: "POST", path: "/studio/v1/presets/search", group: "api", operationId: "searchPresets", handle: searchPresets },
  { method: "POST", path: "/studio/v1/presets/count", group: "api", operationId: "countPresets", handle: countPresets },
  {
    method: "GET", path: "/studio/v1/presets/{presetId}", group: "api", operationId: "getPreset",
    handle: (context) => context.reply.json(200, scopedPreset(context, presetIdOf(context)))
  },
  { method: "PATCH", path: "/studio/v1/presets/{presetId}", group: "api", operationId: "updatePreset", handle: updatePreset },
  { method: "DELETE", path: "/studio/v1/presets/{presetId}", group: "api", operationId: "deletePreset", handle: deletePreset },
  { method: "POST", path: "/studio/v1/presets/{presetId}/versions", group: "api", operationId: "createPresetVersion", handle: addVersion },
  { method: "POST", path: "/studio/v1/presets/{presetId}/activate", group: "api", operationId: "activatePresetVersion", handle: activate },
  { method: "GET", path: "/studio/v1/presets/{presetId}/diff", group: "api", operationId: "diffPresetVersions", handle: diff }
];
