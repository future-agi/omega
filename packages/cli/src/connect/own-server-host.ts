import { ollamaHostBaseUrl } from "./ollama-host.js";
import { normalizeEnterpriseHost } from "./providers.js";
import { anthropicBaseUrlFromEnv, vendorAtAddress } from "./vendor-metadata.js";

type Values = Readonly<Record<string, string | undefined>>;

/**
 * The host that reads the messages of a chat in the place of the provider: a proxy in ANTHROPIC_BASE_URL, a company's own
 * GitHub. Undefined while they go to the provider itself. The host only: the path of a proxy can hold a secret. `meta` is
 * what was saved with the key or sign-in.
 */
export function ownServerHost(
  vendor: string,
  isSignIn: boolean,
  env: NodeJS.ProcessEnv,
  meta: Values = {},
): string | undefined {
  const value = chosenAddress(vendor, isSignIn, env, meta);
  if (value === undefined || isProvidersOwn(vendor, value)) return undefined;
  for (const whole of [value, `https://${value}`]) {
    if (!URL.canParse(whole)) continue;
    const { host, protocol } = new URL(whole);
    if (host !== "" && /^https?:$/u.test(protocol)) return host;
  }
  return value.replace(/^.*@/u, "").replace(/[/?#].*$/u, "");
}

/**
 * The address in the place of the provider's own, read as the request to it is built (`backend.ts`). saved-key-address.ts
 * has more variables: it asks what might move a saved key, this is where a message goes. A chat does not use
 * OPENROUTER_BASE_URL; and one's own GitLab gives the key for a while, but the messages go to GitLab's cloud.
 */
function chosenAddress(
  vendor: string,
  isSignIn: boolean,
  env: NodeJS.ProcessEnv,
  meta: Values,
): string | undefined {
  switch (vendor) {
    case "openai":
    case "openai-chatgpt":
      // The ChatGPT sign-in never goes to this server.
      return isSignIn ? undefined : env.OPENAI_BASE_URL?.trim() || undefined;
    case "anthropic":
      return anthropicBaseUrlFromEnv(env);
    case "azure":
      return env.AZURE_OPENAI_ENDPOINT?.trim() || undefined;
    case "ollama":
      return ollamaHostBaseUrl(env);
    case "github-copilot":
      try {
        return normalizeEnterpriseHost(meta["enterpriseHost"]?.trim() || env.GH_HOST)?.host;
      } catch {
        return undefined; // a name that cannot be read is passed over: the message goes to GitHub
      }
    default:
      return undefined;
  }
}

/** Whether `address` is the provider's own service, or Ollama where it listens on this computer. */
function isProvidersOwn(vendor: string, address: string): boolean {
  if (vendor === "ollama")
    return /^http:\/\/(?:localhost|127\.0\.0\.1)(?::11434)?(?:\/|$)/iu.test(address);
  return vendorAtAddress(address) === (vendor === "openai-chatgpt" ? "openai" : vendor);
}
