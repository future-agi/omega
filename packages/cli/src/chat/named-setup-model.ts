import { vendorForBackend } from "../connect/vendor-metadata.js";
import { modelIdTypedForBackend } from "../providers/typed-model-id.js";
import { augmentArgsWithConfig, loadChatConfig } from "./config.js";
import { chatProviderBackendId, chatProviderCatalogEntryForBackend } from "./provider-catalog.js";
import { valueAfter } from "./utils.js";

/**
 * The model that somebody named for `backend`: with `--model`, else in the settings, else with the provider's variable.
 * Setup inside a chat uses it before the provider's default. Undefined when nobody named one, or named one of another
 * provider.
 */
export function modelNamedFor(
  backend: string,
  args: readonly string[],
  workspaceRoot: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  if (valueAfter(args, "--model")?.trim()) return nameFor(backend, args);
  const saved = withSettings(args, workspaceRoot, env);
  if (valueAfter(saved, "--model")?.trim()) return nameFor(backend, saved);
  const { modelEnv } = chatProviderCatalogEntryForBackend(backend) ?? {};
  return (modelEnv !== undefined ? env[modelEnv]?.trim() : undefined) || undefined;
}

/** The model that `--model` in `args` names for `backend`, or undefined when it names another provider's. */
function nameFor(backend: string, args: readonly string[]): string | undefined {
  const id = chatProviderBackendId(backend);
  const name = valueAfter(args, "--model")?.trim() ?? "";
  const chosen = valueAfter(args, "--backend");
  if (chosen !== undefined && chatProviderBackendId(chosen) !== id) return undefined;
  const [, provider, rest] = /^([A-Za-z0-9._-]+)[:/](\S.*)$/u.exec(name) ?? [];
  if (rest !== undefined && chatProviderBackendId(provider) === id)
    return modelIdTypedForBackend(backend, name) ?? rest;
  if (chosen === undefined) return undefined;
  // `openai/gpt-4o` is a model of OpenRouter and of a gateway, but no model of Anthropic.
  const vendor = vendorForBackend(backend);
  const ofAnother = vendor !== undefined && vendor !== "openrouter" && vendorForBackend(provider);
  return ofAnother ? undefined : name;
}

/** `args` with the saved backend and model; settings that can not be read name none, and the chat's start reports them. */
function withSettings(
  args: readonly string[],
  workspaceRoot: string,
  env: NodeJS.ProcessEnv,
): readonly string[] {
  try {
    return augmentArgsWithConfig(args, loadChatConfig(workspaceRoot, env));
  } catch {
    return args;
  }
}
