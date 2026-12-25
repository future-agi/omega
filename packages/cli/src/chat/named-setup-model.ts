import { isLocalServerVendor } from "../connect/local-server-probe.js";
import { vendorForBackend } from "../connect/vendor-metadata.js";
import { listedModelId, modelIdTypedForBackend } from "../providers/typed-model-id.js";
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

/** The model of `backend` that `<provider>/<model>` names, or undefined when it names no provider or another one. */
export function modelTypedFor(backend: string, name: string): string | undefined {
  return nameFor(backend, ["--model", name]);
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
  const vendor = vendorForBackend(backend);
  const listed = vendor === undefined ? undefined : listedModelId(vendor, name);
  const another = vendorForBackend(provider) !== undefined;
  // A name without a provider is one of `backend` when its list has it.
  if (chosen === undefined) return another ? undefined : listed;
  // `openai/gpt-4o` is a model of OpenRouter, of a gateway and of a provider that lists it, but no model of Anthropic, and
  // `mistral:7b` is one of a local server.
  const takesAny = vendor === undefined || vendor === "openrouter" || isLocalServerVendor(vendor);
  return listed ?? (another && !takesAny ? undefined : name);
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

/** Whether `args` ask for `backend`: by its name, by a model it has, or both. Undefined when they ask for another one or for none. */
export function askedOf(
  backend: string,
  args: readonly string[],
): { readonly provider: boolean; readonly model?: string } | undefined {
  const chosen = valueAfter(args, "--backend")?.trim();
  const typed = valueAfter(args, "--model")?.trim();
  const name = typed?.toLowerCase() === "auto" ? undefined : typed;
  const prefix = /^([A-Za-z0-9._-]+)[:/]\S/u.exec(name ?? "")?.[1];
  const named = chosen || prefix;
  const provider =
    named !== undefined && chatProviderBackendId(named) === chatProviderBackendId(backend);
  const model = name ? nameFor(backend, args) : undefined;
  return provider || model !== undefined
    ? { provider, ...(model !== undefined ? { model } : {}) }
    : undefined;
}
