// The words for an entry's assistants. One noun everywhere: "assistant". The graph's own assistant (LangGraph's
// assistant_id == graph_id: the entry as its code writes it) is always first; it is the default while no saved assistant is.

import { knownAgentName } from "../story/agent-name.js";
import { StudioClientError, type StudioPreset, type StudioPresetCatalog, type StudioPresetConfig } from "@omega/studio-protocol/client";

/** The graph's own assistant, with one stable label wherever it is named: by the entry's display name when the caller has it, else the name the page read for it, else its id. */
export function ownLabel(entryId: string, entryName?: string): string {
  return `${entryName !== undefined && entryName !== "" ? entryName : knownAgentName(entryId) ?? entryId}'s own agent`;
}

/** The graph's own assistant in the picker and the sheet, tagged "· default" while it is the entry's default. */
export function implicitLabel(entryId: string, isDefault: boolean, entryName?: string): string {
  return isDefault ? `${ownLabel(entryId, entryName)} · default` : ownLabel(entryId, entryName);
}

/** A saved assistant in a select: "Ada · v2 · default", or with the version pinned for the next run, "Ada · v1 (pinned) · default". */
export function assistantOption(preset: StudioPreset, pinned: number | null | undefined): string {
  return `${preset.name} · ${pinned === null || pinned === undefined ? `v${preset.activeVersion}` : `v${pinned} (pinned)`}${preset.default ? " · default" : ""}`;
}

/** "Ada (v2)" or the graph's own assistant: who a run ran with. */
export function ranWithLabel(entryId: string, ran: { readonly name: string; readonly version: number } | null | undefined, entryName?: string): string {
  return ran === null || ran === undefined ? ownLabel(entryId, entryName) : `${ran.name} (v${ran.version})`;
}

/** The words after "Ran with" on a run line: "Ada (v2)", or the graph's own assistant; undefined while the run's entry is unknown. */
export function runSettingLabel(view: { readonly entryId?: string | null | undefined; readonly preset?: { readonly name: string; readonly version: number } | null | undefined }, entryName?: string): string | undefined {
  if (view.preset !== null && view.preset !== undefined) return ranWithLabel(view.entryId ?? "", view.preset);
  return view.entryId === null || view.entryId === undefined ? undefined : ownLabel(view.entryId, entryName);
}

/**
 * The one line that says which assistant new runs use, read the same way by the run bar and the Assistants sheet: the pick
 * (usePresets' chosen: this browser's choice, else the entry's default; null for the graph as written), and the default
 * beside it when the pick is another assistant.
 */
export function newRunsWords(entryId: string, catalog: StudioPresetCatalog, chosen: StudioPreset | null, entryName?: string): string {
  const own = ownLabel(entryId, entryName);
  const fallback = catalog.presets.find((preset) => preset.id === catalog.defaultPresetId) ?? null;
  const picked = chosen?.name ?? own;
  if ((chosen?.id ?? null) === (fallback?.id ?? null)) return `New runs use ${picked}`;
  return `New runs use ${picked} (your pick); the default is ${fallback?.name ?? own}`;
}

/** What Make default just did, in words. */
export function defaultDone(entryId: string, name: string | null, entryName?: string): string {
  return `Default agent set to ${name ?? ownLabel(entryId, entryName)}. New runs use it.`;
}

/** Why Make default is drawn disabled on the agent that is already the default. */
export const ALREADY_DEFAULT_WORDS = "This agent is already the default for new runs.";

/** An assistant's settings at its shown version (the chosen one, else the active one). */
export function assistantConfig(assistant: StudioPreset | null | undefined, version: number | null | undefined): StudioPresetConfig | undefined {
  if (assistant === null || assistant === undefined) return undefined;
  const shown = assistant.versions.find((item) => item.version === (version ?? assistant.activeVersion));
  return shown !== undefined && Object.hasOwn(shown, "config") ? shown.config : undefined;
}

/** The model an assistant sets, from its shown version, or undefined when it leaves the agent's model alone. */
export function assistantModel(assistant: StudioPreset | null | undefined, version: number | null | undefined): string | undefined {
  const config = assistantConfig(assistant, version);
  return config !== undefined && Object.hasOwn(config, "model") && typeof config.model === "string" && config.model !== "" ? config.model : undefined;
}

/** A refused or failed change of the entry's default, in plain words. */
export function defaultProblem(error: unknown): string {
  if (error instanceof StudioClientError) {
    if (error.status === 403) return "This sign-in cannot change the default agent, because the default is shared by everyone who runs this graph.";
    if (error.status === 404 || error.code === "preset_not_found") return "That agent no longer exists, so it cannot be the default. Pick another one.";
  }
  return error instanceof Error ? error.message : String(error);
}

/** A refused or failed delete, in plain words. */
export function deleteProblem(error: unknown): string {
  if (error instanceof StudioClientError && error.status === 403) {
    return "This sign-in cannot delete that agent, because it is the entry's default and the default is shared by everyone who runs this graph.";
  }
  return error instanceof Error ? error.message : String(error);
}

/** The line on a run's row: "Agent: Ada (v2)", or the entry's own agent when the run had no saved one. */
export function runAssistantWords(preset: { readonly name: string; readonly version: number } | null | undefined, entryId: string, entryName?: string): string {
  return preset === null || preset === undefined ? `Agent: ${ownLabel(entryId, entryName)}` : `Agent: ${preset.name} (v${preset.version})`;
}
