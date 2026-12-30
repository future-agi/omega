/** Small parts of live-controller.ts that need nothing of its state. */
import type { ConnectVendor } from "../../connect/store.js";
import { vendorEnvApiKey } from "../../connect/vendor-metadata.js";
import { checkSignIn, commandSignInRefusal } from "../../sign-in-policy.js";
import { helperOfRequest, type TeamWatchEvent } from "../../society/member-watch.js";
import { detectAllProviderOptions } from "../custom-providers.js";
import { keyHomes } from "../key-homes.js";
import { loadManagedSettings, managedModelRefusal } from "../managed-settings.js";
import type { ModelCallRecord } from "../model-call-account.js";
import { priceModelCalls } from "../model-call-cost.js";
import { CHAT_PLAN_BILLED_REASON } from "../turn-cost.js";
import { safeTuiText } from "./error-safety.js";
import type { TuiResolvedProviderRebind } from "./provider-rebind.js";
import type { TuiModelOption } from "./types.js";
import { LocalSandbox } from "@omega/core";

/** Extract `--org <value>` or `--org=<value>` from chat launch args. */
export function launchOrgArgValue(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--org" && i + 1 < args.length) {
      const next = args[i + 1]?.trim();
      return next && !next.startsWith("-") ? next : undefined;
    }
    if (arg?.startsWith("--org=")) {
      const value = arg.slice("--org=".length).trim();
      return value.length > 0 ? value : undefined;
    }
  }
  return undefined;
}

/** Enforce both managed model policy and managed login policy (allowedProviders + login method + org) on credential rebind. */
export function managedCredentialRebindRefusal(
  env: NodeJS.ProcessEnv,
  rebind: TuiResolvedProviderRebind,
  action?: string,
  args?: readonly string[],
  /** `typed`: the name of the model as it was asked for. `chatVendor`: whose credential the chat uses now. */
  {
    typed,
    chatVendor,
  }: { readonly typed?: string | undefined; readonly chatVendor?: string | undefined } = {},
): string | undefined {
  const modelRefusal = managedModelRefusal(env, rebind.model, rebind.vendor, action, typed);
  if (modelRefusal !== undefined) return modelRefusal;
  const loaded = loadManagedSettings(env);
  if (loaded.failClosed === true) {
    return `${action ?? "Model selection"} is blocked because managed settings failed closed.`;
  }
  if (rebind.source === "claude-code") return commandSignInRefusal(env, rebind.vendor); // the same as where it is resolved
  const loginCheck = checkSignIn(loaded.settings, env, {
    provider: rebind.provider,
    asked: rebind.vendor,
    named: chatVendor !== rebind.vendor,
    method: rebind.loginMethod,
    org: args !== undefined ? launchOrgArgValue(args) : undefined,
  });
  return loginCheck.allowed ? undefined : loginCheck.reason;
}

/** The environment variable that holds a key of `vendor`, if one is set. */
export function environmentKeyName(vendor: string, env: NodeJS.ProcessEnv): string | undefined {
  if (vendor === "gateway" || vendor === "future-agi") {
    return ["OMEGA_MODEL_API_KEY", "AGENTCC_API_KEY"].find(
      (name) => (env[name]?.trim() ?? "") !== "",
    );
  }
  return vendorEnvApiKey(vendor as ConnectVendor, env)?.envVar;
}

/** With a profile saved by `omega profiles use`: a provider whose key is in its home is configured, as the chat reads it first. */
export function withKeysOfSavedProfile(
  found: readonly TuiModelOption[],
  env: NodeJS.ProcessEnv,
  homes: ReturnType<typeof keyHomes>,
): readonly TuiModelOption[] {
  const { own, base, profile } = homes; // as at the start of the chat, whatever `omega profiles use` saves in another window
  if (own === base) return found;
  const saved = detectAllProviderOptions({ ...env, OMEGA_PROFILE: profile }).filter(
    (option) => option.via === "connect",
  );
  return found.map((option) => saved.find(({ vendor }) => vendor === option.vendor) ?? option);
}

/** Said once in a chat whose scheduled-task file cannot be read; the scheduler goes on trying. */
export function schedulesUnreadableText(error: unknown): string {
  const reason = safeTuiText(error instanceof Error ? error.message : String(error)).trim();
  return `⏰ ${reason.charAt(0).toUpperCase()}${reason.slice(1)}. None of the saved ones runs until Omega can read the file; it keeps trying.`;
}

/** Hands a `/secret` value to the chat's shell. `false`: this shell takes none, as in a run in a container of its own. */
export function giveChatSecret(shell: LocalSandbox, name: string, value: string): boolean {
  const taking = shell as LocalSandbox & { setChatSecret?: (name: string, value: string) => void };
  if (taking.setChatSecret === undefined) return false;
  taking.setChatSecret(name, value);
  return true;
}

/** One request for the screen: whose it was and what the provider reported for it. */
export function teamUsage(call: ModelCallRecord): TeamWatchEvent {
  const of = helperOfRequest(call.agentId);
  const { usd, unpricedReason } = priceModelCalls([call]);
  const { inputTokens, outputTokens, cacheReadInputTokens = 0 } = call.usage;
  const counted = (inputTokens ?? 0) + (outputTokens ?? 0) > 0; // no request takes nothing: 0 is what stands there when the provider did not say
  return {
    kind: "usage",
    at: Date.now(),
    model: call.model,
    ...(counted && inputTokens !== undefined ? { inputTokens } : {}),
    ...(counted && outputTokens !== undefined ? { outputTokens } : {}),
    cachedTokens: cacheReadInputTokens,
    ...(of !== undefined ? { of } : {}),
    ...(counted && usd !== undefined ? { usd } : {}),
    ...(unpricedReason === CHAT_PLAN_BILLED_REASON ? { planPays: true } : {}),
  };
}
