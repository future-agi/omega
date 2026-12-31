import { chatProviderBackendId } from "./chat/provider-catalog-data.js";
import { OLLAMA_LOCAL_BASE_URL, ollamaHostBaseUrl } from "./connect/ollama-host.js";

/** Shared fail-closed guard for commands that can select a remote model route. */
export const OMEGA_LOCAL_ONLY_REFUSAL =
  "Remote model routes are disabled by local-only mode (OMEGA_LOCAL_ONLY=1). Choose Ollama/LM Studio or unset OMEGA_LOCAL_ONLY.";

const LOCAL_PROVIDERS = new Set(["echo", "ollama", "lmstudio"]);

export function localOnlyEnabled(env: NodeJS.ProcessEnv): boolean {
  const value = env.OMEGA_LOCAL_ONLY?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

function loopback(baseUrl: string | undefined): boolean {
  if (baseUrl === undefined || baseUrl.trim() === "") return false;
  try {
    const address = /^[a-z][a-z0-9+.-]*:/iu.test(baseUrl) ? baseUrl : `http://${baseUrl}`;
    const host = new URL(address).hostname.toLowerCase();
    return (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host === "[::1]" ||
      host.endsWith(".localhost")
    );
  } catch {
    return false;
  }
}

/** Returns a refusal for a remote route, or undefined when local-only permits it. */
export function localOnlyRemoteRefusal(input: {
  readonly env: NodeJS.ProcessEnv;
  readonly provider?: string | undefined;
  readonly baseUrl?: string | undefined;
}): string | undefined {
  if (!localOnlyEnabled(input.env)) return undefined;
  const rawProvider = input.provider?.trim().toLowerCase();
  const provider =
    rawProvider === undefined || rawProvider.length === 0
      ? undefined
      : chatProviderBackendId(rawProvider, rawProvider);
  if (provider === "echo") return undefined;
  const defaultLocalAddress =
    provider === "ollama"
      ? (ollamaHostBaseUrl(input.env) ?? OLLAMA_LOCAL_BASE_URL)
      : provider === "lmstudio"
        ? "http://localhost:1234"
        : undefined;
  if (
    provider !== undefined &&
    LOCAL_PROVIDERS.has(provider) &&
    loopback(input.baseUrl ?? defaultLocalAddress)
  )
    return undefined;
  if (loopback(input.baseUrl)) return undefined;
  return OMEGA_LOCAL_ONLY_REFUSAL;
}
