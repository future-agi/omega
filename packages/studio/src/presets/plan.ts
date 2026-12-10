// Checking a preset configuration against its entry and turning it into what a run applies: one concern.
// Top-level model, instructions and tools change the entry's one changeable agent; a node's declared
// fields are checked against the schema it declares, and its agent settings (model, instructions,
// temperature, tools) change that node's agent, declared or not (an agent node needs no declaration for
// those four, STUDIO-10X §6.11). Context is checked against the entry's context schema.
// Every refusal is a 422 naming the path of the offending value.

import { validateAgainstSchema, type JsonObject, type JsonValue } from "@omega/core";
import {
  checkStudioBridgeConfigurable, invalidPreset, StudioProtocolError, STUDIO_PRESET_AGENT_FIELDS,
  type StudioPresetAgentOverride, type StudioPresetConfig, type StudioPresetOptions
} from "@omega/studio-protocol";
import type { StudioEntryBody } from "../project/types.js";
import { allowedTools, changeableAgents } from "./options.js";

/** What a run applies: per agent id the settings it runs with, per node its declared field values, the context. */
export interface StudioPresetPlan {
  readonly agents: Readonly<Record<string, StudioPresetAgentOverride>>;
  readonly configurable: JsonObject;
  readonly context?: JsonObject;
  readonly recursionLimit?: number;
  /** LangGraph per-run options (bridge entries): the run's metadata carries them as `durability` and `streamModes`. */
  readonly durability?: StudioPresetConfig["durability"];
  readonly streamModes?: StudioPresetConfig["streamModes"];
}

type AgentField = (typeof STUDIO_PRESET_AGENT_FIELDS)[number];
const AGENT_FIELDS: ReadonlySet<string> = new Set(STUDIO_PRESET_AGENT_FIELDS);

/** Checks `config` against what the entry allows and returns its plan; throws a 422 at the first problem. */
export function studioPresetPlan(config: StudioPresetConfig, options: StudioPresetOptions, body: StudioEntryBody, base = "$.config"): StudioPresetPlan {
  const agents: Record<string, Record<string, JsonValue>> = {};
  const top = (["model", "instructions", "tools"] as const).filter((field) => config[field] !== undefined);
  if (top.length > 0) {
    const targets = changeableAgents(options);
    const ids = [...new Set(targets.map((agent) => agent.agentId))];
    if (ids.length !== 1) {
      const why = ids.length === 0 ? "this entry runs no agent a preset can change" : `this entry runs ${ids.length} agents (${ids.join(", ")})`;
      throw invalidPreset(`${base}.${top[0]}`, `${why}; set it on that agent's node instead (config.nodes)`);
    }
    const target = targets[0]!;
    if (config.tools !== undefined) checkTools(config.tools, allowedTools(target, body), `${base}.tools`);
    agents[target.agentId] = pick(config as unknown as Record<string, JsonValue>, top);
  }
  const configurable: Record<string, JsonObject> = {};
  const setBy = new Map<string, string>();
  for (const [nodeId, values] of Object.entries(config.nodes ?? {})) {
    const path = `${base}.nodes.${nodeId}`;
    const declared = options.nodes.find((node) => node.nodeId === nodeId);
    const agent = changeableAgents(options).find((item) => item.nodeId === nodeId);
    if (declared === undefined) {
      // An agent node takes its agent's four settings with no declaration (STUDIO-10X §6.11); any other field needs one.
      const other = Object.keys(values).find((field) => !AGENT_FIELDS.has(field));
      if (agent === undefined) throw invalidPreset(path, `node ${JSON.stringify(nodeId)} declares no configurable fields (manifest \`configurable\`)`);
      if (other !== undefined) {
        throw invalidPreset(`${path}.${other}`, `is not a field node ${JSON.stringify(nodeId)} declares configurable (manifest \`configurable\`); ` +
          "its agent's model, instructions, temperature and tools need no declaration");
      }
    } else {
      // A declared agent node still takes its agent's four settings with no declaration; its declared fields are its own
      // (none when the setting gives it only its agent's settings, as on an undeclared agent node).
      const own = checkNodeFields(values, declared.schema, path, agent !== undefined);
      if (Object.keys(own).length > 0 || Object.keys(values).length === 0) configurable[nodeId] = own;
    }
    const settings = Object.keys(values).filter((field) => AGENT_FIELDS.has(field)) as AgentField[];
    if (agent === undefined || settings.length === 0) continue;
    const before = agents[agent.agentId] ?? {};
    for (const field of settings) {
      checkSetting(field, values[field], allowedTools(agent, body), `${path}.${field}`);
      const other = setBy.get(`${agent.agentId}:${field}`);
      if (other !== undefined && JSON.stringify(before[field]) !== JSON.stringify(values[field])) {
        throw invalidPreset(`${path}.${field}`, `node ${other} gives agent ${agent.agentId} a different ${field}`);
      }
      setBy.set(`${agent.agentId}:${field}`, nodeId);
    }
    // A node's own value wins over the preset's top-level one for the same agent.
    agents[agent.agentId] = { ...before, ...pick(values, settings) };
  }
  if (config.context !== undefined) {
    // A LangGraph bridge entry with no declared context schema takes context under configurable's limits.
    if (options.contextSchema === null && options.bridgeConfigurable === true) {
      checkStudioBridgeConfigurable(config.context, `${base}.context`);
      if (Object.keys(config.context).some((key) => key.startsWith("langgraph_auth_"))) {
        throw new StudioProtocolError("invalid_context", `${base}.context must be a JSON object of at most 64 KiB with paired Unicode surrogates and without reserved keys`, 422, { path: `${base}.context` });
      }
    }
    else checkStudioContext(config.context, options.contextSchema, `${base}.context`);
  }
  if (config.configurable !== undefined) {
    if (options.bridgeConfigurable !== true) throw invalidPreset(`${base}.configurable`, "requires a LangGraph bridge entry");
    checkStudioBridgeConfigurable(config.configurable, `${base}.configurable`);
  }
  if (config.recursionLimit !== undefined && options.bridgeConfigurable !== true) {
    throw invalidPreset(`${base}.recursionLimit`, "requires a LangGraph bridge entry");
  }
  for (const key of ["durability", "streamModes"] as const) {
    if (config[key] !== undefined && options.bridgeConfigurable !== true) throw invalidPreset(`${base}.${key}`, "requires a LangGraph bridge entry");
  }
  return {
    agents: agents as unknown as Record<string, StudioPresetAgentOverride>, configurable: config.configurable ?? configurable,
    ...(config.context === undefined ? {} : { context: config.context }),
    ...(config.recursionLimit === undefined ? {} : { recursionLimit: config.recursionLimit }),
    ...(config.durability === undefined ? {} : { durability: config.durability }),
    ...(config.streamModes === undefined ? {} : { streamModes: config.streamModes })
  };
}

/** Checks a run context against the entry's context schema: 422 `invalid_context` with the path of the first problem. */
export function checkStudioContext(context: JsonValue, schema: JsonObject | null, path: string): void {
  if (schema === null) {
    throw new StudioProtocolError("invalid_context", `${path}: this entry declares no context schema (manifest \`contextSchema\`)`, 422, { path });
  }
  const result = validateAgainstSchema(context, schema);
  const first = result.errors[0];
  if (first === undefined) return;
  const at = path + pointerPath(first.path);
  throw new StudioProtocolError("invalid_context", `${at} ${first.message}`, 422, { path: at, errors: result.errors.map((item) => ({ ...item })) });
}

// An agent setting given as a node field must be what the agent takes, whatever the node's schema allows.
function checkSetting(field: AgentField, value: JsonValue | undefined, tools: readonly string[], path: string): void {
  const ok = field === "temperature" ? typeof value === "number" && Number.isFinite(value)
    : field === "tools" ? Array.isArray(value) && value.every((item) => typeof item === "string")
      : typeof value === "string" && (field === "instructions" || value.trim() !== "");
  const wanted = field === "temperature" ? "a number" : field === "tools" ? "a list of tool names" : "text";
  if (!ok) throw invalidPreset(path, `is the agent's ${field}: it must be ${wanted}`);
  if (field === "tools") checkTools(value as string[], tools, path);
}

/**
 * Checks a declared node's values against its schema and returns the node's own (declared) values. On a node that runs
 * an agent, an agent setting the schema does not declare needs no declaration (§6.11, as on an undeclared agent node):
 * it is checked as the agent's setting (checkSetting) and is not one of the node's values.
 */
function checkNodeFields(values: JsonObject, schema: JsonObject, path: string, agentNode: boolean): JsonObject {
  const properties = (schema.properties ?? {}) as JsonObject;
  const free = (field: string) => agentNode && AGENT_FIELDS.has(field) && !Object.hasOwn(properties, field);
  const undeclared = Object.keys(values).find((field) => !Object.hasOwn(properties, field) && !free(field));
  if (undeclared !== undefined) throw invalidPreset(`${path}.${undeclared}`, "is not a field this node declares configurable");
  const own = Object.fromEntries(Object.entries(values).filter(([field]) => !free(field))) as JsonObject;
  const result = validateAgainstSchema(own, schema);
  const first = result.errors[0];
  if (first !== undefined) throw invalidPreset(path + pointerPath(first.path), first.message);
  return own;
}

function checkTools(tools: readonly string[], allowed: readonly string[], path: string): void {
  tools.forEach((name, index) => {
    if (allowed.includes(name)) return;
    throw invalidPreset(`${path}[${index}]`, `${JSON.stringify(name)} is not one of the agent's tools (${allowed.join(", ") || "none"})`);
  });
}

function pick(values: Readonly<Record<string, JsonValue>>, fields: readonly string[]): Record<string, JsonValue> {
  return Object.fromEntries(fields.filter((field) => values[field] !== undefined).map((field) => [field, values[field]!]));
}

/** "/items/0/name" -> ".items[0].name". */
function pointerPath(pointer: string): string {
  return pointer.split("/").filter((part) => part !== "").map((part) => (/^\d+$/.test(part) ? `[${part}]` : `.${part}`)).join("");
}
