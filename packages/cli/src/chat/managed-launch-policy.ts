/**
 * Shared managed-policy launch preflight for both the interactive Ink TUI and classic/line-mode chat.
 *
 * Ensures fail-closed handling of malformed admin files, model allowlists, login/provider/org policy,
 * permission mode locks, `--permission-profile`, and `--sandbox-network` flags are enforced identically
 * across both surfaces before a session starts.
 */
import { existsSync } from "node:fs";
import { isIP } from "node:net";
import type { ModelProvider, SandboxNetworkPolicy } from "@omega/core";
import { loadGatewayAuth } from "../gateway-auth-store.js";
import { loadChatConfig, projectChatConfigPath } from "./config.js";
import {
  checkManagedModePolicy,
  checkManagedModelPolicy,
  checkModelPolicyAt,
  inferActiveManagedLoginMethod,
  loadManagedSettings,
  matchesPolicyPattern,
  normalizeSandboxNetworkPolicy,
  stricterNetwork,
  type LoadedManagedSettings,
  type ManagedCheckResult,
  type ManagedLoginMethod,
  type ManagedSettings,
} from "./managed-settings.js";
import { ownField, regExpReplace } from "../own-fields.js";
import { launchRequestsFullAccess, type ChatPermissionMode } from "./operator-state.js";
import { chatProviderBackendId, chatProviderCatalogEntryForBackend } from "./provider-catalog.js";
import { requestedChatBackend } from "./requested-backend.js";
import { resolvePermissionProfile, type PermissionProfile } from "./permission-profiles.js";
import { profileHome } from "./profiles.js";
import { CHAT_SANDBOX_EGRESS_ALLOWLIST_ENV_VAR, resolveChatSandboxEgressAllowlist, type ChatSandboxPolicyOptions } from "./sandbox-policy.js";
import { agreedEnvKey, storedChatVendors } from "./unnamed-model.js";
import { readProviderKeyFile } from "../connect/key-file.js";
import { VENDOR_PROFILES, anthropicBaseUrlFromEnv, vendorEnvApiKey } from "../connect/vendor-metadata.js";
import { checkSignIn, checkSignInOf, namedLoginMethods, oneKeyNames, permittingFutureAgi, signInNames } from "../sign-in-policy.js";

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
  /** Set to ask only about the model and its sign-in, as for a started session whose rules have changed. */
  readonly modelOnly?: true;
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
      /** One line where the options and the network rule of a managed or project profile disagree: which one is used, and whose it is. */
      readonly sandboxNetworkNotice?: string;
      readonly requestedMode?: ChatPermissionMode;
    }
  | {
      readonly ok: false;
      readonly blockedByManagedSettings: boolean;
      readonly reason: string;
      /** Refused only for the login method, which was guessed. The started session is asked again with its credential. */
      readonly guessedLoginMethod?: true;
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

type LaunchNetworkRule = Pick<ChatSandboxPolicyOptions, "network" | "egressAllowlist">;

/** A network rule in the words `--sandbox-network` takes. */
function networkRuleWords(rule: LaunchNetworkRule): string {
  const network = ownField(rule, "network");
  if (network === "none") return "off";
  if (network === "full") return "full";
  return rule.egressAllowlist !== undefined && rule.egressAllowlist.length > 0
    ? `allowlist: ${rule.egressAllowlist.join(", ")}`
    : "allowlist";
}

/** Whether an entry of a list of hosts admits all that `host` names: the same entry, or a name under its `*.` wildcard. */
function hostEntryAdmits(entry: string, host: string): boolean {
  const [pattern, name] = [entry.toLowerCase(), host.toLowerCase()];
  return pattern === name || (pattern.startsWith("*.") && isIP(name) === 0 && name.endsWith(pattern.slice(1)));
}

/** Whose rule a profile's is: undefined for the person's own, a user or built-in profile that this command line names. */
function profileRuleOwner(profile: PermissionProfile, typedProfile: boolean): string | undefined {
  if (!typedProfile) return "managed settings, which choose it";
  if (profile.source === "user" || profile.source === "builtin") return undefined;
  if (profile.source === "project") return "this project (.omega/permission-profiles.json)";
  return "managed settings";
}

/**
 * The network rule a launch asks the sandbox for. Over a profile of the company or the project a typed
 * `--sandbox-network` can only be stricter: a wider network
 * leaves the profile's rule as it is, and a typed host that the profile's list does not admit is left out. The network of the managed settings is used
 * whatever is typed. Where it takes no list of hosts, the chat does not start with typed hosts.
 */
function resolveLaunchNetwork(input: {
  readonly network: SandboxNetworkPolicy | undefined;
  readonly hosts: readonly string[] | undefined;
  readonly profile: PermissionProfile | undefined;
  readonly typedProfile: boolean;
  readonly managed: ManagedSettings["sandbox"];
  readonly env: NodeJS.ProcessEnv;
}): { readonly rule: LaunchNetworkRule; readonly notice?: string } {
  const { network, hosts, profile, managed } = input;
  const managedNetwork = managed === undefined ? undefined : ownField(managed, "network");
  const owner = profile === undefined ? undefined : profileRuleOwner(profile, input.typedProfile);
  // Without a profile of the company or the project the options count as in 1.9.0, and nothing is said.
  if (owner === undefined) return { rule: launchNetworkRule(network ?? profile?.sandboxNetwork, hosts ?? profile?.egressAllowlist) };
  // An empty list is no list, as for the sandbox.
  const profileHosts = profile?.egressAllowlist?.length === 0 ? undefined : profile?.egressAllowlist;
  // A profile that lists hosts limits the network to them, whether or not its `sandboxNetwork` says so. Where neither the
  // option nor managed settings name a network, the profile is passed on as written, and the sandbox refuses it.
  const profileNetwork = profileHosts !== undefined && (network ?? managedNetwork) !== undefined ? stricterNetwork("egress", profile?.sandboxNetwork) : profile?.sandboxNetwork;
  // The empty list with "none" also leaves out a list from the variable or from managed settings, which the sandbox would refuse.
  const profileRule = launchNetworkRule(profileNetwork, profileNetwork === "none" ? [] : profileHosts);
  const otherHosts = profileHosts === undefined ? [] : (hosts ?? []).filter((host) => !profileHosts.some((entry) => hostEntryAdmits(entry, host)));
  const hasOtherHosts = otherHosts.length > 0;
  // Where the profile's list admits none of the typed hosts, it is used itself.
  const allowedHosts = hosts === undefined || otherHosts.length === hosts.length ? profileHosts : hosts.filter((host) => !otherHosts.includes(host));
  const typed = `--sandbox-network ${networkRuleWords(launchNetworkRule(network, undefined))}`;
  const ofProfile = `the network rule of the permission profile "${profile?.name}" (${networkRuleWords(profileRule)})`;
  // The list of hosts of the managed settings takes the place of any other list, also when it is empty.
  const managedHosts = managed?.egressAllowlist;
  const managedHostWords = managedHosts === undefined || managedHosts.length === 0 ? "an empty list" : managedHosts.join(", ");
  const replacedList = [
    { name: "--sandbox-egress-allowlist", list: hosts },
    { name: `the list of hosts of the permission profile "${profile?.name}"`, list: profileHosts },
  ].find(({ list }) => list !== undefined && managedHosts !== undefined && !(managedHosts.length > 0 && managedHosts.every((host) => list.some((entry) => hostEntryAdmits(entry, host)))));
  const profileStays = (option: string) => {
    const start = `${option} is not used: the permission profile "${profile?.name}" sets the network of the sandbox to`;
    return managedHosts !== undefined && profileNetwork === "egress"
      ? `${start} allowlist, and that rule comes from ${owner}. Managed settings set the list of hosts to ${managedHostWords}.`
      : `${start} ${networkRuleWords(profileRule)}, and that rule comes from ${owner}.`;
  };
  const typedHostsStay = hasOtherHosts && (managedHosts === undefined || profileNetwork === "none") ? profileStays(`--sandbox-egress-allowlist ${otherHosts.join(",")}`) : undefined;
  const listNotice = replacedList === undefined ? undefined : `${replacedList.name} is not used: managed settings set the list of hosts to ${managedHostWords}.`;
  /** The rule with its line. Where nothing else is to be said, that is the one about a list that managed settings replace. */
  const withLine = (rule: LaunchNetworkRule, notice = ownField(rule, "network") === "none" ? undefined : listNotice) => ({ rule, ...(notice !== undefined ? { notice } : {}) });

  if (managedNetwork !== undefined) {
    // Typed hosts stay in the rule: `full` and `off` take no list, so the sandbox refuses the start.
    const rule = launchNetworkRule(managedNetwork, managedNetwork === "egress" ? allowedHosts : hosts);
    const hostList = managedNetwork === "egress" ? undefined : hostListSource(managed, hosts, input.env);
    if (hostList !== undefined) {
      return { rule, notice: `the network that managed settings set for the sandbox (${networkRuleWords({ network: managedNetwork })}) does not go together with the list of hosts in ${hostList}. To start with that network, remove the list.` };
    }
    const managedStays = (other: string) => `${other} is not used: managed settings set the network of the sandbox to ${networkRuleWords(launchNetworkRule(managedNetwork, managedHosts))}.`;
    if (network !== undefined && network !== managedNetwork) return withLine(rule, managedStays(typed));
    if (profileNetwork !== undefined && profileNetwork !== managedNetwork) return withLine(rule, managedStays(ofProfile));
    return withLine(rule, typedHostsStay);
  }
  const isWider = network !== undefined && stricterNetwork(profileNetwork, network) !== network;
  if (isWider || (hasOtherHosts && network !== "none")) {
    return withLine(launchNetworkRule(profileNetwork, profileNetwork === "none" ? [] : allowedHosts), isWider ? profileStays(typed) : typedHostsStay);
  }
  const rule = launchNetworkRule(network ?? profileNetwork, network === undefined || network === "egress" ? allowedHosts : hosts);
  if (network === undefined) return withLine(rule);
  const hostList = network === "egress" ? undefined : hostListSource(managed, hosts, input.env);
  if (hostList !== undefined) {
    return { rule, notice: `${typed} does not go together with the list of hosts in ${hostList}. Use --sandbox-network allowlist, or remove the list.` };
  }
  return withLine(rule, profileNetwork === undefined || profileNetwork === network ? undefined : `${typed} is used instead of ${ofProfile}.`);
}

function launchNetworkRule(network: SandboxNetworkPolicy | undefined, egressAllowlist: readonly string[] | undefined): LaunchNetworkRule {
  return {
    ...(network !== undefined ? { network } : {}),
    ...(egressAllowlist !== undefined ? { egressAllowlist } : {}),
  };
}

/** Where the list of hosts that the sandbox would use comes from, when no profile gives it. */
function hostListSource(managed: ManagedSettings["sandbox"], hosts: readonly string[] | undefined, env: NodeJS.ProcessEnv): string | undefined {
  if (managed?.egressAllowlist !== undefined) return managed.egressAllowlist.length > 0 ? "managed settings (sandbox.egressAllowlist)" : undefined;
  if (hosts !== undefined) return "--sandbox-egress-allowlist";
  return resolveChatSandboxEgressAllowlist(env) !== undefined ? CHAT_SANDBOX_EGRESS_ALLOWLIST_ENV_VAR : undefined;
}

/**
 * Whether a credential may answer for this launch, so that the started session, and not a guess, decides whether the
 * company allows how it signs in. Reads only what is saved and set; sends nothing.
 */
export async function credentialMayAnswer(
  args: readonly string[],
  workspaceRoot: string,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  if (loadGatewayAuth(env) !== undefined || env["AGENTCC_API_KEY"]?.trim()) return true;
  const named = requestedChatBackend(args);
  const asked = new Set([named]);
  if (launchArgValue(args, "--backend") === undefined) {
    // `--model <provider>/<model>` alone: the saved backend may answer too, and a ChatGPT sign-in for `openai/<model>`.
    asked.add(loadChatConfig(workspaceRoot, env).backend);
    if (named === "openai") asked.add("openai-chatgpt");
    if (named === "openai-chatgpt") asked.add("openai");
  }
  asked.delete(undefined);
  if (asked.size === 0) {
    return (
      launchArgValue(args, "--model")?.includes("/") === true ||
      agreedEnvKey(env) !== undefined ||
      (await storedChatVendors(env)).size > 0
    );
  }
  for (const backend of asked)
    if (backend !== undefined && (await backendMayAnswer(backend, env))) return true;
  return false;
}

/** Whether a credential for this backend is saved or set. A backend Omega does not know may have one. */
async function backendMayAnswer(backend: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  if (chatProviderBackendId(backend) === "echo") return false;
  const vendor = chatProviderCatalogEntryForBackend(backend)?.vendor;
  return (
    vendor === undefined ||
    vendorEnvApiKey(vendor, env) !== undefined ||
    (await storedChatVendors(env)).has(vendor) ||
    (await readProviderKeyFile(profileHome(env), vendor, VENDOR_PROFILES[vendor].aliases)) !==
      undefined
  );
}

/** What the arguments alone say. How a vendor's credential signs in is a guess here: only the started session knows. */
function checkLaunchArguments(
  settings: ManagedSettings,
  input: ManagedLaunchEvaluationInput,
  provider: string | undefined,
  asked: string | undefined,
  org: string | undefined,
): ManagedCheckResult & { readonly guessed?: boolean } {
  const result = checkArguments(settings, input, provider, asked, org);
  return provider === undefined ? result : permittingFutureAgi(result, input.env, provider);
}

function checkArguments(
  settings: ManagedSettings,
  input: ManagedLaunchEvaluationInput,
  provider: string | undefined,
  asked: string | undefined,
  org: string | undefined,
): ManagedCheckResult & { readonly guessed?: boolean } {
  // By the environment alone. The started session is checked again by the key that is really sent, which may be a saved one.
  const byAccount = namedLoginMethods(input.env, provider) !== undefined;
  const oneKey = byAccount ? [] : oneKeyNames(input.env, provider);
  const names = [...signInNames(input.env, provider), ...oneKey];
  const known =
    input.loginMethod !== undefined ? [input.loginMethod] : namedLoginMethods(input.env, asked);
  if (known !== undefined) return checkSignInOf(settings, input.env, names, known, org);
  const guess = inferActiveManagedLoginMethod({
    ...(asked !== undefined ? { backend: asked } : {}),
    env: input.env,
  });
  const result = checkSignInOf(settings, input.env, names, [guess], org);
  if (result.allowed) return result;
  const { forceLoginMethod: _force, allowedLoginMethods: _allowed, ...auth } = settings.auth ?? {};
  return {
    ...result,
    guessed: checkSignInOf({ ...settings, auth }, input.env, names, [guess], org).allowed,
  };
}

/** Why the rules, as they are now, refuse the model and the sign-in of a started session, or undefined when they allow it. */
export function launchModelRefusal(input: ManagedLaunchEvaluationInput): string | undefined {
  const result = evaluateChatManagedLaunchPolicy({ ...input, modelOnly: true });
  return result.ok ? undefined : result.reason;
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
    const modelCheck = checkModelPolicyAt(
      managed.settings,
      { env: input.env },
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
  const methodOf = authVendor ?? typed;
  const shouldCheckAuth =
    hasAuthPolicy &&
    (!input.preflightOnly ||
      authVendor !== undefined ||
      orgId !== undefined ||
      managed.settings.auth?.forceOrgId !== undefined ||
      managed.settings.auth?.forceLoginMethod !== undefined ||
      (managed.settings.auth?.allowedLoginMethods?.length ?? 0) > 0);
  if (shouldCheckAuth) {
    const loginCheck: ManagedCheckResult & { readonly guessed?: boolean } =
      input.started !== undefined && input.loginMethod === undefined
        ? checkSignIn(managed.settings, input.env, {
            provider: input.started.provider,
            asked: methodOf ?? input.started.requestedBackend ?? input.started.impliedBackend,
            named: authVendor !== undefined,
            method: typedRoute?.loginMethod,
            org: orgId,
          })
        : checkLaunchArguments(managed.settings, input, authVendor, methodOf, orgId);
    // Where a saved backend may answer for `--model ollama/x`, that name does not say how the chat signs in. The started
    // session is checked again.
    const savedMayAnswer =
      input.preflightOnly === true && authVendor === undefined && typed !== undefined;
    const unnamed = (): boolean =>
      checkLaunchArguments(managed.settings, input, undefined, undefined, orgId).allowed;
    if (!loginCheck.allowed && !(savedMayAnswer && unnamed())) {
      return {
        ok: false,
        blockedByManagedSettings: true,
        reason: loginCheck.reason,
        ...(loginCheck.guessed === true ? { guessedLoginMethod: true } : {}),
      };
    }
  }

  if (input.modelOnly === true) return { ok: true, managed, sandboxPolicyOptions: {} };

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

  const launchNetwork = resolveLaunchNetwork({
    network: parsedSandboxNetwork,
    hosts: parsedEgressAllowlist !== undefined && parsedEgressAllowlist.length > 0 ? parsedEgressAllowlist : undefined,
    profile,
    typedProfile: launchArgValue(input.args, "--permission-profile") !== undefined,
    managed: managed.settings.sandbox,
    env: input.env,
  });
  const sandboxPolicyOptions: ChatSandboxPolicyOptions = {
    env: input.env,
    ...launchNetwork.rule,
    ...(profile?.confineShell !== undefined ? { confineShell: profile.confineShell } : {}),
  };

  return {
    ok: true,
    managed,
    ...(profile !== undefined ? { profile } : {}),
    sandboxPolicyOptions,
    // The name and the hosts of a profile come from a file of the project: no control character of theirs reaches the terminal.
    ...(launchNetwork.notice !== undefined ? { sandboxNetworkNotice: regExpReplace(launchNetwork.notice, /[\p{C}\p{Zl}\p{Zp}]/gu, "?") } : {}),
    ...(requestedMode !== undefined ? { requestedMode } : {}),
  };
}
