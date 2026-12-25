/**
 * What `/config` (and `/settings`) shows about the model registry overlay: the active model's context window and
 * where it came from, its compaction settings, and the overlay files. Read-only; nothing here prints a key.
 */
import { modelContextWindow, type ModelContextWindow, type ModelProvider } from "@omega/core";
import {
  effectiveCompactionSettings,
  loadModelRegistry,
  overlaySessionContextWindow,
  type ResolvedCompactionSettings,
} from "../connect/model-registry-overlay.js";
import { DEFAULT_CONTEXT_WINDOW, contextWindowForModel } from "./tui/context-ledger.js";

/** The window a chat measures against. `overlay` is a window the person set in models.json. */
export interface ChatContextWindow extends Omit<ModelContextWindow, "source"> {
  readonly source: ModelContextWindow["source"] | "overlay";
}

/** The window and its source from the same lookup as the context meter, so `/model`, `/context` and it agree. */
export function chatContextWindow(model: string, provider?: ModelProvider, vendor?: string): ChatContextWindow {
  const route = modelContextWindow(provider ?? model);
  const tokens = contextWindowForModel(model, provider, vendor);
  if (overlaySessionContextWindow(model, provider, vendor) !== undefined) return { ...route, tokens, source: "overlay" };
  // A route core does not know: the meter goes by the family in the model's name, else by its own default.
  if (route.source === "default" && tokens !== DEFAULT_CONTEXT_WINDOW) return { ...route, tokens, source: "family" };
  return { ...route, tokens };
}

/** The source of a window in words: a window from models.json names the file. */
export function contextWindowSourceLabel(source: string): string {
  return source === "overlay" ? "models.json" : source;
}

export interface ChatModelRegistryConfigView {
  readonly contextWindow: number;
  /** Where the active context window came from. */
  readonly contextWindowSource: ChatContextWindow["source"];
  readonly compaction: ResolvedCompactionSettings;
  readonly files: readonly {
    readonly layer: "global" | "project";
    readonly path: string;
    readonly errors: number;
    /** A project file in a folder that is not trusted: nothing in it applies. */
    readonly untrusted?: true;
  }[];
  readonly models: number;
  readonly providers: number;
  readonly hidden: number;
}

/**
 * The view for the active model under the session's `vendor` (the provider it runs on; undefined when the session
 * names none). The window and its source come from the same lookup, so they cannot disagree.
 */
export function modelRegistryConfigView(
  model: string,
  provider?: ModelProvider,
  vendor?: string,
): ChatModelRegistryConfigView {
  const registry = loadModelRegistry();
  const window = chatContextWindow(model, provider, vendor);
  return {
    contextWindow: window.tokens,
    contextWindowSource: window.source,
    compaction: effectiveCompactionSettings(model, vendor, registry),
    files: registry.files
      .filter((file) => file.exists)
      .map((file) => ({
        layer: file.layer,
        path: file.path,
        errors: file.errors.length,
        ...(file.untrusted === true ? { untrusted: true as const } : {}),
      })),
    models: registry.models.length,
    providers: registry.providers.length,
    hidden: registry.hide.length + registry.models.filter((entry) => entry.hidden === true).length,
  };
}
