// An entry's run presets on the page: one concern. Every view of one entry (the run bar, Chat, the node
// gear, the presets sheet) shares one catalog and one choice through a small store: the choice is the
// preset the next run or message uses (null: the entry as written), remembered per entry in this browser;
// until one is chosen, the entry's default preset is. A write resolves only once the catalog has been read
// again for every view, so whatever follows it (choosing the new preset, the gear's next save) sees it.
// Reads are numbered: an answer to an older read never replaces a newer one's.

import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { StudioClient, StudioPreset, StudioPresetCatalog, StudioPresetRef } from "@omega/studio-protocol/client";
import type { StudioConnection } from "../connection/connection.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { recordRefusal } from "../connection/refusals-seen.js";
import { onDeletedPreset } from "./deleted-preset.js";
import { splitCatalog, type HiddenPreset } from "./preset-reduced.js";

interface EntryPresets {
  readonly catalog: StudioPresetCatalog | undefined;
  /** Presets the caller may see by name only (omega serve, no assistants:read): not in `catalog`, never chosen or edited. */
  readonly hidden: readonly HiddenPreset[];
  readonly problem: string | undefined;
  /** The reason the server gave for each action it refused this caller (by action: "default", "create", "edit", "delete"). */
  readonly refused: Readonly<Record<string, string>>;
  /** Bumped by every write and reload; views read the catalog again when it moves. */
  readonly reads: number;
}

const CHOICE_KEY = (entryId: string) => `omega-studio-preset:${entryId}`;
const state = new Map<string, EntryPresets>();
/** The choice per entry for this page's life, also when the browser keeps no storage. */
const choices = new Map<string, string>();
/** The version pinned per entry for this page's life: the preset it belongs to and the version. No pin follows the active version. */
const pins = new Map<string, { readonly presetId: string; readonly version: number } | null>();
const listeners = new Set<() => void>();
/** Per entry: the number of the last read started, and of the last read whose answer was kept. */
const started = new Map<string, number>();
const kept = new Map<string, number>();
const NONE_REFUSED: Readonly<Record<string, string>> = Object.freeze({});
const EMPTY: EntryPresets = { catalog: undefined, hidden: [], problem: undefined, refused: NONE_REFUSED, reads: 0 };

function update(entryId: string, next: Partial<EntryPresets>): void {
  state.set(entryId, { ...(state.get(entryId) ?? EMPTY), ...next });
  for (const listener of listeners) listener();
}

/** Reads the entry's catalog; its answer is kept only if no read started after it was kept first. */
async function readCatalog(connection: StudioConnection, entryId: string): Promise<void> {
  const number = (started.get(entryId) ?? 0) + 1;
  started.set(entryId, number);
  try {
    const { catalog, hidden } = splitCatalog(await connection.call((api) => api.presets(entryId)));
    if (number > (kept.get(entryId) ?? 0)) { kept.set(entryId, number); update(entryId, { catalog, hidden, problem: undefined }); }
  } catch (error) {
    if (number > (kept.get(entryId) ?? 0)) update(entryId, { problem: error instanceof Error ? error.message : String(error) });
    throw error;
  }
}

onDeletedPreset((connection, entryId, presetId) => {
  const name = state.get(entryId)?.catalog?.presets.find((preset) => preset.id === presetId)?.name;
  void readCatalog(connection, entryId).catch(() => undefined);
  return name;
});

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export interface PresetControls {
  readonly catalog: StudioPresetCatalog | undefined;
  /** Presets shown by name only to this caller; empty or absent when the caller reads them all. */
  readonly hidden?: readonly HiddenPreset[];
  readonly problem: string | undefined;
  /** What the server refused this caller, by action, with its reason: a refused control stays disabled with the reason. */
  readonly refused?: Readonly<Record<string, string>>;
  /** Records a refusal (a 403) of an action. */
  refuse?(action: string, reason: string): void;
  /** The chosen preset, or null for the entry as written. */
  readonly chosen: StudioPreset | null;
  choose(presetId: string | null): void;
  /** The version the chosen preset is pinned to, or null while the next runs follow its active version. */
  readonly version: number | null;
  /** Set when a pinned version no longer exists and the active version is used instead: one plain line. */
  readonly versionGone: string | undefined;
  /** Pins the chosen preset's version (null: follow the active version). */
  chooseVersion(version: number | null): void;
  /** What a run or message sends: the chosen preset, or null (as written); undefined before the catalog is read. */
  readonly ref: StudioPresetRef | null | undefined;
  /** Runs a write, then reads the catalog again; resolves with the write's result once the catalog is current. */
  write<T>(call: (api: StudioClient) => Promise<T>): Promise<T>;
}

export function usePresets(entryId: string): PresetControls {
  const { connection, epoch, gate } = useConnection();
  const current = useSyncExternalStore(subscribe, () => state.get(entryId) ?? EMPTY);
  const ready = gate.kind === "ready";
  useEffect(() => {
    if (ready) readCatalog(connection, entryId).catch(() => undefined);
  }, [connection, entryId, epoch, ready, current.reads]);
  const catalog = current.catalog?.entryId === entryId ? current.catalog : undefined;
  const chosen = chosenOf(entryId, catalog);
  const refuse = useCallback((action: string, reason: string) => {
    recordRefusal(`assistants:${action}`, reason);
    update(entryId, { refused: { ...(state.get(entryId)?.refused ?? NONE_REFUSED), [action]: reason } });
  }, [entryId]);
  // Choosing a preset ("use this", from the picker, a node's settings or Try this call) follows its active version.
  const choose = useCallback((presetId: string | null) => {
    // A preset the caller sees by name only cannot be run with (the server answers it as unknown): never chosen.
    if (presetId !== null && state.get(entryId)?.hidden.some((item) => item.id === presetId)) return;
    writeChoice(entryId, presetId);
    writePin(entryId, undefined);
    update(entryId, {});
  }, [entryId]);
  const chooseVersion = useCallback((version: number | null) => {
    const preset = chosenOf(entryId, state.get(entryId)?.catalog);
    // Pinning the active version is following it: the next activation moves the runs on, as "(active)" says.
    const follow = version === null || preset === null || version === preset.activeVersion;
    writePin(entryId, follow ? undefined : { presetId: preset.id, version });
    update(entryId, {});
  }, [entryId]);
  const pin = chosen === null ? undefined : pinOf(entryId, chosen);
  const version = pin?.exists === true ? pin.version : null;
  const write = useCallback(async <T,>(call: (api: StudioClient) => Promise<T>): Promise<T> => {
    const before = pinnedVersions(entryId);
    try { return await connection.call(call); } finally {
      // Read again before resolving; if that read fails, every view reads again on its own.
      try { await readCatalog(connection, entryId); }
      catch { update(entryId, { reads: (state.get(entryId)?.reads ?? 0) + 1 }); }
      // A write here that made or activated a version of the pinned preset ("Saved as v4", "Use v2") is what the
      // next runs use: the pin gives way, so runs never keep an older version while the page says the new one is live.
      const after = pinnedVersions(entryId);
      if (before !== undefined && after !== undefined && after.presetId === before.presetId
        && (after.active !== before.active || after.latest !== before.latest)) { writePin(entryId, undefined); update(entryId, {}); }
    }
  }, [connection, entryId]);
  return {
    catalog, hidden: catalog === undefined ? EMPTY.hidden : current.hidden, problem: current.problem, refused: current.refused, refuse, chosen, choose, version, chooseVersion, write,
    versionGone: chosen !== null && pin?.exists === false ? `Version ${pin.version} of ${chosen.name} no longer exists, so the active version is used.` : undefined,
    ref: catalog === undefined ? undefined : chosen === null ? null : version === null ? { id: chosen.id } : { id: chosen.id, version }
  };
}

/** The remembered choice when that preset still exists, else the entry's default (null: as written). */
function chosenOf(entryId: string, catalog: StudioPresetCatalog | undefined): StudioPreset | null {
  if (catalog === undefined) return null;
  const remembered = readChoice(entryId);
  if (remembered === "") return null;
  const id = remembered !== undefined && catalog.presets.some((preset) => preset.id === remembered) ? remembered : catalog.defaultPresetId;
  return catalog.presets.find((preset) => preset.id === id) ?? null;
}

// The choice per entry, in this browser only: a preset id, "" for as written, or nothing (follow the default).
function readChoice(entryId: string): string | undefined {
  const chosen = choices.get(entryId);
  if (chosen !== undefined) return chosen;
  try { return window.localStorage.getItem(CHOICE_KEY(entryId)) ?? undefined; } catch { return undefined; }
}

function writeChoice(entryId: string, presetId: string | null): void {
  choices.set(entryId, presetId ?? "");
  try { window.localStorage.setItem(CHOICE_KEY(entryId), presetId ?? ""); } catch { /* a per-viewer convenience; fine without */ }
}

/** The pinned preset's active and latest versions as the catalog has them now; undefined when nothing is pinned. */
function pinnedVersions(entryId: string): { readonly presetId: string; readonly active: number; readonly latest: number } | undefined {
  const pin = pinFor(entryId);
  const preset = pin === undefined ? undefined : state.get(entryId)?.catalog?.presets.find((item) => item.id === pin.presetId);
  return preset === undefined ? undefined : { presetId: preset.id, active: preset.activeVersion, latest: preset.latestVersion };
}

/** The version pinned for this preset, and whether it still exists; none when nothing is pinned for it. */
function pinOf(entryId: string, preset: StudioPreset): { readonly version: number; readonly exists: boolean } | undefined {
  const pin = pinFor(entryId);
  if (pin === undefined || pin.presetId !== preset.id) return undefined;
  return { version: pin.version, exists: preset.versions.some((item) => item.version === pin.version) };
}

/**
 * The entry's pin, read one way everywhere: what this page set wins, a cleared pin (null) included, so a cleared pin never
 * falls back to a value the browser kept from before; only an entry this page has not touched reads the kept value.
 */
function pinFor(entryId: string): { readonly presetId: string; readonly version: number } | undefined {
  return pins.has(entryId) ? pins.get(entryId) ?? undefined : readPin(entryId);
}

const PIN_KEY = (entryId: string) => `omega-studio-preset-version:${entryId}`;

// Kept in this browser like the preset choice: "<preset id>@<version>", or "" for none.
function readPin(entryId: string): { readonly presetId: string; readonly version: number } | undefined {
  let text: string | null = null;
  try { text = window.localStorage.getItem(PIN_KEY(entryId)); } catch { return undefined; }
  const at = text?.lastIndexOf("@") ?? -1;
  const tail = text === null || at < 1 ? "" : text.slice(at + 1);
  const version = /^[1-9][0-9]{0,8}$/.test(tail) ? Number(tail) : NaN;
  return text !== null && Number.isSafeInteger(version) && version > 0 ? { presetId: text.slice(0, at), version } : undefined;
}

function writePin(entryId: string, pin: { readonly presetId: string; readonly version: number } | undefined): void {
  pins.set(entryId, pin ?? null);
  try {
    window.localStorage.setItem(PIN_KEY(entryId), pin === undefined ? "" : `${pin.presetId}@${pin.version}`);
  } catch { /* a per-viewer convenience; fine without */ }
}
