// The settings editor's and node gear's values: one concern, pure. A draft holds what the form shows as
// text; turning it back into a configuration keeps what the form does not edit (declared node fields in the
// editor, everything else in the gear), and a box that is left empty means "as written". An agent with
// several agents edits each one's model, instructions and tools under its node (`nodes[nodeId]`), which
// needs no declaration (STUDIO-10X §6.11). A LangGraph bridge entry's flat `configurable` values are one JSON box, read
// with the server's own check (an object of at most 64 KiB, no reserved keys).

import { checkStudioBridgeConfigurable, type StudioPresetConfig, type StudioPresetOptions } from "@omega/studio-protocol/client";

type Json = StudioPresetConfig["metadata"];

export interface PresetDraft {
  readonly model: string;
  readonly instructions: string;
  /** null: every tool the source gives the agent. */
  readonly tools: readonly string[] | null;
  readonly context: string;
  readonly metadata: string;
  /** The flat LangGraph `configurable` values as JSON text ("" sets none). */
  readonly configurable: string;
}

/** The entry's runs take flat LangGraph `configurable` values (a LangGraph bridge entry), with or without a context schema. */
export function takesConfigurable(options: StudioPresetOptions): boolean {
  return Object.hasOwn(options, "bridgeConfigurable") && options.bridgeConfigurable === true;
}

/** Why the configurable box's text cannot be saved, or undefined when it can ("" sets none). */
export function configurableProblem(text: string): string | undefined {
  const value = jsonObject(text, "Configurable");
  if (typeof value === "string") return value;
  if (value === undefined) return undefined;
  try { checkStudioBridgeConfigurable(value, "Configurable"); } catch (error) { return error instanceof Error ? error.message : String(error); }
  return undefined;
}

export function draftOf(config: StudioPresetConfig): PresetDraft {
  return {
    model: config.model ?? "",
    instructions: config.instructions ?? "",
    tools: config.tools === undefined ? null : [...config.tools],
    context: config.context === undefined ? "" : JSON.stringify(config.context, null, 2),
    metadata: config.metadata === undefined ? "" : JSON.stringify(config.metadata, null, 2),
    configurable: !Object.hasOwn(config, "configurable") || config.configurable === undefined ? "" : JSON.stringify(config.configurable, null, 2)
  };
}

/** The configuration a draft stands for, keeping `base`'s node fields; or the box whose JSON does not read. */
export function configOf(draft: PresetDraft, base: StudioPresetConfig): StudioPresetConfig | { readonly problem: string } {
  const context = jsonObject(draft.context, "Context");
  if (typeof context === "string") return { problem: context };
  const metadata = jsonObject(draft.metadata, "Metadata");
  if (typeof metadata === "string") return { problem: metadata };
  const problem = configurableProblem(draft.configurable);
  if (problem !== undefined) return { problem };
  const configurable = jsonObject(draft.configurable, "Configurable") as Json | undefined;
  return {
    ...(draft.model.trim() === "" ? {} : { model: draft.model.trim() }),
    ...(draft.instructions === "" ? {} : { instructions: draft.instructions }),
    ...(draft.tools === null ? {} : { tools: [...draft.tools] }),
    ...(metadata === undefined ? {} : { metadata }),
    ...(context === undefined ? {} : { context }),
    ...(configurable === undefined ? {} : { configurable }),
    ...(base.nodes === undefined ? {} : { nodes: base.nodes })
  };
}

function jsonObject(text: string, label: string): Json | undefined | string {
  if (text.trim() === "") return undefined;
  let value: unknown;
  try { value = JSON.parse(text); } catch { return `${label} is not JSON.`; }
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Json : `${label} must be a JSON object.`;
}

/** One agent's settings in the editor (an agent with several agents edits each one under its node). */
export interface AgentDraft {
  readonly model: string;
  readonly instructions: string;
  /** null: every tool the source gives the agent. */
  readonly tools: readonly string[] | null;
}

const AGENT_SETTINGS = ["model", "instructions", "temperature", "tools"] as const;

/** Each listed node's agent settings as `config.nodes` holds them (empty boxes where it sets none). */
export function agentDraftsOf(config: StudioPresetConfig, nodeIds: readonly string[]): Record<string, AgentDraft> {
  return Object.fromEntries(nodeIds.map((nodeId) => {
    const values = (config.nodes?.[nodeId] ?? {}) as Record<string, unknown>;
    const tools = Array.isArray(values.tools) && values.tools.every((item) => typeof item === "string") ? values.tools as string[] : null;
    return [nodeId, {
      model: typeof values.model === "string" ? values.model : "",
      instructions: typeof values.instructions === "string" ? values.instructions : "",
      tools
    }];
  }));
}

/**
 * `config` with each agent's settings from `drafts` under its node: a node's other fields are kept, an empty box sets
 * nothing, and a node left with nothing to set is dropped.
 */
export function withAgentDrafts(config: StudioPresetConfig, drafts: Readonly<Record<string, AgentDraft>>): StudioPresetConfig {
  const nodes: Record<string, Record<string, unknown>> = {};
  for (const [nodeId, values] of Object.entries(config.nodes ?? {})) nodes[nodeId] = { ...(values as Record<string, unknown>) };
  for (const [nodeId, draft] of Object.entries(drafts)) {
    const kept = Object.fromEntries(Object.entries(nodes[nodeId] ?? {}).filter(([field]) => !(AGENT_SETTINGS as readonly string[]).includes(field)
      || (field === "temperature")));
    const set = {
      ...kept,
      ...(draft.model.trim() === "" ? {} : { model: draft.model.trim() }),
      ...(draft.instructions === "" ? {} : { instructions: draft.instructions }),
      ...(draft.tools === null ? {} : { tools: [...draft.tools] })
    };
    if (Object.keys(set).length === 0) delete nodes[nodeId]; else nodes[nodeId] = set;
  }
  const { nodes: _old, ...rest } = config;
  return Object.keys(nodes).length === 0 ? rest : { ...rest, nodes: nodes as NonNullable<StudioPresetConfig["nodes"]> };
}

/** One declared node field, as the gear shows it. */
export interface NodeField {
  readonly name: string;
  readonly title: string;
  readonly kind: "number" | "integer" | "string" | "boolean" | "choice" | "json";
  readonly choices?: readonly string[];
  readonly description?: string;
}

/** The fields a node declares (its schema's properties), in declaration order. */
export function nodeFields(schema: Record<string, unknown>): NodeField[] {
  const properties = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  return Object.entries(properties).map(([name, field]) => {
    const choices = Array.isArray(field.enum) && field.enum.every((item) => typeof item === "string") ? field.enum as string[] : undefined;
    const type = typeof field.type === "string" ? field.type : "";
    const kind: NodeField["kind"] = choices !== undefined ? "choice"
      : type === "number" || type === "integer" || type === "string" || type === "boolean" ? type : "json";
    return {
      name, title: typeof field.title === "string" ? field.title : name, kind,
      ...(choices === undefined ? {} : { choices }),
      ...(typeof field.description === "string" ? { description: field.description } : {})
    };
  });
}

/** A field's form text as its value: undefined when left empty (the field is not set), or the reason it does not read. */
export function fieldValue(field: NodeField, text: string): { readonly value?: unknown; readonly problem?: string } {
  if (text.trim() === "") return {};
  if (field.kind === "number" || field.kind === "integer") {
    const value = Number(text);
    if (!Number.isFinite(value) || (field.kind === "integer" && !Number.isInteger(value))) {
      return { problem: `${field.title} must be ${field.kind === "integer" ? "an integer" : "a number"}.` };
    }
    return { value };
  }
  if (field.kind === "boolean") return { value: text === "true" };
  if (field.kind === "json") {
    try { return { value: JSON.parse(text) as unknown }; } catch { return { problem: `${field.title} is not JSON.` }; }
  }
  return { value: text };
}

export function fieldText(field: NodeField, value: unknown): string {
  if (value === undefined) return "";
  return field.kind === "json" ? JSON.stringify(value) : String(value);
}

/** `config` with one node's fields replaced by `values`; a node left with no fields is dropped. */
export function withNodeFields(config: StudioPresetConfig, nodeId: string, values: Readonly<Record<string, unknown>>): StudioPresetConfig {
  const { [nodeId]: _previous, ...others } = config.nodes ?? {};
  const nodes = Object.keys(values).length === 0 ? others : { ...others, [nodeId]: values as NonNullable<Json> };
  const { nodes: _nodes, ...rest } = config;
  return Object.keys(nodes).length === 0 ? rest : { ...rest, nodes };
}
