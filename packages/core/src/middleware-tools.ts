/**
 * Middleware that brings its own tools.
 *
 * A {@link ToolContributingMiddleware} lists `tools`; {@link withMiddlewareTools} (for `OmegaRuntime`) and
 * {@link agentWithMiddlewareTools} (for `runAgent` and `createOmega`) register them when the agent is built.
 * A middleware passed straight to `OmegaRuntime` or `runAgent` without these helpers behaves as before: its
 * `tools` field is not read.
 *
 * By default a contributed tool that is not read-only and has no approval policy with a mode of `"always"`,
 * `"on-risk"` or `"never"` is registered as a copy with `approval: { mode: "always" }`, so every call goes
 * through the approval gate. Errors are {@link MiddlewareToolsError}s with a fixed message per code; they carry
 * no tool name, description, schema or agent text.
 */

import { ownField } from "./own-fields.js";
import type { DefineAgentOptions, OmegaAgentTool } from "./framework.js";
import { givenTool } from "./framework-tool-registration.js";
import type { RuntimeMiddleware } from "./runtime-middleware.js";
import { isSuspendableTool, suspendableTool } from "./tool-suspension.js";
import { ToolRegistry } from "./tools.js";
import type { AgentSpec, JsonValue, ToolDefinition, ToolName } from "./types.js";

/** The most tools one middleware may contribute. */
export const MIDDLEWARE_TOOLS_MAX_PER_MIDDLEWARE = 64;

/** The most tools all the middleware of one agent may contribute together. */
export const MIDDLEWARE_TOOLS_MAX_TOTAL = 256;

const MAX_MIDDLEWARE = 64;
const MAX_TOOL_NAME_LENGTH = 128;

/** A runtime middleware that also lists the tools it contributes. */
export interface ToolContributingMiddleware extends RuntimeMiddleware {
  /** The tools {@link withMiddlewareTools} or {@link agentWithMiddlewareTools} registers for this middleware. */
  readonly tools: readonly ToolDefinition[];
}

/** Why a {@link MiddlewareToolsError} was thrown. */
export type MiddlewareToolsErrorCode = "invalid_option" | "invalid_tools" | "too_many_tools" | "name_clash" | "tool_access_all";

const MESSAGES: Record<MiddlewareToolsErrorCode, string> = {
  invalid_option: "Middleware tools: an option is missing or has the wrong type.",
  invalid_tools: "Middleware tools: a tools field holds something that is not a usable tool.",
  too_many_tools: "Middleware tools: a middleware or the whole list contributes too many tools.",
  name_clash: "Middleware tools: a different tool is already registered under the same name.",
  tool_access_all: "Middleware tools: an agent with tools set to \"all\" cannot take appended tools."
};

/** A failed middleware-tools call. The message is fixed per `code`. */
export class MiddlewareToolsError extends Error {
  /** What failed. */
  readonly code: MiddlewareToolsErrorCode;
  /** The position in the `middleware` list that caused it, when one did. */
  readonly middlewareIndex: number | undefined;
  /** The position in that middleware's `tools`, when one tool caused it. */
  readonly toolIndex: number | undefined;

  constructor(code: MiddlewareToolsErrorCode, middlewareIndex?: number, toolIndex?: number) {
    super(MESSAGES[code]);
    this.name = "MiddlewareToolsError";
    this.code = code;
    this.middlewareIndex = middlewareIndex;
    this.toolIndex = toolIndex;
  }
}

/** Options for {@link withMiddlewareTools}. */
export interface MiddlewareToolsOptions {
  /** The middleware whose `tools` to register: 0 to 64 entries. */
  readonly middleware: readonly RuntimeMiddleware[];
  /** The agent to run. It is not changed; the build holds a new spec. */
  readonly agent: AgentSpec;
  /** A registry to add the tools to. Default: a new `ToolRegistry({ validateInput: true })`. */
  readonly tools?: ToolRegistry;
  /** Append the contributed names to `agent.tools` when it is an array. `true` or `false`; default `true`. */
  readonly addToAgent?: boolean;
  /** Ask for approval on every call of a contributed tool that is not read-only and has no approval policy. `true` or `false`; default `true`. */
  readonly approveWrites?: boolean;
}

/** The result of {@link withMiddlewareTools}. */
export interface MiddlewareToolsBuild {
  /** The registry holding the contributed tools: the one given, or a new one. */
  readonly tools: ToolRegistry;
  /** The middleware, as a frozen copy of the list given. */
  readonly middleware: readonly RuntimeMiddleware[];
  /** A new agent spec, with the contributed names appended when `addToAgent` applies. */
  readonly agent: AgentSpec;
  /** Each contributed tool once, in middleware then tool order, with the middleware that first listed it. */
  readonly contributed: readonly { middlewareIndex: number; toolName: ToolName }[];
}

/** A field the object holds itself; an inherited field reads as absent. */
function own(value: object, key: string): unknown {
  return Object.hasOwn(value, key) ? ownField(value, key) : undefined;
}

// A registered copy of a tool, to the tool it copies, so a second build sees it is already there.
const originals = new WeakMap<object, ToolDefinition>();

function isUsableTool(value: unknown): value is ToolDefinition {
  if (typeof value !== "object" || value === null) return false;
  const tool = value as { name?: unknown; execute?: unknown };
  if (!(typeof tool.name === "string" && tool.name.length >= 1 && tool.name.length <= MAX_TOOL_NAME_LENGTH && typeof tool.execute === "function")) return false;
  const annotations = ownField(value, "annotations");
  return annotations === undefined || (typeof annotations === "object" && annotations !== null);
}

function readTools(middleware: RuntimeMiddleware, middlewareIndex: number | undefined): readonly ToolDefinition[] {
  const listed = own(middleware, "tools");
  if (listed === undefined) return [];
  if (!Array.isArray(listed)) throw new MiddlewareToolsError("invalid_tools", middlewareIndex);
  if (listed.length > MIDDLEWARE_TOOLS_MAX_PER_MIDDLEWARE) throw new MiddlewareToolsError("too_many_tools", middlewareIndex);
  const tools: ToolDefinition[] = [];
  for (let toolIndex = 0; toolIndex < listed.length; toolIndex += 1) {
    const tool: unknown = listed[toolIndex];
    if (!isUsableTool(tool)) throw new MiddlewareToolsError("invalid_tools", middlewareIndex, toolIndex);
    tools.push(tool);
  }
  return tools;
}

/**
 * The tools a middleware contributes: its own `tools` field, checked, or `[]` when it has none. An inherited
 * `tools` field is ignored. Throws `invalid_tools` for a field that is not a list of tools with a name of 1 to
 * 128 characters and an `execute` function, and `too_many_tools` past 64.
 */
export function middlewareTools(middleware: RuntimeMiddleware): readonly ToolDefinition[] {
  if (typeof middleware !== "object" || middleware === null) throw new MiddlewareToolsError("invalid_option");
  return readTools(middleware, undefined);
}

function readBoolean(options: object, key: string): boolean {
  const value = own(options, key);
  if (value === undefined) return true;
  if (value !== true && value !== false) throw new MiddlewareToolsError("invalid_option");
  return value;
}

const APPROVAL_MODES: ReadonlySet<unknown> = new Set(["always", "on-risk", "never"]);

/** Whether the annotations hold an approval policy the runtime acts on: an object with its own known `mode`. */
function hasApprovalPolicy(annotations: object): boolean {
  const approval = ownField(annotations, "approval");
  return typeof approval === "object" && approval !== null && APPROVAL_MODES.has(own(approval, "mode"));
}

function needsApproval(tool: ToolDefinition): boolean {
  const annotations = ownField(tool, "annotations");
  if (typeof annotations !== "object" || annotations === null) return true;
  return ownField(annotations, "readOnly") !== true && !hasApprovalPolicy(annotations);
}

/**
 * A copy that asks for approval on every call. Built field by field, with `execute` and `projectResultForModel`
 * delegated, so a class-instance tool keeps its methods; a suspendable tool's copy stays suspendable.
 */
function approvalCopy(original: ToolDefinition): ToolDefinition {
  const project = original.projectResultForModel;
  const copy: ToolDefinition = {
    name: original.name,
    description: original.description,
    inputSchema: original.inputSchema,
    annotations: { ...ownField(original, "annotations"), approval: { mode: "always", reason: "Added by middleware." } },
    ...(original.deferLoading !== undefined ? { deferLoading: original.deferLoading } : {}),
    ...(Object.hasOwn(original, "isAvailable") ? {
      isAvailable: (context) => {
        const predicate = own(original, "isAvailable");
        return typeof predicate !== "function" || predicate.call(original, context);
      }
    } : {}),
    ...(project !== undefined ? { projectResultForModel: (output: JsonValue): JsonValue => project.call(original, output) } : {}),
    execute: (input, context) => original.execute(input, context)
  };
  if (isSuspendableTool(original)) suspendableTool(copy);
  originals.set(copy, original);
  return copy;
}

function sameTool(registered: ToolDefinition | undefined, original: ToolDefinition): boolean {
  if (registered === undefined) return false;
  const given = givenTool(registered);
  return given === givenTool(original) || originals.get(given) === original;
}

interface Planned {
  readonly middlewareIndex: number;
  readonly original: ToolDefinition;
  /** What is offered: the original, or its approval copy. */
  readonly tool: ToolDefinition;
  /** False when the registry already holds this tool. */
  readonly register: boolean;
}

/** Reads and checks every middleware's tools and decides what to register, without changing anything. */
function plan(middleware: readonly RuntimeMiddleware[], registry: ToolRegistry | undefined, approveWrites: boolean): Planned[] {
  const planned: Planned[] = [];
  const byName = new Map<ToolName, ToolDefinition>();
  let total = 0;
  for (let middlewareIndex = 0; middlewareIndex < middleware.length; middlewareIndex += 1) {
    const entry = middleware[middlewareIndex];
    if (typeof entry !== "object" || entry === null) throw new MiddlewareToolsError("invalid_option", middlewareIndex);
    const tools = readTools(entry, middlewareIndex);
    total += tools.length;
    if (total > MIDDLEWARE_TOOLS_MAX_TOTAL) throw new MiddlewareToolsError("too_many_tools", middlewareIndex);
    for (let toolIndex = 0; toolIndex < tools.length; toolIndex += 1) {
      const original = tools[toolIndex]!;
      const seen = byName.get(original.name);
      if (seen !== undefined) {
        if (seen === original) continue;
        throw new MiddlewareToolsError("name_clash", middlewareIndex, toolIndex);
      }
      byName.set(original.name, original);
      const existing = registry?.get(original.name);
      if (existing !== undefined) {
        if (!sameTool(existing, original)) throw new MiddlewareToolsError("name_clash", middlewareIndex, toolIndex);
        planned.push({ middlewareIndex, original, tool: existing, register: false });
        continue;
      }
      const tool = approveWrites && needsApproval(original) ? approvalCopy(original) : original;
      planned.push({ middlewareIndex, original, tool, register: true });
    }
  }
  return planned;
}

/**
 * Register the tools the `middleware` contribute, for an `OmegaRuntime`. Use the result as
 * `new OmegaRuntime({ providers, tools: built.tools, middleware: built.middleware })` and
 * `runtime.run(built.agent, { input })`.
 *
 * The same tool listed twice, or already in the registry, is registered once; a different tool under a taken
 * name fails with `name_clash`. Everything is checked, with a trial registration, before anything is
 * changed, so an error leaves the given registry and agent as they were.
 */
export function withMiddlewareTools(options: MiddlewareToolsOptions): MiddlewareToolsBuild {
  if (typeof options !== "object" || options === null) throw new MiddlewareToolsError("invalid_option");
  const middlewareOption = own(options, "middleware");
  if (!Array.isArray(middlewareOption) || middlewareOption.length > MAX_MIDDLEWARE) throw new MiddlewareToolsError("invalid_option");
  const middleware = middlewareOption as readonly RuntimeMiddleware[];
  const agent = own(options, "agent");
  if (typeof agent !== "object" || agent === null || Array.isArray(agent)) throw new MiddlewareToolsError("invalid_option");
  const given = own(options, "tools");
  if (given !== undefined && !(given instanceof ToolRegistry)) throw new MiddlewareToolsError("invalid_option");
  const addToAgent = readBoolean(options, "addToAgent");
  const approveWrites = readBoolean(options, "approveWrites");

  const planned = plan(middleware, given, approveWrites);
  const scratch = new ToolRegistry();
  for (const item of planned) {
    if (!item.register) continue;
    try {
      scratch.register(item.tool);
    } catch {
      throw new MiddlewareToolsError("invalid_tools", item.middlewareIndex);
    }
  }
  const registry = given ?? new ToolRegistry({ validateInput: true });
  for (const item of planned) if (item.register) registry.register(item.tool);

  const spec = agent as AgentSpec;
  const listed = own(spec, "tools");
  let nextSpec: AgentSpec = { ...spec };
  if (addToAgent && Array.isArray(listed)) {
    const names = [...(listed as ToolName[])];
    for (const item of planned) if (!names.includes(item.original.name)) names.push(item.original.name);
    nextSpec = { ...spec, tools: names };
  }
  return {
    tools: registry,
    middleware: Object.freeze([...middleware]),
    agent: nextSpec,
    contributed: planned.map((item) => ({ middlewareIndex: item.middlewareIndex, toolName: item.original.name }))
  };
}

/**
 * Add the tools the `middleware` contribute to an agent definition for `runAgent` or `createOmega`. Tool
 * objects are appended to `tools`; one already there by identity is skipped, and a different tool of the same
 * name fails with `name_clash`. With `tools` absent the result lists just the contributed tools. With
 * `tools: "all"` it throws `tool_access_all`. Returns a new definition and does not change the one given.
 */
export function agentWithMiddlewareTools(
  agent: DefineAgentOptions,
  middleware: readonly RuntimeMiddleware[],
  options?: { readonly approveWrites?: boolean }
): DefineAgentOptions {
  if (typeof agent !== "object" || agent === null || !Array.isArray(middleware) || middleware.length > MAX_MIDDLEWARE) {
    throw new MiddlewareToolsError("invalid_option");
  }
  if (options !== undefined && (typeof options !== "object" || options === null)) throw new MiddlewareToolsError("invalid_option");
  const approveWrites = options === undefined ? true : readBoolean(options, "approveWrites");
  const listed = own(agent, "tools");
  if (listed === "all") throw new MiddlewareToolsError("tool_access_all");
  if (listed !== undefined && !Array.isArray(listed)) throw new MiddlewareToolsError("invalid_option");
  const planned = plan(middleware, undefined, approveWrites);
  const existing = (listed ?? []) as readonly OmegaAgentTool[];
  const appended: ToolDefinition[] = [];
  for (const item of planned) {
    let present = false;
    for (const entry of existing) {
      if (typeof entry === "string") {
        if (entry === item.original.name) throw new MiddlewareToolsError("name_clash", item.middlewareIndex);
      } else if (entry === item.original || entry === item.tool || originals.get(entry) === item.original) {
        present = true;
      } else if (entry.name === item.original.name) {
        throw new MiddlewareToolsError("name_clash", item.middlewareIndex);
      }
    }
    if (!present) appended.push(item.tool);
  }
  return { ...agent, tools: [...existing, ...appended] };
}
