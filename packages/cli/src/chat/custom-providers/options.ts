import { detectProviders } from "../onboarding-wizard.js";
import type { TuiModelOption } from "../tui/types.js";
import { loadCustomProviders } from "./load.js";

export function customProviderOptions(
  env: NodeJS.ProcessEnv = process.env,
  read?: (path: string) => string,
): readonly TuiModelOption[] {
  return loadCustomProviders(env, read).map((p) => {
    const configured = typeof env[p.apiKeyEnv] === "string" && env[p.apiKeyEnv]!.length > 0;
    return {
      vendor: p.id,
      label: p.label,
      defaultModel: p.defaultModel,
      configured,
      via: configured ? "env" : "none",
    } satisfies TuiModelOption;
  });
}

export function customProviderDefaultModel(
  vendor: string,
  env: NodeJS.ProcessEnv = process.env,
  read?: (path: string) => string,
): string | undefined {
  return loadCustomProviders(env, read)
    .find((provider) => provider.id.toLowerCase() === vendor.toLowerCase())
    ?.defaultModel;
}

export function detectAllProviderOptions(
  env: NodeJS.ProcessEnv = process.env,
  read?: (path: string) => string,
): readonly TuiModelOption[] {
  const builtin: readonly TuiModelOption[] = detectProviders(env).map((p) => ({
    vendor: p.vendor,
    label: p.label,
    defaultModel: p.defaultModel,
    configured: p.configured,
    via: p.via,
    ...(p.authMode !== undefined ? { authMode: p.authMode } : {}),
    ...(p.credential !== undefined ? { credential: p.credential } : {}),
  }));
  const builtinIds = new Set(builtin.map((o) => o.vendor.toLowerCase()));
  const custom = customProviderOptions(env, read).filter((o) => !builtinIds.has(o.vendor.toLowerCase()));
  return [...builtin, ...custom];
}
