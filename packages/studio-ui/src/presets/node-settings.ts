// One agent node's settings on the page (STUDIO-10X §6.11 entry point 2, "Settings for a node"): one concern, pure.
// The form holds the node's model, temperature, instructions and tools as text. The instructions box holds the full
// text the node runs with: the agent's own as written until a setting changes it (calm rule 15: an editor holds the
// whole value, so changing one line of a long prompt is changing one line); emptied, it is the agent's own again. The model box is empty for "as written"
// (its label says which), and offers the entry's models that can run here. Saving writes under the node
// (`config.nodes[nodeId]`) only what differs from the code, keeping every other node's settings and this node's
// declared fields as they were, so a setting changes only what the form shows changed.

import {
  diffStudioSourceLines, type StudioLineDiff, type StudioModelKeys, type StudioPresetAgentOption, type StudioPresetCatalog, type StudioPresetConfig
} from "@omega/studio-protocol/client";

export interface NodeSettingsDraft {
  readonly model: string;
  readonly temperature: string;
  readonly instructions: string;
  /** null: every tool the code gives the agent. */
  readonly tools: readonly string[] | null;
}

/** What the code gives the node: the form's "as written". */
export type WrittenAgent = Pick<StudioPresetAgentOption, "model" | "instructions">;

const FIELDS = ["model", "temperature", "instructions", "tools"] as const;
/** What an assistant for a graph with one agent sets at the top level of its configuration (temperature is a node's own). */
const TOP_LEVEL_FIELDS = ["model", "instructions", "tools"] as const;

/** Whether the entry has one agent a setting can change, so an assistant sets it at the top level of its configuration. */
export function hasOneAgent(catalog: StudioPresetCatalog | undefined): boolean {
  return catalog !== undefined && new Set(catalog.options.agents.filter((agent) => !agent.inline).map((agent) => agent.agentId)).size === 1;
}

/** The agent a node runs that a setting can change (not one the graph carries inline), or undefined. */
export function changeableAgentOf(catalog: StudioPresetCatalog | undefined, nodeId: string): StudioPresetAgentOption | undefined {
  return catalog?.options.agents.find((agent) => agent.nodeId === nodeId && !agent.inline);
}

/** The form as `config` sets the node: the instructions it runs with (the code's own when unset), empty boxes elsewhere. */
export function settingsDraftOf(config: StudioPresetConfig, nodeId: string, written: WrittenAgent, oneAgent = false): NodeSettingsDraft {
  // An assistant for a graph with one agent sets that agent at the top level of its configuration; the node's own values win over it.
  const top: Record<string, unknown> = oneAgent ? Object.fromEntries(TOP_LEVEL_FIELDS.flatMap((field) => (Object.hasOwn(config, field) && config[field] !== undefined ? [[field, config[field]]] : []))) : {};
  const values = { ...top, ...(config.nodes?.[nodeId] ?? {}) } as Record<string, unknown>;
  return {
    model: typeof values.model === "string" && values.model !== written.model ? values.model : "",
    temperature: typeof values.temperature === "number" ? String(values.temperature) : "",
    instructions: typeof values.instructions === "string" ? values.instructions : written.instructions,
    tools: Array.isArray(values.tools) && values.tools.every((item) => typeof item === "string") ? [...values.tools as string[]] : null
  };
}

/**
 * The form as it will be saved: an emptied instructions box is the code's own instructions again, and the model written
 * in the code is "as written" (what dirty checks, Save and the words compare).
 */
export function settledDraft(draft: NodeSettingsDraft, written: WrittenAgent): NodeSettingsDraft {
  const instructions = draft.instructions.trim() === "" ? written.instructions : draft.instructions;
  const model = draft.model.trim() === written.model ? "" : draft.model;
  return instructions === draft.instructions && model === draft.model ? draft : { ...draft, instructions, model };
}

/** Why the form cannot be saved as it is, or undefined. */
export function settingsProblem(draft: NodeSettingsDraft, written: WrittenAgent, models?: ModelChoices): string | undefined {
  const model = models === undefined ? undefined : modelProblem(draft.model.trim(), written, models);
  if (model !== undefined) return model;
  if (draft.temperature.trim() === "") return undefined;
  const value = Number(draft.temperature);
  return Number.isFinite(value) && value >= 0 && value <= 2 ? undefined : "Temperature must be a number from 0 to 2.";
}

/** `config` with the node's settings from the form: only what differs from the code; its other fields and every other node are kept. */
export function withNodeSettings(config: StudioPresetConfig, nodeId: string, given: NodeSettingsDraft, written: WrittenAgent, oneAgent = false): StudioPresetConfig {
  const draft = settledDraft(given, written);
  const before = (config.nodes?.[nodeId] ?? {}) as Record<string, unknown>;
  const kept = Object.fromEntries(Object.entries(before).filter(([field]) => !(FIELDS as readonly string[]).includes(field)));
  const model = draft.model.trim();
  const set: Record<string, unknown> = {
    ...kept,
    ...(model === "" || model === written.model ? {} : { model }),
    ...(draft.temperature.trim() === "" ? {} : { temperature: Number(draft.temperature) }),
    ...(draft.instructions === written.instructions ? {} : { instructions: draft.instructions }),
    ...(draft.tools === null ? {} : { tools: [...draft.tools] })
  };
  const { [nodeId]: _old, ...others } = config.nodes ?? {};
  const nodes = Object.keys(set).length === 0 ? others : { ...others, [nodeId]: set as NonNullable<StudioPresetConfig["nodes"]>[string] };
  const { nodes: _nodes, ...withTop } = config;
  // The form started from the top-level values, so what it saves carries them under the node, and the top level gives way.
  const rest = oneAgent ? Object.fromEntries(Object.entries(withTop).filter(([field]) => !(TOP_LEVEL_FIELDS as readonly string[]).includes(field))) as StudioPresetConfig : withTop;
  return Object.keys(nodes).length === 0 ? rest : { ...rest, nodes };
}

export function sameDraft(a: NodeSettingsDraft, b: NodeSettingsDraft): boolean {
  return a.model.trim() === b.model.trim() && a.temperature.trim() === b.temperature.trim() && a.instructions === b.instructions
    && JSON.stringify(a.tools) === JSON.stringify(b.tools);
}

/** The instructions' change from the code's, line by line (only the changed lines), or undefined when they are the code's. */
export function instructionsChange(given: NodeSettingsDraft, written: WrittenAgent): StudioLineDiff | undefined {
  const draft = settledDraft(given, written);
  if (draft.instructions === written.instructions) return undefined;
  const diff = diffStudioSourceLines(written.instructions, draft.instructions, 0);
  return diff.added + diff.removed === 0 ? undefined : diff;
}

/** "+1 line", "−2 lines", "+2 −1 lines" (the same diff the marks under the box show, calm rule 16). */
export function lineWords(diff: Pick<StudioLineDiff, "added" | "removed">): string {
  const lines = diff.added + diff.removed === 1 ? "line" : "lines";
  if (diff.removed === 0) return `+${diff.added} ${lines}`;
  if (diff.added === 0) return `−${diff.removed} ${lines}`;
  return `+${diff.added} −${diff.removed} ${lines}`;
}

/** What the form changes from the code, in words ("model, instructions (+1 line)"), or undefined when it changes nothing. */
export function changedWords(given: NodeSettingsDraft, written: WrittenAgent): string | undefined {
  const draft = settledDraft(given, written);
  const change = instructionsChange(draft, written);
  const model = draft.model.trim();
  const changed = [
    model !== "" && model !== written.model ? "model" : "", draft.temperature.trim() !== "" ? "temperature" : "",
    change === undefined ? "" : `instructions (${lineWords(change)})`, draft.tools !== null ? "tools" : ""
  ].filter((word) => word !== "");
  return changed.length === 0 ? undefined : changed.join(", ");
}

/** The models the model box offers, and what Studio can say about a model typed there. */
export interface ModelChoices {
  /** The entry's models (other than this agent's own) that can run here: a credential found, or a model of the project's own. */
  readonly offered: readonly string[];
  /** Every model the entry's agents are written with (what the project's own code provides runs these). */
  readonly entryModels: ReadonlySet<string>;
  /** The providers Studio knows by model prefix, with whether a credential is here; undefined when this server cannot say. */
  readonly providers: ReadonlyMap<string, { readonly name: string; readonly ready: boolean }> | undefined;
}

/** The choices for `written`'s box, from the entry's agents and (on omega dev) the providers that have a credential. */
export function modelChoices(agents: readonly Pick<StudioPresetAgentOption, "model">[], written: WrittenAgent, keys: StudioModelKeys | undefined): ModelChoices {
  const providers = keys === undefined ? undefined
    : new Map(keys.providers.flatMap((provider) => provider.prefixes.map((prefix) => [prefix.toLowerCase(), { name: provider.name, ready: provider.source !== null }] as const)));
  const entryModels = new Set(agents.map((agent) => agent.model));
  const runs = (model: string) => providers?.get(prefixOf(model) ?? "")?.ready !== false;
  return { offered: [...entryModels].filter((model) => model !== written.model && runs(model)), entryModels, providers };
}

/** Why `model` (typed in the box) cannot be saved, or undefined: empty (as written), the entry's own, or one with a credential here. */
export function modelProblem(model: string, written: WrittenAgent, choices: ModelChoices): string | undefined {
  if (model === "" || model === written.model) return undefined;
  const prefix = prefixOf(model);
  const provider = prefix === undefined ? undefined : choices.providers?.get(prefix);
  if (provider !== undefined) {
    return provider.ready ? undefined : `${model} runs on ${provider.name}, and no credential for it is set here. Add one first, or pick another model.`;
  }
  if (choices.entryModels.has(model) || prefix !== undefined) return undefined;
  return `No agent here is written with ${model}, and it names no provider (provider:model, such as openrouter:google/gemini-3.5-flash), so nothing would run it.`;
}

/** A note on a typed model Studio cannot check (a provider it does not know), or undefined. */
export function modelNote(model: string, written: WrittenAgent, choices: ModelChoices): string | undefined {
  const prefix = prefixOf(model);
  if (model === "" || model === written.model || prefix === undefined || choices.providers === undefined || choices.providers.has(prefix)) return undefined;
  return `Studio does not know the provider ${prefix}, so it cannot check ${model} before the run.`;
}

function prefixOf(model: string): string | undefined {
  const colon = model.indexOf(":");
  return colon <= 0 ? undefined : model.slice(0, colon).toLowerCase();
}
