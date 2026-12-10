/**
 * Tools that apply to one run only. `app.runWorkflow` and `app.evaluateWorkflow` run a workflow's tools
 * (and its agents' tools) in a scope over the app's registry instead of registering them on the app, so a
 * workflow or team built per request with fresh tool objects runs its own tools, and runs in flight at
 * once each see their own. The scope follows the run's async work (`AsyncLocalStorage`), and a
 * `ToolRegistry` consults it in `get` and `list`, which every lookup in the runtime and the workflow
 * runner goes through, so no runtime code passes it along.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { ToolDefinition, ToolName } from "./types.js";
import { checkRegisteredTool } from "./tool-guards.js";

interface ToolScopeFrame {
  /** The registry these tools extend; another registry in the same run does not see them. */
  readonly registry: object;
  readonly tools: ReadonlyMap<ToolName, ToolDefinition>;
  readonly parent: ToolScopeFrame | undefined;
}

// Unlike workflow tools, runtime-provided editors belong to one agent invocation only. A child
// run starts its own set, including when it shares its parent's registry.
const invocationTools = new AsyncLocalStorage<{ registry: object; tools: Map<string, ToolDefinition> }>();
export function withInvocationTools<T>(registry: object, create: () => ToolDefinition[], run: () => T): T {
  return invocationTools.exit(() => {
    const definitions = create();
    if (!definitions.length) return run();
    for (const tool of definitions) checkRegisteredTool(tool, false);
    return invocationTools.run({ registry, tools: new Map(definitions.map((tool) => [tool.name, tool])) }, run);
  });
}

const frames = new AsyncLocalStorage<ToolScopeFrame>();

/**
 * Runs `run` with `tools` added to `registry` (a `ToolRegistry`, such as an `OmegaRuntime`'s `tools`) for every
 * lookup made by `run` and the async work it starts, so an agent run inside it can name them in `tools`; runs
 * outside it, including ones in flight at the same time, do not see them. A nested scope's tool wins over an
 * outer one of the same name. With no tools, `run` runs as is.
 */
export function runWithScopedTools<T>(registry: object, tools: readonly ToolDefinition[], run: () => T): T {
  if (tools.length === 0) return run();
  for (const tool of tools) { checkRegisteredTool(tool, false); pinReturnsCommand(tool); } // a scoped tool is checked as a registered one is
  const frame: ToolScopeFrame = {
    registry,
    tools: new Map(tools.map((tool) => [tool.name, tool])),
    parent: frames.getStore()
  };
  return frames.run(frame, run);
}

/** Runs `run` outside every tool scope, to read what a registry itself holds. */
export function outsideToolScopes<T>(run: () => T): T {
  return invocationTools.exit(() => frames.exit(run));
}

/** The innermost scoped tool named `name` for `registry`, or undefined. */
export function scopedTool(registry: object, name: ToolName): ToolDefinition | undefined {
  for (let frame = frames.getStore(); frame !== undefined; frame = frame.parent) {
    if (frame.registry !== registry) continue;
    const tool = frame.tools.get(name);
    if (tool !== undefined && offeredFromScope(registry, name, tool)) { noteRegisteredToolName(tool, name); return tool; } // the name a refusal gives it (registered-tool-name.ts)
  }
  const local = invocationTools.getStore();
  return local?.registry === registry ? local.tools.get(name) : undefined;
}

/** Every scoped tool for `registry`, one per name (the innermost), or an empty list outside a scope. */
export function scopedTools(registry: object): ToolDefinition[] {
  const byName = new Map<ToolName, ToolDefinition>();
  for (let frame = frames.getStore(); frame !== undefined; frame = frame.parent) {
    if (frame.registry !== registry) continue;
    for (const [name, tool] of frame.tools) {
      if (!byName.has(name) && offeredFromScope(registry, name, tool)) byName.set(name, tool);
    }
  }
  const local = invocationTools.getStore();
  if (local?.registry === registry) for (const [name, tool] of local.tools) if (!byName.has(name)) byName.set(name, tool);
  return [...byName.values()];
}

// The name a refusal gives a scoped tool whose own `name` only a Proxy's get trap answers. At the end so that no line above it moves.
import { noteRegisteredToolName } from "./registered-tool-name.js";
import { pinReturnsCommand } from "./tool-returns-command.js";

// Tools a registered agent of an app brought, per app registry (framework.ts records them through agentToolsOf).
// Such a tool is offered from a scope over that registry only while the registry itself holds its name, so
// `unregister(name)` withdraws an agent's own copy too. At the end so that no line above it moves.
const registryBoundTools = new WeakMap<object, WeakSet<ToolDefinition>>();

/** Marks every tool in `byOwner` as bound to `registry`'s holding of its name; returns `byOwner` as given. */
export function markRegistryBoundTools<M extends ReadonlyMap<unknown, readonly ToolDefinition[]>>(registry: object, byOwner: M): M {
  let bound = registryBoundTools.get(registry);
  if (bound === undefined) { bound = new WeakSet(); registryBoundTools.set(registry, bound); }
  for (const tools of byOwner.values()) for (const tool of tools) bound.add(tool);
  return byOwner;
}

/** False only for a registry-bound tool whose name `registry` itself (outside every scope) does not hold. */
function offeredFromScope(registry: object, name: ToolName, tool: ToolDefinition): boolean {
  if (registryBoundTools.get(registry)?.has(tool) !== true) return true;
  const get = (registry as { get?: unknown }).get;
  if (typeof get !== "function") return true;
  return outsideToolScopes(() => (get as (name: ToolName) => unknown).call(registry, name)) !== undefined;
}
