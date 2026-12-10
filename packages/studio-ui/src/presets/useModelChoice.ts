// The model the next run or message uses, per entry: one concern. Every view of one entry (the chat bar, the
// composer's foot) shares one list and one choice through a small store. The list is the models the entry's
// execution registered that can run now; the choice is remembered per entry in this browser, and a remembered model
// that is no longer on the list is dropped, so a send never meets `model_unknown`. Reads are numbered like presets':
// an answer to an older read never replaces a newer one's.

import { useCallback, useEffect, useSyncExternalStore } from "react";
import { getModels, type StudioConfiguredModel } from "@omega/studio-protocol/client";
import type { StudioConnection } from "../connection/connection.js";
import { useConnection } from "../connection/ConnectionProvider.js";

interface EntryModels { readonly models: readonly StudioConfiguredModel[] | undefined }

const CHOICE_KEY = (entryId: string) => `omega-studio-model:${entryId}`;
const state = new Map<string, EntryModels>();
/** The choice per entry for this page's life ("" for none), also when the browser keeps no storage. */
const choices = new Map<string, string>();
const listeners = new Set<() => void>();
const started = new Map<string, number>();
const kept = new Map<string, number>();
const EMPTY: EntryModels = { models: undefined };

function update(entryId: string, next: EntryModels): void {
  state.set(entryId, next);
  for (const listener of listeners) listener();
}

async function readModels(connection: StudioConnection, entryId: string): Promise<void> {
  const number = (started.get(entryId) ?? 0) + 1;
  started.set(entryId, number);
  let models: readonly StudioConfiguredModel[] | undefined;
  try {
    const answer = await connection.call((api) => getModels(api, entryId));
    const list = Object.hasOwn(answer, "models") && Array.isArray(answer.models) ? answer.models : [];
    models = list.filter((model) => model !== null && typeof model === "object" && Object.hasOwn(model, "available") && model.available === true
      && Object.hasOwn(model, "id") && typeof model.id === "string");
  } catch { models = []; }
  if (number > (kept.get(entryId) ?? 0)) { kept.set(entryId, number); update(entryId, { models }); }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function readChoice(entryId: string): string | undefined {
  const chosen = choices.get(entryId);
  if (chosen !== undefined) return chosen === "" ? undefined : chosen;
  try { return window.localStorage.getItem(CHOICE_KEY(entryId)) || undefined; } catch { return undefined; }
}

function writeChoice(entryId: string, id: string | undefined): void {
  choices.set(entryId, id ?? "");
  try { window.localStorage.setItem(CHOICE_KEY(entryId), id ?? ""); } catch { /* a per-viewer convenience; fine without */ }
}

export interface ModelChoice {
  /** The models that can run now; undefined until read. */
  readonly models: readonly StudioConfiguredModel[] | undefined;
  /** The chosen model, only while it is on the list. */
  readonly chosen: string | undefined;
  choose(id: string | undefined): void;
  /** What a run or message adds to its body: the chosen model, else nothing (never `model: undefined`). */
  readonly body: Record<never, never> | { readonly model: string };
}

/** Reads the entry's model list when `enabled`: only the picker, once the entry can take a model, asks the server. */
export function useReadModels(entryId: string, enabled: boolean): void {
  const { connection, epoch, gate } = useConnection();
  const ready = gate.kind === "ready";
  useEffect(() => {
    if (ready && enabled) { void readModels(connection, entryId); return; }
    // The picker is not shown: forget the list, so a model chosen earlier is never sent (it is on no list).
    if (!enabled && state.get(entryId)?.models !== undefined) {
      started.set(entryId, (started.get(entryId) ?? 0) + 1);
      kept.set(entryId, started.get(entryId) ?? 0);
      update(entryId, EMPTY);
    }
  }, [connection, entryId, epoch, ready, enabled]);
}

/** The shared choice; it reads nothing itself, so a view that only sends with it adds no request. */
export function useModelChoice(entryId: string): ModelChoice {
  const current = useSyncExternalStore(subscribe, () => state.get(entryId) ?? EMPTY, () => EMPTY);
  const choose = useCallback((id: string | undefined) => { writeChoice(entryId, id); update(entryId, { ...(state.get(entryId) ?? EMPTY) }); }, [entryId]);
  const remembered = readChoice(entryId);
  const chosen = remembered !== undefined && current.models?.some((model) => model.id === remembered) === true ? remembered : undefined;
  return { models: current.models, chosen, choose, body: chosen === undefined ? {} : { model: chosen } };
}
