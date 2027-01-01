import { chatProviderBackendId } from "./chat/provider-catalog-data.js";
import { isLocalModelAddress, LOCAL_ONLY_REFUSAL, localOnlyModeOn } from "./local-only.js";

/** Shared fail-closed guard refusal for commands that can select a remote model route. */
export const OMEGA_LOCAL_ONLY_REFUSAL = LOCAL_ONLY_REFUSAL;

/** Whether local-only mode is enabled in `env`. */
export function localOnlyEnabled(env: NodeJS.ProcessEnv): boolean {
  return localOnlyModeOn(env);
}

/** Where a local server listens when nobody names an address. */
const OWN_ADDRESS: Readonly<Record<string, string>> = {
  ollama: "http://localhost:11434",
  lmstudio: "http://localhost:1234",
};

/**
 * Why local-only mode refuses the route that a command was given, or undefined when it may be used. It is asked before a key is
 * read, and judges by the one policy of `local-only.ts`. A route whose address nobody knows is refused.
 */
export function localOnlyRemoteRefusal(input: {
  readonly env: NodeJS.ProcessEnv;
  readonly provider?: string | undefined;
  readonly baseUrl?: string | undefined;
}): string | undefined {
  if (!localOnlyModeOn(input.env)) return undefined;
  const rawProvider = input.provider?.trim().toLowerCase() ?? "";
  const provider = rawProvider.length === 0 ? "" : chatProviderBackendId(rawProvider, rawProvider);
  if (provider === "echo") return undefined;
  const own = Object.hasOwn(OWN_ADDRESS, provider) ? OWN_ADDRESS[provider] : undefined;
  const envAddress =
    provider === "ollama"
      ? (input.env.OLLAMA_HOST ?? own)
      : provider === "openai"
        ? (input.env.OPENAI_BASE_URL?.trim() || undefined)
        : provider === "anthropic"
          ? (input.env.ANTHROPIC_BASE_URL?.trim() || undefined)
          : provider === "azure"
            ? (input.env.AZURE_OPENAI_ENDPOINT?.trim() || undefined)
            : own;
  const address = input.baseUrl ?? envAddress;
  if (address === undefined || address.trim() === "") return LOCAL_ONLY_REFUSAL;
  const url = /^[a-z][a-z0-9+.-]*:\/\//iu.test(address.trim())
    ? address
    : `http://${address.trim()}`;
  return isLocalModelAddress(url) ? undefined : LOCAL_ONLY_REFUSAL;
}
