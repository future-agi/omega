/**
 * A {@link ToolRegistry} that reads its tools from another registry at every lookup, so tools added to
 * that source later (a toolkit's `forge_tool` and `compose_tool` add to theirs while the agent runs) are
 * offered and callable without a copy. `createOmega({ tools })` and `runAgent` wrap a toolkit's
 * `registry` in one. Input validation, unknown-tool results and timing come from `ToolRegistry`
 * itself, so a tool registered late is checked like any other.
 */
import { ToolRegistry, type ToolRegistryOptions } from "./tools.js";
import { declaredField } from "./declared-field.js";
import { noteServedToolName } from "./registered-tool-name.js";
import { pinReturnsCommand } from "./tool-returns-command.js";
import type { ToolDefinition, ToolName } from "./types.js";

/** A registry another part of Omega adds tools to, such as `FullAccessToolkit.registry`. */
export interface LiveToolSource {
  register(tool: ToolDefinition): unknown;
  /** Removes a tool from the source; returns `true` if the tool was removed. */
  unregister?(name: ToolName): boolean;
  get(name: ToolName): ToolDefinition | undefined;
  list(names?: readonly ToolName[]): ToolDefinition[];
}

export class LiveToolRegistry extends ToolRegistry {
  constructor(
    /** The registry every lookup reads and every `register` writes. */
    readonly source: LiveToolSource,
    options: ToolRegistryOptions = {}
  ) {
    super(options);
  }

  /** Registers into the source, which keeps its own rules (a duplicate name throws there). */
  override register(tool: ToolDefinition): this {
    this.source.register(tool); pinReturnsCommand(tool);
    return this;
  }

  /** Removes a tool through the source. Returns `false` if the source does not support removal. */
  override unregister(name: ToolName): boolean {
    const unregister = declaredField(this.source, "unregister");
    return typeof unregister === "function" && unregister.call(this.source, name) === true;
  }

  // `get` and `list` come from ToolRegistry, so a run's scoped tools (app.runWorkflow) apply here too.
  protected override registeredTool(name: ToolName): ToolDefinition | undefined {
    const tool = this.source.get(name);
    // The name a refusal may give it: the one it is registered under only if it is served under that name (registered-tool-name.ts, lead ruling 435 (d)).
    if ((typeof tool === "object" && tool !== null) || typeof tool === "function") noteServedToolName(tool, name);
    return tool;
  }

  protected override registeredTools(): ToolDefinition[] {
    return this.source.list();
  }
}

/** True for a registry-like object that is not itself a `ToolRegistry`, such as a toolkit's registry. */
export function isLiveToolSource(value: unknown): value is LiveToolSource {
  if (value instanceof ToolRegistry || typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const candidate = value as Partial<Record<keyof LiveToolSource, unknown>>;
  return typeof candidate.register === "function" && typeof candidate.get === "function" && typeof candidate.list === "function";
}
