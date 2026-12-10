import { createHash } from "node:crypto";
import type { JsonObject, RuntimeContext } from "@omega/core";
import { BUILT_IN_TOOL_CLASSES, type ToolClasses } from "./approvals.js";
import { DELEGATE_TOOL, DELEGATION_DEPTH_KEY, resolveDelegationOptions, type ResolvedDelegation } from "./delegation.js";
import { mcpFeature, resolveMcpOptions, type McpMount, type ResolvedMcp } from "./mcp.js";
import { resolveSandboxOptions, SANDBOX_SHELL_TOOL, sandboxFeature, type ResolvedSandbox } from "./sandbox-tool.js";
import { resolveBrowserOptions, type ResolvedBrowser } from "./browser.js";
import { resolveAskOptions, type ResolvedAsk } from "./ask.js";
import { ASK_AGENT_RESULT_TOOL_NAME, ASK_AGENT_TOOL_NAME } from "@omega/core";
import { ASK_AGENT_TOOL_NAMES, resolveAskAgents, type OmegaAgentAskAgentsOptions } from "./ask-agents.js";
import { loadSkills, type ResolvedSkills } from "./skills.js";
import { handoffFeature, resolveHandoffs, type ResolvedHandoffs } from "./handoffs.js";
import type { CreateOmegaAgentOptions } from "./types.js";

/** The main agent's id on its app; every other agent id is a delegated specialist. */
export const MAIN_AGENT_ID = "omega-agents-application";

/** Phase 3 batteries, validated at create time (skills are read here; servers start per run). */
export interface ResolvedExtensions {
  readonly delegation?: ResolvedDelegation;
  readonly handoffs?: ResolvedHandoffs;
  readonly skills?: ResolvedSkills;
  readonly mcp?: ResolvedMcp;
  readonly sandbox?: ResolvedSandbox;
  /** On by default; absent only with `browser: false`. */
  readonly browser?: ResolvedBrowser;
  /** Questions a tool asks a person; absent without `ask`. */
  readonly ask?: ResolvedAsk;
  /** The host's agents the main agent may ask; absent without `askAgents`. */
  readonly askAgents?: OmegaAgentAskAgentsOptions;
  /** Static tool names these batteries add to the main agent (MCP tools are named per run). */
  readonly toolNames: readonly string[];
  /** Battery identity for named sessions; absent when none is configured. */
  readonly features?: JsonObject;
}

export async function resolveExtensions(options: CreateOmegaAgentOptions, input: {
  readonly baseTools: readonly string[]; readonly maxTurns: number; readonly maxDurationMs: number;
}): Promise<ResolvedExtensions> {
  const ask = resolveAskOptions(Object.hasOwn(options, "ask") ? options.ask : undefined, options.durableApprovals === true);
  const askAgents = resolveAskAgents(Object.hasOwn(options, "askAgents") ? options.askAgents : undefined);
  const sandbox = resolveSandboxOptions(options.sandbox, input.maxDurationMs);
  const mcp = resolveMcpOptions(options.mcp);
  const skills = await loadSkills(options.skills);
  const browser = await resolveBrowserOptions(Object.hasOwn(options, "browser") ? options.browser : undefined);
  const parentTools = new Set([...input.baseTools, ...(sandbox ? [SANDBOX_SHELL_TOOL] : []), ...(browser?.toolNames ?? [])]);
  // MCP tool names are known only once a run starts its servers; a specialist may name one of a configured server.
  const mcpPrefixes = (mcp?.servers ?? []).map((server) => `mcp_${server.name}_`);
  const parentHas = (tool: string) => parentTools.has(tool) || mcpPrefixes.some((prefix) => tool.startsWith(prefix) && tool.length > prefix.length);
  const delegation = resolveDelegationOptions(options.delegation, parentHas, new Set(skills?.report.loaded.map((s) => s.name) ?? []), input.maxTurns);
  // A specialist named like the main agent would lose its agent/depth attribution in approvals and events.
  if (delegation?.subagents.some((s) => s.name === MAIN_AGENT_ID)) throw new Error(`subagent name "${MAIN_AGENT_ID}" is reserved for the main agent`);
  const toolNames = [...(sandbox ? [SANDBOX_SHELL_TOOL] : []), ...(browser?.toolNames ?? []), ...(delegation ? [DELEGATE_TOOL] : []), ...(skills?.tools.map((tool) => tool.name) ?? []), ...(ask?.toolNames ?? []), ...(askAgents ? ASK_AGENT_TOOL_NAMES : [])];
  const handoffs = resolveHandoffs(options.handoffs, parentHas, skills?.use ?? []);
  const features: Record<string, JsonObject> = {};
  if (handoffs) features.handoffs = handoffFeature(handoffs);
  // Identity only (names), like Phase 2b: depth, concurrency and counts are run policy and may change between runs.
  if (delegation) features.delegation = { subagents: delegation.subagents.map((s) => s.name) };
  if (skills) features.skills = { use: [...skills.use], ...(skills.optional.length ? {
    optional: [...skills.optional], definition: createHash("sha256").update(JSON.stringify(skills.optional.map((name) => skills.registry.get(name)))).digest("hex")
  } : {}) };
  if (ask) Object.assign(features, ask.feature);
  if (askAgents) features.askAgents = { tools: [...ASK_AGENT_TOOL_NAMES] };
  const mcpIdentity = mcpFeature(mcp);
  if (mcpIdentity) features.mcp = mcpIdentity;
  const sandboxIdentity = sandboxFeature(sandbox);
  if (sandboxIdentity) features.sandbox = sandboxIdentity;
  return { ...(delegation ? { delegation } : {}), ...(skills ? { skills } : {}), ...(mcp ? { mcp } : {}), ...(sandbox ? { sandbox } : {}), ...(browser ? { browser } : {}),
    ...(ask ? { ask } : {}), ...(askAgents ? { askAgents } : {}), ...(handoffs ? { handoffs } : {}), toolNames, ...(Object.keys(features).length ? { features } : {}) };
}

/** This run's fixed capability classes: built-ins, host-declared MCP reads, and every other MCP tool, the shell or a browser tool as a write. */
export function runToolClasses(extensions: ResolvedExtensions, mount: McpMount | undefined): ToolClasses {
  return {
    reads: new Set([...BUILT_IN_TOOL_CLASSES.reads, ...(extensions.skills?.tools.map((tool) => tool.name) ?? []), ...(mount?.reads ?? []), ...(extensions.askAgents ? [ASK_AGENT_RESULT_TOOL_NAME] : [])]),
    // ask_agent is also a write, as a question to a person is: its approval wait suspends the session like one.
    writes: new Set([...BUILT_IN_TOOL_CLASSES.writes, ...(mount?.writes ?? []), ...(extensions.sandbox ? [SANDBOX_SHELL_TOOL] : []), ...(extensions.browser?.toolNames ?? []), ...(extensions.ask?.toolNames ?? []), ...(extensions.askAgents ? [ASK_AGENT_TOOL_NAME] : [])]),
    delegation: new Set(extensions.delegation ? [DELEGATE_TOOL] : []),
    ...(extensions.ask ? { asks: new Set(extensions.ask.toolNames) } : {}),
    ...(extensions.askAgents ? { peers: new Set([ASK_AGENT_TOOL_NAME]) } : {})
  };
}

/** Which specialist made a request (undefined for the main agent). */
export function agentOf(context: RuntimeContext): { readonly agent: string; readonly depth: number } | undefined {
  if (context.agent.id === MAIN_AGENT_ID) return undefined;
  const from = context.metadata?.handoffFrom;
  const depth = Number(context.metadata?.[DELEGATION_DEPTH_KEY] ?? (Array.isArray(from) ? from.length : 1));
  return { agent: context.agent.id, depth: Number.isSafeInteger(depth) ? depth : 1 };
}

/** A specialist that names an MCP tool its server did not offer this run fails the run before dispatch. */
export function assertSpecialistTools(extensions: ResolvedExtensions, offered: ReadonlySet<string>): void {
  for (const child of extensions.delegation?.subagents ?? []) {
    for (const tool of child.tools) if (tool !== DELEGATE_TOOL && !offered.has(tool)) throw new Error(`subagent "${child.name}" names ${tool}, which this run's servers do not offer`);
  }
}
