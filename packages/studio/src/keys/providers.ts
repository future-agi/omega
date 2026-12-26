// The model providers Studio knows and how it finds their credentials: one concern. Each provider is reached by the
// model id prefixes core routes by hand (createProviderFromModel: `vertex:`, `google:`, `openai:`, ...), and reads the
// environment variables core reads for it, in core's order. A credential is found by variable NAME: a value is only
// ever checked for being set (and, for Vertex, for naming a readable file, as core requires), never shown or sent. A
// key given for the session is set as the provider's `sessionVariable`, the first one core reads, so runs use it.
// A model id with another prefix, or none (a model the project's own code provides), is not Studio's to ask about.

import { accessSync, constants, statSync } from "node:fs";
import { VERTEX_CREDENTIAL_ENV_KEYS } from "@omega/core";
import type { StudioCredentialKind, StudioCredentialVariable, StudioModelProvider } from "@omega/studio-protocol";

/** How a key is checked: one cheap request that needs it. */
export type StudioKeyCheckRoute =
  | { readonly kind: "bearer"; readonly url: string }
  | { readonly kind: "anthropic"; readonly url: string }
  | { readonly kind: "service-account" };

export interface StudioProviderDefinition extends StudioModelProvider {
  /** Model id prefixes (before the colon) that reach this provider. */
  readonly prefixes: readonly string[];
  /** The variables core reads, first one first. */
  readonly variables: readonly string[];
  /** The variable a session key is set as. */
  readonly sessionVariable: string;
  /** The line that sets a credential when none of the variables is set (setupCommandFor names the right one otherwise). */
  readonly setupCommand: string;
  /** What the setup line asks for, in its placeholder (`<your OpenAI API key>`). */
  readonly setupValue: string;
  readonly check: StudioKeyCheckRoute;
}

const apiKey = (
  id: string, name: string, keyLabel: string, prefixes: readonly string[], variables: readonly string[], check: StudioKeyCheckRoute
): StudioProviderDefinition => ({
  id, name, keyLabel, credential: "api-key", prefixes, variables, sessionVariable: variables[0]!,
  setupCommand: `export ${variables[0]}=<your ${keyLabel}>`, setupValue: `<your ${keyLabel}>`, check
});

/** Every provider Studio detects, in the order the page lists them. Base URLs and variables mirror core's routes. */
export const STUDIO_PROVIDERS: readonly StudioProviderDefinition[] = [
  {
    id: "vertex", name: "Google Vertex AI", keyLabel: "service-account key file (its path on this machine)", credential: "service-account-file",
    prefixes: ["vertex"], variables: [...VERTEX_CREDENTIAL_ENV_KEYS], sessionVariable: VERTEX_CREDENTIAL_ENV_KEYS[0],
    setupCommand: "export GOOGLE_APPLICATION_CREDENTIALS=<path to a service-account key file>", setupValue: "<path to a service-account key file>",
    check: { kind: "service-account" }
  },
  apiKey("google", "Google Gemini API", "Gemini API key", ["google", "gemini"], ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    { kind: "bearer", url: "https://generativelanguage.googleapis.com/v1beta/openai/models" }),
  apiKey("openai", "OpenAI", "OpenAI API key", ["openai"], ["OPENAI_API_KEY"], { kind: "bearer", url: "https://api.openai.com/v1/models" }),
  apiKey("anthropic", "Anthropic", "Anthropic API key", ["anthropic", "claude"], ["ANTHROPIC_API_KEY"],
    { kind: "anthropic", url: "https://api.anthropic.com/v1/models" }),
  apiKey("groq", "Groq", "Groq API key", ["groq"], ["GROQ_API_KEY"], { kind: "bearer", url: "https://api.groq.com/openai/v1/models" }),
  apiKey("openrouter", "OpenRouter", "OpenRouter API key", ["openrouter"], ["OPENROUTER_API_KEY"], { kind: "bearer", url: "https://openrouter.ai/api/v1/key" }),
  apiKey("xai", "xAI", "xAI API key", ["xai", "grok"], ["XAI_API_KEY"], { kind: "bearer", url: "https://api.x.ai/v1/models" }),
  apiKey("deepseek", "DeepSeek", "DeepSeek API key", ["deepseek"], ["DEEPSEEK_API_KEY"], { kind: "bearer", url: "https://api.deepseek.com/v1/models" }),
  apiKey("mistral", "Mistral", "Mistral API key", ["mistral"], ["MISTRAL_API_KEY"], { kind: "bearer", url: "https://api.mistral.ai/v1/models" })
];

export function studioProvider(id: string): StudioProviderDefinition | undefined {
  return STUDIO_PROVIDERS.find((provider) => provider.id === id);
}

/** The provider a model id reaches by its prefix, or undefined (no prefix, or one Studio does not route). */
export function studioProviderOfModel(model: string): StudioProviderDefinition | undefined {
  const colon = model.indexOf(":");
  if (colon <= 0) return undefined;
  const prefix = model.slice(0, colon).toLowerCase();
  return STUDIO_PROVIDERS.find((provider) => provider.prefixes.includes(prefix));
}

/** The provider as the page names it; `own`: the address runs send its key to, when that is not the provider (key-check.ts ownKeyAddress). */
export function publicProvider(provider: StudioProviderDefinition, own?: string): StudioModelProvider {
  return { id: provider.id, name: provider.name, keyLabel: own === undefined ? provider.keyLabel : `API key for ${own}`, credential: provider.credential as StudioCredentialKind };
}

type Env = Readonly<Record<string, string | undefined>>;

/** Whether a variable holds a usable credential: set and not blank; for a service-account file, naming a readable file. */
export function usableCredential(provider: StudioProviderDefinition, value: string | undefined): boolean {
  const given = value?.trim();
  if (given === undefined || given === "") return false;
  if (provider.credential !== "service-account-file") return true;
  try {
    if (!statSync(given).isFile()) return false;
    accessSync(given, constants.R_OK);
    return true;
  } catch { return false; }
}

/** The provider's variables by name, set or not, as `env` holds them. */
export function credentialVariables(provider: StudioProviderDefinition, env: Env): StudioCredentialVariable[] {
  return provider.variables.map((name) => ({ name, set: (env[name]?.trim() ?? "") !== "" }));
}

/** The variable core reads the provider's credential from: the first one that is set, or undefined. */
function firstSet(provider: StudioProviderDefinition, env: Env): string | undefined {
  return provider.variables.find((name) => (env[name]?.trim() ?? "") !== "");
}

/**
 * Whether `env` has a credential runs can use, read as core reads it: the FIRST variable that is set is the one core
 * uses (a set Vertex variable naming a missing file fails the run, even when a later one names a good file).
 */
export function environmentReady(provider: StudioProviderDefinition, env: Env): boolean {
  const first = firstSet(provider, env);
  return first !== undefined && usableCredential(provider, env[first]);
}

/**
 * The setup line that makes runs find a credential, read as core reads the variables: with none set, the provider's
 * usual line; with one set that holds no usable credential, a line for THAT variable, because core reads it first and
 * setting a later one would change nothing (OMEGA_VERTEX_CREDS naming a missing file, say).
 */
export function setupCommandFor(provider: StudioProviderDefinition, env: Env): string {
  const first = firstSet(provider, env);
  return first === undefined || usableCredential(provider, env[first]) ? provider.setupCommand : `export ${first}=${provider.setupValue}`;
}
