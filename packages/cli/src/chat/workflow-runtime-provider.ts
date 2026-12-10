import type { ModelProvider } from "@omega/core";
import { createDeferredToolsProvider } from "./deferred-tools-provider.js";
import type { ChatToolSurface } from "./tool-surface.js";
import { createWorkflowOrganismEntryProvider } from "./workflow-organism-entry-provider.js";

export interface ChatWorkflowProviderRegistry {
  register(provider: ModelProvider): void;
}

/**
 * The tool surface each chat runtime's provider registry was built with. Every later registration
 * on that registry — a `/model` switch, a provider rebind, a recovery — re-wraps the new vendor with
 * the SAME surface, so MCP and forged tools cannot silently turn deferred after the first switch.
 */
const toolSurfaceByRegistry = new WeakMap<ChatWorkflowProviderRegistry, ChatToolSurface>();

export function bindChatToolSurfaceToRegistry(
  registry: ChatWorkflowProviderRegistry,
  surface: ChatToolSurface,
): void {
  toolSurfaceByRegistry.set(registry, surface);
}

export function createChatWorkflowRuntimeProvider(
  provider: ModelProvider,
  toolSurface?: ChatToolSurface,
): ModelProvider {
  if (toolSurface?.mode === "lean") {
    return createDeferredToolsProvider(provider, toolSurface);
  }
  return createWorkflowOrganismEntryProvider(
    toolSurface === undefined ? provider : createDeferredToolsProvider(provider, toolSurface),
  );
}

export function registerChatWorkflowRuntimeProvider(
  registry: ChatWorkflowProviderRegistry,
  provider: ModelProvider,
): void {
  registry.register(createChatWorkflowRuntimeProvider(provider, toolSurfaceByRegistry.get(registry)));
}
