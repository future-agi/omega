/**
 * Which tools may return a workflow Command. A local tool declares it with `returnsCommand: true`, an own data property of
 * its definition, and the registry pins that when the tool is registered (or scoped onto a run): the pin is the definition
 * object itself, so changing the property later, or a prototype carrying it, changes nothing. Tools built from a remote
 * source (MCP, A2A, provider or server tools) are built field by field and never carry it. A result never says it.
 */
import type { ToolDefinition } from "./types.js";

const pinned = new WeakSet<object>();

/** Records `tool` as a command-returning tool when it declares `returnsCommand: true` as its own data property. */
export function pinReturnsCommand(tool: ToolDefinition): void {
  if ((typeof tool !== "object" && typeof tool !== "function") || tool === null) return;
  if (Object.getOwnPropertyDescriptor(tool, "returnsCommand")?.value === true) pinned.add(tool);
}

/** True when `tool` was registered declaring `returnsCommand: true`. */
export function toolReturnsCommand(tool: ToolDefinition | undefined): boolean {
  return tool !== undefined && pinned.has(tool);
}
