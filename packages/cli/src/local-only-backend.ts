/** `OMEGA_LOCAL_ONLY` for a backend that a command names or takes from the chat. Loaded only while the mode is on. */
import type { ModelProvider } from "@omega/core";
import { chatRouteAddress, localOnlyProviderRefusal } from "./chat/durable-turn.js";
import { addedEndpointOf } from "./connect/added-endpoint.js";
import { providerCredential } from "./connect/provider-credential.js";
import { isLocalModelAddress, LOCAL_ONLY_REFUSAL, localOnlyModeOn } from "./local-only.js";

/** Why local-only mode refuses the backend a command names, when its address is known without asking anybody. */
export function localOnlyBackendRefusal(
  backend: string | undefined,
  env: NodeJS.ProcessEnv,
): string | undefined {
  if (backend === undefined || !localOnlyModeOn(env) || backend.trim().toLowerCase() === "echo")
    return undefined;
  if (backend.trim().toLowerCase() === "claude-code") return LOCAL_ONLY_REFUSAL; // Claude Code sends every message on
  const address = chatRouteAddress(backend, undefined, env);
  return address === undefined || isLocalModelAddress(address) ? undefined : LOCAL_ONLY_REFUSAL;
}

/** The same for the provider that was built, which knows where it sends. One that nobody can name is refused; echo sends nothing. */
export function localOnlyResolvedRefusal(
  provider: ModelProvider,
  backend: string | undefined,
  env: NodeJS.ProcessEnv,
): string | undefined {
  if (!localOnlyModeOn(env)) return undefined;
  const isNamed =
    backend !== undefined ||
    addedEndpointOf(provider) !== undefined ||
    providerCredential(provider) !== undefined;
  if (!isNamed) return provider.id === "echo" ? undefined : LOCAL_ONLY_REFUSAL;
  return localOnlyProviderRefusal(provider, backend, env) === undefined
    ? undefined
    : LOCAL_ONLY_REFUSAL;
}
