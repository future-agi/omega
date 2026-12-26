import { anthropicBaseUrlFromEnv, VENDOR_PROFILES } from "../connect/vendor-metadata.js";
import { loadCustomProviders } from "./custom-providers/with-overlay.js";
import { localOnlyEnabled } from "../local-only-rule.js";
import { remoteChatRouteBlockReason } from "./durable-turn.js";
import type { TuiModelOption } from "./tui/types.js";

/** Whether local-only mode refuses the model route of `vendor`; `--model auto` does not choose such a route. */
export function localOnlyRefusesRoute(
  vendor: string,
  option: TuiModelOption | Pick<TuiModelOption, "authMode">,
  env: NodeJS.ProcessEnv,
): boolean {
  if (!localOnlyEnabled(env)) return false;
  if (
    Object.entries(VENDOR_PROFILES).some(
      ([name, { keyless }]) => name === vendor && keyless === true,
    )
  )
    return false;
  const address = routeAddress(vendor, option, env);
  return (
    remoteChatRouteBlockReason({ address, env, ...("via" in option ? { option } : {}) }) !==
    undefined
  );
}

/**
 * The address a person set for the model route of `vendor`: `OPENAI_BASE_URL`, `ANTHROPIC_BASE_URL`,
 * `OMEGA_MODEL_BASE_URL`, or a custom provider's own. Undefined when none is set, for a subscription sign-in, which goes
 * to its vendor, and for a route the model list does not know. A ChatGPT sign-in beside `OPENAI_API_KEY` and
 * `OPENAI_BASE_URL` is not used: the key goes to that address (`resolveConnectBackend`). `openai-chatgpt` uses neither
 * the key nor the address: its sign-in always goes to OpenAI.
 */
export function routeAddress(
  vendor: string,
  option: Pick<TuiModelOption, "authMode"> | undefined,
  env: NodeJS.ProcessEnv,
): string | undefined {
  if (option === undefined || vendor === "openai-chatgpt") return undefined;
  const kind = Object.entries(VENDOR_PROFILES).find(([name]) => name === vendor)?.[1].kind;
  const keyIsUsed = kind === "openai-responses" && Boolean(env.OPENAI_API_KEY?.trim());
  if (option.authMode === "oauth" && !keyIsUsed) return undefined;
  if (vendor === "gateway") return env.OMEGA_MODEL_BASE_URL?.trim() || undefined;
  if (kind === "openai-responses") return env.OPENAI_BASE_URL?.trim() || undefined;
  if (kind === "anthropic") return anthropicBaseUrlFromEnv(env) || undefined;
  if (kind !== undefined) return undefined;
  return loadCustomProviders(env).find(({ id }) => id.toLowerCase() === vendor.toLowerCase())
    ?.baseUrl;
}
