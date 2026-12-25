/**
 * `omega doctor --online` for the providers that the person added: one `GET <their address>/models` each, which is never
 * a charged request, with the key sent as a chat sends it and only to that address (no redirect is followed). The answer
 * is lines for standard error: the report on standard output knows vendors only, and scripts read it.
 */
import { ANTHROPIC_MESSAGES_VERSION, globalModelFetch } from "@omega/core";
import { ownProviderKeyRefusal } from "../chat/own-provider-key-refusal.js";
import type { CustomProviderDef } from "../chat/custom-providers/types.js";
import { loadCustomProviders } from "../chat/custom-providers/with-overlay.js";
import { connectedAddress, loadModelRegistry } from "../connect/model-registry-overlay.js";
import {
  overlayProviderHeaders,
  overlayProviderInactiveReason,
  overlayProviderKey,
} from "../connect/model-registry-providers.js";
import {
  isVariableNameNotKey,
  maskCaughtErrorText,
  maskEchoedValue,
} from "../environment-variable-name.js";
import { modelNetworkErrorSentence } from "../model-network-error.js";
import { liveCheckCustomModelsUrl } from "../providers/live-key-check.js";

const TIMEOUT_SECONDS = 10;

/**
 * One line for each added provider, without a key in it; none when the person added no provider. It never throws: a file
 * that cannot be read is said in a line, and the report that people run because something is broken still comes.
 */
export async function checkOwnProvidersOnline(
  env: NodeJS.ProcessEnv,
  customFetch?: typeof fetch,
): Promise<readonly string[]> {
  try {
    return await checkEach(env, customFetch);
  } catch (error) {
    return [`the providers you added were not checked: ${whyNot(error)}`];
  }
}

function whyNot(error: unknown): string {
  return maskCaughtErrorText(error, error instanceof Error ? error.message : String(error));
}

async function checkEach(
  env: NodeJS.ProcessEnv,
  customFetch: typeof fetch | undefined,
): Promise<readonly string[]> {
  const own = loadCustomProviders(env);
  const registry = loadModelRegistry({ env });
  const unused = registry.providers.flatMap((provider) => {
    if (own.some((used) => used.id.toLowerCase() === provider.id.toLowerCase())) return [];
    const why = overlayProviderInactiveReason(provider, registry, env);
    return why === undefined
      ? []
      : [`${maskEchoedValue(provider.id)} is not in use, so it was not checked: ${why}.`];
  });
  if (own.length > 0 && env.OMEGA_OFFLINE === "1") {
    const names = own.map((provider) => maskEchoedValue(provider.id)).join(", ");
    return [`the providers you added (${names}) were not checked: OMEGA_OFFLINE=1 is set.`];
  }
  const checked = await Promise.all(
    own.map((provider) =>
      checkOne(provider, env, customFetch).catch(
        (error: unknown) => `${maskEchoedValue(provider.id)} was not checked: ${whyNot(error)}`,
      ),
    ),
  );
  const unread = registry.errors.map(
    (error) => `the providers in a file with an error were not checked: ${maskEchoedValue(error)}`,
  );
  return [...checked, ...unused, ...unread];
}

async function checkOne(
  provider: CustomProviderDef,
  env: NodeJS.ProcessEnv,
  customFetch: typeof fetch | undefined,
): Promise<string> {
  const anthropic = provider.kind === "anthropic";
  const baseUrl = provider.baseUrl ?? (anthropic ? "https://api.anthropic.com" : "");
  const name = maskEchoedValue(`${provider.id} (${connectedAddress(baseUrl)})`);
  const url = liveCheckCustomModelsUrl(anthropic ? "anthropic" : "openai", baseUrl);
  if (url === undefined) return `${name} was not checked: its address is no http or https address.`;

  let key: string;
  if (provider.keyless === true || provider.credentialRef !== undefined) {
    const stored = await overlayProviderKey(provider, env);
    if (!stored.ok) return `${name} was not checked. ${maskEchoedValue(stored.reason)}`;
    key = stored.key;
  } else {
    key = env[provider.apiKeyEnv]?.trim() ?? "";
    if (key === "") {
      return isVariableNameNotKey(provider.apiKeyEnv)
        ? `${name} was not checked: it has no key here. Set $${provider.apiKeyEnv}, then run this again.`
        : `${name} was not checked: the variable name saved for its key looks like a key, so it is not shown. Put the NAME of the variable there.`;
    }
  }

  let status: number;
  try {
    const headers = new Headers(
      anthropic ? { "anthropic-version": ANTHROPIC_MESSAGES_VERSION } : {},
    );
    if (key !== "" && anthropic) headers.set("x-api-key", key);
    if (key !== "" && !anthropic) headers.set("authorization", `Bearer ${key}`);
    for (const [header, value] of Object.entries(overlayProviderHeaders(provider, env) ?? {})) {
      headers.set(header, value);
    }
    const response = await (customFetch ?? globalModelFetch())(url, {
      method: "GET",
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_SECONDS * 1000),
    });
    status = response.status;
    await response.body?.cancel().catch(() => undefined);
  } catch (error) {
    const why =
      modelNetworkErrorSentence(error, env) ??
      (error instanceof Error && error.name === "TimeoutError"
        ? `There was no answer in ${TIMEOUT_SECONDS} s. Check that the server runs and that the address is right.`
        : "The request failed. Check that the address is right.");
    return `${name} cannot be reached. ${why}`;
  }
  if (status >= 200 && status < 300) {
    return `${name} answers${key === "" ? "" : ", and it did not refuse the key"}.`;
  }
  const refusal = status === 401 ? ownProviderKeyRefusal(provider.id, env) : undefined;
  if (refusal !== undefined) return `${refusal.refused} ${refusal.inShell}`;
  return `${name} answers, but not with its list of models (HTTP ${status}), so the key was not checked. A chat may still work.`;
}
