/**
 * Shared managed-policy launch preflight for both the interactive Ink TUI and classic/line-mode chat.
 *
 * Ensures fail-closed handling of malformed admin files, model allowlists, login/provider/org policy,
 * permission mode locks, `--permission-profile`, and `--sandbox-network` flags are enforced identically
 * across both surfaces before a session starts.
 */
import { existsSync } from "node:fs";
import type { ModelProvider } from "@omega/core";
import { loadGatewayAuth } from "../gateway-auth-store.js";
import { loadChatConfig, projectChatConfigPath } from "./config.js";
import {
  checkManagedLoginPolicy,
  checkManagedModePolicy,
  checkManagedModelPolicy,
  inferActiveManagedLoginMethod,
  loadManagedSettings,
  matchesPolicyPattern,
  normalizeSandboxNetworkPolicy,
  type LoadedManagedSettings,
  type ManagedLoginMethod,
} from "./managed-settings.js";
import { launchRequestsFullAccess, type ChatPermissionMode } from "./operator-state.js";
import { chatProviderBackendId } from "./provider-catalog.js";
import { requestedChatBackend } from "./requested-backend.js";
import { resolvePermissionProfile, type PermissionProfile } from "./permission-profiles.js";
import type { ChatSandboxPolicyOptions } from "./sandbox-policy.js";
import { anthropicBaseUrlFromEnv } from "../connect/vendor-metadata.js";

export interface ManagedLaunchEvaluationInput {
  readonly args: readonly string[];
  readonly workspaceRoot: string;
  readonly env: NodeJS.ProcessEnv;
  readonly resolvedModel?: string;
  readonly resolvedVendor?: string;
  /** The resolved startup. It names the provider when the launch arguments do not (a saved backend, `--model auto`). */
  readonly started?: StartedChatRoute;
  readonly loginMethod?: ManagedLoginMethod;
  /** True when evaluating before full startup runtime resolves model/provider (e.g. before TUI entry). */
  readonly preflightOnly?: boolean;
}

interface StartedChatRoute {
  readonly requestedBackend: string | undefined;
  readonly impliedBackend?: string;
  /** Set when `--model <provider>/<model>` named the route, with the provider whose key answers and what it is. */
  readonly modelRoute?: unknown;
  readonly resolvedCredentialVendor?: string;
  readonly loginMethod?: ManagedLoginMethod;
  readonly provider: Pick<ModelProvider, "route">;
  /** The name typed or saved, when the session runs another id for it (`opus`). */
  readonly requestedModel?: string;
}

/** The provider a started session sends to: its backend (flag or saved config), else the one its route names. */
function startedModelProvider(started: StartedChatRoute): string | undefined {
  const backend = started.requestedBackend ?? started.impliedBackend;
  return backend !== undefined
    ? chatProviderBackendId(backend)
    : started.provider.route?.providerId;
}

/** The providers an allowlist names outright (`together/*`, `anthropic:claude-*`). */
function allowlistedProviders(allowlist: readonly string[] = []): readonly string[] {
  return allowlist
    .map((rule) => /^\s*([^*/:]+)[/:]/u.exec(rule)?.[1])
    .filter((provider) => provider !== undefined);
}

/** The words before a slash in `--model` that an allowlist rule can repeat, and the provider each one stands for. */
const TYPED_PROVIDER_WORDS: Readonly<Record<string, string>> = {
  gemini: "google",
  claude: "anthropic",
};

/**
 * Whether an allowlist rule permits a model as it was typed, as in 1.9.0: a rule that starts with `gemini/` or `claude/`
 * for a `--model` that starts with the same word. Only when that provider's own service answers, and no denylist rule is
 * about the model.
 */
function permittedAsTyped(
  { models }: LoadedManagedSettings["settings"],
  typed: string | undefined,
  input: ManagedLaunchEvaluationInput,
): boolean {
  const word = /^([a-z]+)\//u.exec(typed?.toLowerCase() ?? "")?.[1] ?? "";
  const route = input.started?.provider.route;
  if (typed === undefined || route === undefined || !Object.hasOwn(TYPED_PROVIDER_WORDS, word))
    return false;
  const address = word === "claude" ? anthropicBaseUrlFromEnv(input.env) : undefined;
  if (
    route.providerId !== TYPED_PROVIDER_WORDS[word] ||
    route.endpointId !== "api" ||
    (address !== undefined && address !== "https://api.anthropic.com")
  ) {
    return false;
  }
  const denies = { models: { denylist: models?.denylist ?? [] } };
  return (
    models?.allowlist?.some(
      (rule) =>
        rule.trim().toLowerCase().startsWith(`${word}/`) && matchesPolicyPattern(rule, typed),
    ) === true &&
    [typed, route.modelId].every(
      (id) => checkManagedModelPolicy(denies, id, route.providerId).allowed,
    )
  );
}

export type ManagedLaunchEvaluationResult =
  | {
      readonly ok: true;
      readonly managed: LoadedManagedSettings;
      readonly profile?: PermissionProfile;
      readonly sandboxPolicyOptions: ChatSandboxPolicyOptions;
      readonly requestedMode?: ChatPermissionMode;
    }
  | {
      readonly ok: false;
      readonly blockedByManagedSettings: boolean;
      readonly reason: string;
    };

export function launchArgValue(args: readonly string[], flagName: string): string | undefined {
  const eqPrefix = `${flagName}=`;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg.startsWith(eqPrefix)) return arg.slice(eqPrefix.length).trim() || undefined;
    if (arg === flagName && args[i + 1] !== undefined && !args[i + 1]!.startsWith("-")) {
      return args[i + 1]!.trim() || undefined;
    }
  }
  return undefined;
}

function parseExplicitMode(raw: string | undefined): ChatPermissionMode | undefined {
  if (raw === "default" || raw === "auto-edit" || raw === "plan" || raw === "full-access") {
    return raw;
  }
  return undefined;
}

/** Whether a saved backend or a gateway may answer for `--model <provider>/<model>`. The started session tells. */
function savedRouteMayAnswer({ env, workspaceRoot }: ManagedLaunchEvaluationInput): boolean {
  return (
    Boolean(env["AGENTCC_API_KEY"]?.trim()) ||
    existsSync(projectChatConfigPath(workspaceRoot)) ||
    loadChatConfig(workspaceRoot, env).backend !== undefined ||
    loadGatewayAuth(env) !== undefined
  );
}

export function evaluateChatManagedLaunchPolicy(
  input: ManagedLaunchEvaluationInput,
): ManagedLaunchEvaluationResult {
  const managed = loadManagedSettings(input.env);
  if (managed.failClosed === true) {
    const detail = managed.errors.join("; ") || "unreadable or malformed managed settings file";
    return {
      ok: false,
      blockedByManagedSettings: true,
      reason: `Managed settings failed closed (${detail}). Fix or remove the system managed settings file before launching chat.`,
    };
  }

  const rawSandboxNetworkFlag = launchArgValue(input.args, "--sandbox-network");
  const parsedSandboxNetwork =
    rawSandboxNetworkFlag !== undefined
      ? normalizeSandboxNetworkPolicy(rawSandboxNetworkFlag)
      : undefined;
  if (rawSandboxNetworkFlag !== undefined && parsedSandboxNetwork === undefined) {
    return {
      ok: false,
      blockedByManagedSettings: false,
      reason: `Invalid --sandbox-network value "${rawSandboxNetworkFlag}". Expected: full, allowlist (or egress), or off (or none).`,
    };
  }

  const rawEgressAllowlistFlag = launchArgValue(input.args, "--sandbox-egress-allowlist");
  const parsedEgressAllowlist =
    rawEgressAllowlistFlag !== undefined
      ? rawEgressAllowlistFlag
          .split(/[,\s]+/u)
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0)
      : undefined;

  const explicitModel = launchArgValue(input.args, "--model");
  const explicitBackend = launchArgValue(input.args, "--backend");
  // The route's id is the one sent; the session may still show the name typed (`--model together/meta-llama/x`).
  const effectiveModel =
    input.started?.provider.route?.modelId ?? input.resolvedModel ?? explicitModel;
  const effectiveVendor = input.resolvedVendor ?? explicitBackend;

  if (effectiveModel !== undefined && effectiveModel.length > 0) {
    const modelProvider =
      input.started !== undefined ? startedModelProvider(input.started) : effectiveVendor;
    const modelCheck = checkManagedModelPolicy(
      managed.settings,
      effectiveModel,
      modelProvider,
      input.started === undefined ? explicitModel : input.started.requestedModel,
    );
    // Before startup a saved backend is not known yet, so `--model x` may still be allowed as `provider/x`, and
    // `--model provider/x` as `x`.
    const namedProvider = requestedChatBackend(input.args);
    const typedId = effectiveModel.slice(effectiveModel.indexOf("/") + 1);
    // The started session is checked again with its real provider, before anything is sent.
    const decidedAfterStartup =
      input.preflightOnly === true &&
      modelProvider === undefined &&
      (allowlistedProviders(managed.settings.models?.allowlist).some(
        (provider) => checkManagedModelPolicy(managed.settings, effectiveModel, provider).allowed,
      ) ||
        (namedProvider !== undefined &&
          checkManagedModelPolicy(managed.settings, typedId, namedProvider).allowed));
    if (
      !modelCheck.allowed &&
      !decidedAfterStartup &&
      !permittedAsTyped(managed.settings, explicitModel, input)
    ) {
      return { ok: false, blockedByManagedSettings: true, reason: modelCheck.reason };
    }
  }

  const orgId = launchArgValue(input.args, "--org") ?? input.env["OMEGA_ORG_ID"]?.trim();
  const hasAuthPolicy = managed.settings.auth !== undefined;
  // `--model openai/x` is allowed and refused as `--backend openai` is.
  const typedRoute = input.started?.modelRoute !== undefined ? input.started : undefined;
  // Before startup the provider of `--model openai/x` stands only in the model's name.
  const typed =
    typedRoute !== undefined || input.preflightOnly === true
      ? (requestedChatBackend(input.args) ?? typedRoute?.resolvedCredentialVendor)
      : undefined;
  const authVendor =
    effectiveVendor ??
    (typedRoute !== undefined || (hasAuthPolicy && !savedRouteMayAnswer(input))
      ? typed
      : undefined);
  const inferredMethod = (backend: string | undefined) =>
    input.loginMethod ??
    typedRoute?.loginMethod ??
    inferActiveManagedLoginMethod({
      ...(backend !== undefined ? { backend } : {}),
      env: input.env,
    });
  const shouldCheckAuth =
    hasAuthPolicy &&
    (!input.preflightOnly ||
      authVendor !== undefined ||
      orgId !== undefined ||
      managed.settings.auth?.forceOrgId !== undefined ||
      managed.settings.auth?.forceLoginMethod !== undefined ||
      (managed.settings.auth?.allowedLoginMethods?.length ?? 0) > 0);
  if (shouldCheckAuth) {
    const checkFor = (provider: string | undefined, method: ManagedLoginMethod | undefined) =>
      checkManagedLoginPolicy(managed.settings, {
        ...(method !== undefined ? { method } : {}),
        ...(provider !== undefined && provider.length > 0 ? { provider } : {}),
        ...(orgId !== undefined && orgId.length > 0 ? { orgId } : {}),
      });
    // The gateway's one key answers for a provider without a key of its own. A list that permits the gateway permits that.
    const oneKey = typedRoute?.loginMethod === "gateway";
    const check = (method: ManagedLoginMethod | undefined) => {
      const names = [authVendor, ...(oneKey ? ["gateway", "future-agi", "futureagi"] : [])];
      const results = names.map((name) => checkFor(name, method));
      return results.find((result) => result.allowed) ?? results[0]!;
    };
    const loginCheck = check(inferredMethod(authVendor ?? typed));
    // Where a saved backend may answer for `--model ollama/x`, that name does not say how the chat signs in. The started
    // session is checked again.
    const savedMayAnswer = authVendor === undefined && typed !== undefined;
    if (!loginCheck.allowed && !(savedMayAnswer && check(inferredMethod(undefined)).allowed)) {
      return { ok: false, blockedByManagedSettings: true, reason: loginCheck.reason };
    }
  }

  const requestedProfileName =
    launchArgValue(input.args, "--permission-profile") ??
    managed.settings.defaultPermissionProfile ??
    managed.settings.modes?.defaultProfile;
  let profile: PermissionProfile | undefined;
  if (requestedProfileName !== undefined && requestedProfileName.length > 0) {
    const resolvedProfile = resolvePermissionProfile(
      requestedProfileName,
      input.workspaceRoot,
      input.env,
    );
    if (!resolvedProfile.ok) {
      return { ok: false, blockedByManagedSettings: true, reason: resolvedProfile.reason };
    }
    profile = resolvedProfile.profile;
  }

  const explicitMode = parseExplicitMode(launchArgValue(input.args, "--mode"));
  const requestedMode: ChatPermissionMode | undefined = launchRequestsFullAccess(input.args)
    ? "full-access"
    : (explicitMode ?? profile?.mode);

  if (requestedMode !== undefined) {
    const modeCheck = checkManagedModePolicy(managed.settings, requestedMode);
    if (!modeCheck.allowed) {
      return { ok: false, blockedByManagedSettings: true, reason: modeCheck.reason };
    }
  }

  const sandboxPolicyOptions: ChatSandboxPolicyOptions = {
    env: input.env,
    ...(parsedSandboxNetwork !== undefined
      ? { network: parsedSandboxNetwork }
      : profile?.sandboxNetwork !== undefined
        ? { network: profile.sandboxNetwork }
        : {}),
    ...(parsedEgressAllowlist !== undefined && parsedEgressAllowlist.length > 0
      ? { egressAllowlist: parsedEgressAllowlist }
      : profile?.egressAllowlist !== undefined
        ? { egressAllowlist: profile.egressAllowlist }
        : {}),
    ...(profile?.confineShell !== undefined ? { confineShell: profile.confineShell } : {}),
  };

  return {
    ok: true,
    managed,
    ...(profile !== undefined ? { profile } : {}),
    sandboxPolicyOptions,
    ...(requestedMode !== undefined ? { requestedMode } : {}),
  };
}
