import { chatProviderBackendId, chatProviderDefaultModel } from "./provider-catalog.js";
import { defaultModelForVendor, vendorForBackend } from "../connect/backend.js";

/**
 * Omega's earlier default models: provider, model, and the day the provider ends it when the provider has named one.
 * `omega login` and `omega setup` used to save the default like a choice, so these ids sit in the settings of people
 * who never picked a model. Add the old id here when a default in `connect/vendor-metadata.ts` changes. The last row of a
 * provider is its default in 1.9.0.
 */
const OLD_DEFAULT_MODELS: readonly (readonly [backend: string, model: string, endsOn?: string])[] =
  [
    ["anthropic", "claude-sonnet-4-6"],
    ["anthropic", "claude-opus-5-5"],
    ["openai", "gpt-5.6-terra"],
    ["openai", "gpt-4o", "2027-01-14"],
    ["openai-chatgpt", "gpt-5.6-terra", "2026-12-23"], // OpenAI's API keeps it
    ["google", "gemini-2.5-flash"],
    ["google", "gemini-3.5-flash-lite"],
    ["openrouter", "openai/gpt-4o-mini", "2027-01-14"],
    ["qwen", "qwen-max", "2027-03-01"],
    ["zai", "glm-4.6"],
    ["poe", "Claude-Sonnet-4.5"],
    ["deepseek", "deepseek-chat", "2026-07-24"],
    ["moonshot", "kimi-k2-0711-preview", "2026-05-25"],
    ["nvidia", "meta/llama-3.3-70b-instruct", "2026-08-26"],
    ["together", "meta-llama/Llama-3.3-70B-Instruct-Turbo", "2026-10-22"],
    ["fireworks", "accounts/fireworks/models/gpt-oss-120b", "2026-11-30"],
    ["upstage", "solar-pro2", "2026-10-30"],
    ["sarvam", "sarvam-30b", "2026-12-23"],
    ["sambanova", "Meta-Llama-3.3-70B-Instruct", "2026-11-17"],
    ["doubleword", "openai/gpt-oss-20b", "2026-10-30"],
    ["apertis", "gpt-4o-mini", "2027-01-14"],
    ["github-copilot", "gpt-4o"], // no day: what OpenAI ends says nothing about GitHub's server
  ];

/** Whether `model` is what Omega uses for `backend` when nobody names a model, signed in with a key or an account. */
export function isOmegaDefaultModel(backend: string, model: string): boolean {
  const vendor = vendorForBackend(backend);
  return (
    model === chatProviderDefaultModel(backend) ||
    (vendor !== undefined && model === defaultModelForVendor(vendor, "oauth"))
  );
}

/** An earlier Omega default that is not the default any more, or undefined. `ended`: the provider's last day is over. */
export function oldDefaultModel(
  backend: string,
  model: string,
  now: Date = new Date(),
): { readonly ended: boolean } | undefined {
  const id = chatProviderBackendId(backend);
  const old = OLD_DEFAULT_MODELS.find((row) => row[0] === id && row[1] === model.trim());
  if (old === undefined || model.trim() === chatProviderDefaultModel(id)) return undefined;
  return { ended: old[2] !== undefined && old[2] <= now.toISOString().slice(0, 10) };
}

/** The default of version 1.9.0, for a person who used Omega before it remembered the default it ran on. */
export function defaultModelIn190(backend: string): string | undefined {
  return OLD_DEFAULT_MODELS.filter((row) => row[0] === backend).at(-1)?.[1];
}
