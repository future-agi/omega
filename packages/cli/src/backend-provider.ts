import { namedModelRetries, type ModelProvider } from "@omega/core";
import { sayProviderPause, tellChatOfWaits } from "./chat/inner-waits.js";
import { resolveChatBackend } from "./chat/backend-resolution.js"; import { wrapEachDefault } from "./chat/previous-default-model.js";
import { chatProviderVendor } from "./chat/provider-catalog.js";
import { coreRouteProvider } from "./run-spec-file.js";
import { valueAfter } from "./chat/utils.js"; import { saySignInElsewhere } from "./chat/saved-payer.js";
import { parseMaxOutputTokens, withMaxOutputTokens } from "./cli-model-providers.js";
import { overlayBackendUnavailable } from "./connect/model-registry-providers.js"; import { NATIVE_VENDOR_MODEL_HINT, UNKNOWN_PROVIDER_EXIT_CODE, isChatBackendName, isCoreModelVendor, unknownBackendMessage } from "./backend-name-refusal.js";
import { UnknownProviderNameError } from "./provider-name-refusal.js";
import { resolveExplicitMaxRetries } from "./chat/retry-policy.js"; import { wrapCliModelRetry } from "./cli-model-retry.js"; export { wrapCliModelRetry };
/**
 * The provider a `--backend <vendor> [--model <id>]` pair names, or the reason there is none. `exitCode` is set (2, a usage
 * error) when the name is one no command knows, none follows `--backend` or the managed policy refuses the model; else unset.
 */
export type BackendProviderResolution =
  | { readonly ok: true; readonly provider: ModelProvider; readonly model?: string }
  | { readonly ok: false; readonly message: string; readonly exitCode?: typeof UNKNOWN_PROVIDER_EXIT_CODE };

/** How a command words its refusal of a `--backend` name: `no backend` (run, mcp serve) or its own lead (web). */
export interface BackendProviderOptions {
  readonly unknownLead?: string;
  /** Optional public gateway routing hints (`omega_tui` | `omega_eval`, sticky `sessionId`, `evalFlex`). */
  readonly gatewayRouting?: OmegaGatewayRoutingOptions;
}

/**
 * One resolution of `--backend` for every command that takes it (`omega run`, `omega web`,
 * `omega mcp serve`, `omega worker`): the vendors `omega chat` knows (the connect store, Vertex, a
 * gateway), then @omega/core's own `vendor:model` routes (cohere, bedrock, azure, ...) when `--model`
 * names the model. A vendor the chat resolver knows keeps its own message, so a missing key is never
 * turned into an unauthenticated call.
 */
export async function resolveBackendProvider(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  options: BackendProviderOptions = {}
): Promise<BackendProviderResolution> {
  const missing = missingBackendValue(args) ?? badMaxRetries(args);
  if (missing !== undefined) return { ok: false, message: missing, exitCode: UNKNOWN_PROVIDER_EXIT_CODE }; // 2: no name after --backend
  const cap = parseMaxOutputTokens(valueAfter(args, "--max-output-tokens"));
  if (!cap.ok) return { ok: false, message: cap.message };
  const backend = valueAfter(args, "--backend"), localOnly = localOnlyModeOn(env) ? await import("./local-only-backend.js") : undefined;
  const early = localOnly?.localOnlyBackendRefusal(backend, env); // before a sign-in is renewed or a server asked
  if (early !== undefined) return { ok: false, message: early, exitCode: UNKNOWN_PROVIDER_EXIT_CODE };
  const resolution = await resolveUncapped(args, env, options);
  if (!resolution.ok) {
    return resolution.message === LOCAL_ONLY_REFUSAL && resolution.exitCode === undefined
      ? { ...resolution, exitCode: UNKNOWN_PROVIDER_EXIT_CODE }
      : resolution;
  }
  const leavesHere = localOnly?.localOnlyResolvedRefusal(resolution.provider, backend, env);
  if (leavesHere !== undefined) return { ok: false, message: leavesHere, exitCode: UNKNOWN_PROVIDER_EXIT_CODE };
  const refusal = namedBackendRefusal(env, resolution, { backend: valueAfter(args, "--backend"), model: valueAfter(args, "--model") });
  if (refusal !== undefined) return { ok: false, message: refusal, exitCode: UNKNOWN_PROVIDER_EXIT_CODE };
  saySignInElsewhere(resolution.provider, env);
  const retrying = wrapCliModelRetry(resolution.provider, env, namedRetries(args, env), sayProviderPause()); // under the cap, which hides that a provider retries
  return { ...resolution, provider: cap.tokens !== undefined ? wrapEachDefault(retrying, (each) => withMaxOutputTokens(each, cap.tokens!)) : retrying };
}

async function resolveUncapped(args: readonly string[], env: NodeJS.ProcessEnv, options: BackendProviderOptions): Promise<BackendProviderResolution> {
  const routingSurface = options.gatewayRouting !== undefined ? ownField(options.gatewayRouting, "surface") : undefined;
  const routingSessionId = options.gatewayRouting !== undefined ? ownField(options.gatewayRouting, "sessionId") : undefined;
  const effectiveEnv: NodeJS.ProcessEnv = options.gatewayRouting === undefined
    ? env
    : {
        ...env,
        ...(routingSurface !== undefined ? { OMEGA_GATEWAY_SURFACE: routingSurface } : {}),
        ...(routingSessionId !== undefined ? { OMEGA_SESSION_ID: routingSessionId } : {}),
        ...(options.gatewayRouting.evalFlex === true ? { OMEGA_EVAL_FLEX: "1" } : {})
      };
  const resolved = await resolveChatBackend({ env: effectiveEnv }, args);
  if (resolved.ok) return { ok: true, provider: resolved.provider, ...(resolved.model !== undefined ? { model: resolved.model } : {}) };
  const backend = valueAfter(args, "--backend");
  if ((/^unknown custom provider:/i.test(resolved.message) || builtInVendorStandsIn(backend, resolved.message, effectiveEnv)) && chatProviderVendor(backend) === undefined) {
    // A name neither the chat nor @omega/core knows is refused here, before any key is read or request sent.
    if (backend !== undefined && !isChatBackendName(backend, effectiveEnv) && !isCoreModelVendor(backend)) {
      const hint = valueAfter(args, "--model") === undefined ? NATIVE_VENDOR_MODEL_HINT : undefined;
      const message = unknownBackendMessage({ lead: options.unknownLead ?? "no backend", typed: backend, env: effectiveEnv, ...(hint !== undefined ? { hint } : {}) });
      return { ok: false, message, exitCode: UNKNOWN_PROVIDER_EXIT_CODE };
    }
    const core = coreRouteProvider(backend, valueAfter(args, "--model"), effectiveEnv, { maxRetries: resolveExplicitMaxRetries(args, effectiveEnv), onRetry: tellChatOfWaits.onRetry });
    return "provider" in core ? { ok: true, provider: withCoreVendorKey(core.provider, backend, effectiveEnv) } : { ok: false, message: goneProviderMessage(backend ?? "", effectiveEnv, undefined, "run this command again with --model <model>") ?? core.reason };
  }
  return { ok: false, message: resolved.message };
}

/**
 * Why `--backend` names no vendor, or undefined when it names one (or is absent). A blank value or a flag in its place would
 * otherwise read as "no backend" and the command would answer with the echo model; a flag there is not repeated.
 */
export function missingBackendValue(args: readonly string[]): string | undefined {
  const index = args.indexOf("--backend");
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (value !== undefined && value.trim() !== "" && !value.startsWith("-")) return undefined;
  return `--backend needs a vendor, such as openai, anthropic, vertex or ollama (got ${value === undefined ? "nothing" : value.trim() === "" ? "an empty name" : "another flag, not shown"}).`;
}

/** A refused `--backend` name as an error `runMain` (or the command's own catch) maps to exit code 2. */
export function unknownBackendError(message: string): UnknownProviderNameError {
  return new UnknownProviderNameError(message);
}

/** The exit code of a command whose `--backend` provider could not be built: 2 for a refused name or model, else 1. */
export function backendRefusalExitCode(error: unknown): 1 | 2 {
  return error instanceof UnknownProviderNameError || isOmegaCliUsageError(error) ? UNKNOWN_PROVIDER_EXIT_CODE : 1;
}

/** The number given with `--max-retries`, marked as a person's: it then also counts the resend of a silent request. */
function namedRetries(args: readonly string[], env: NodeJS.ProcessEnv): ReturnType<typeof namedModelRetries> | undefined {
  const given = resolveExplicitMaxRetries(args, env);
  return given === undefined ? undefined : namedModelRetries(given);
}

/** Why a given `--max-retries` is no retry count, or undefined when it is one (or is absent): it must not fall back to the default in silence. */
function badMaxRetries(args: readonly string[]): string | undefined {
  if (!args.includes("--max-retries") || resolveExplicitMaxRetries(args, {}) !== undefined) return undefined;
  return "--max-retries needs a whole number from 0 up (0 turns the retry off).";
}

/**
 * Whether `backend` was refused for a models.json entry that is not in use although @omega/core routes a vendor of that
 * name (cohere, bedrock, ...): such an entry never takes the vendor out of service. One line on stderr says which is used.
 */
function builtInVendorStandsIn(backend: string | undefined, refusal: string, env: NodeJS.ProcessEnv): boolean {
  if (backend === undefined || !isCoreModelVendor(backend) || overlayBackendUnavailable(backend, env) !== refusal) return false;
  process.stderr.write(`omega: ${refusal}. Using the built-in ${backend.trim()} instead.\n`);
  return true;
}
// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { isOmegaCliUsageError } from "./cli-strict-flags.js";
import { namedBackendRefusal } from "./model-policy.js";
import { goneProviderMessage } from "./gone-provider.js";
import { namedLoginMethods, oneKeyAnswersFor } from "./sign-in-policy.js";
import type { OmegaGatewayRoutingOptions } from "@omega/model-provider-adapter";
import { ownField } from "./own-fields.js";

/**
 * Says how a vendor that only @omega/core routes is signed in: with the key in its variable, or with the gateway's one key
 * where it has none. A cloud account (bedrock) says it itself.
 */
function withCoreVendorKey(provider: ModelProvider, backend: string | undefined, env: NodeJS.ProcessEnv): ModelProvider {
  const vendor = backend?.trim().toLowerCase();
  if (vendor === undefined || namedLoginMethods(env, vendor) !== undefined) return provider;
  const own = !oneKeyAnswersFor(env, vendor);
  return withProviderCredential(provider, { ...(own ? { vendor, authMode: "apiKey" } : { vendor: "gateway" }), source: "env", place: "env", held: async () => true });
}

import { withProviderCredential } from "./connect/provider-credential.js";
import { LOCAL_ONLY_REFUSAL, localOnlyModeOn } from "./local-only.js";
