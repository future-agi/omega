/**
 * Shared managed-policy launch preflight for both the interactive Ink TUI and classic/line-mode chat.
 *
 * Ensures fail-closed handling of malformed admin files, model allowlists, login/provider/org policy,
 * permission mode locks, `--permission-profile`, and `--sandbox-network` flags are enforced identically
 * across both surfaces before a session starts.
 */
import { existsSync } from "node:fs";
import { isIP } from "node:net";
import {
  resolveSandboxNetworkConfinement,
  type ModelProvider,
  type SandboxNetworkPolicy,
} from "@omega/core";
import { loadGatewayAuth } from "../gateway-auth-store.js";
import { loadChatConfig, projectChatConfigPath } from "./config.js";
import {
  checkManagedModePolicy,
  checkManagedModelPolicy,
  inferActiveManagedLoginMethod,
  loadManagedSettings,
  matchesPolicyPattern,
  normalizeSandboxNetworkPolicy,
  stricterNetwork,
  type LoadedManagedSettings,
  type ManagedSettings,
  type ManagedCheckResult,
  type ManagedLoginMethod,
} from "./managed-settings.js";
import { shortNameModels } from "../connect/model-aliases.js";
import type { ConnectVendor } from "../connect/store.js";
import { ownField, regExpReplace } from "../own-fields.js";
import { launchRequestsFullAccess, type ChatPermissionMode } from "./operator-state.js";
import { chatProviderBackendId, chatProviderCatalogEntryForBackend } from "./provider-catalog.js";
import { requestedChatBackend } from "./requested-backend.js";
import {
  asksForOpenNetwork,
  hasProfileOnceTrusted,
  NETWORK_VALUES,
  profileCheckTexts,
  quotedValue,
  type ProfileCheckTexts,
  type SetElsewhere,
} from "./permission-profile-check.js";
import { managedSettingsFindings } from "./managed-settings-check.js";
import { resolvePermissionProfile, type PermissionProfile } from "./permission-profiles.js";
import { printableLine } from "./terminal-text-sanitizer.js";
import {
  CHAT_SANDBOX_EGRESS_ALLOWLIST_ENV_VAR,
  CHAT_SANDBOX_NETWORK_ENV_VAR,
  resolveChatSandboxEgressAllowlist,
  resolveChatShellConfinement,
  resolveEffectiveChatNetworkFields,
  type ChatSandboxPolicyOptions,
} from "./sandbox-policy.js";
import { profileHome } from "./profiles.js";
import { agreedEnvKey, storedChatVendors } from "./unnamed-model.js";
import { readProviderKeyFile } from "../connect/key-file.js";
import { VENDOR_PROFILES, anthropicBaseUrlFromEnv, vendorEnvApiKey } from "../connect/vendor-metadata.js";
import { checkSignIn, checkSignInOf, namedLoginMethods, oneKeyNames, signInNames } from "../sign-in-policy.js";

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
  /** Set to look at the rest of the launch after a refusal with `guessedLoginMethod`. */
  readonly skipGuessedLoginMethod?: true;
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
export function startedModelProvider(started: StartedChatRoute): string | undefined {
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
      /** One line where two network rules of the launch disagree: which one is used, and whose it is. */
      readonly sandboxNetworkNotice?: string;
      /** Why the sandbox will refuse the network or its list of hosts, which ends the start. Known before anything runs. */
      readonly sandboxNetworkError?: string;
      readonly requestedMode?: ChatPermissionMode;
      /** What the start asked for that has no effect, one sentence each; the chat runs. */
      readonly notes: readonly string[];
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
function profileRuleOwner(profile: Pick<PermissionProfile, "source">, typedProfile: boolean): string | undefined {
  if (!typedProfile) return "managed settings, which choose it";
  if (profile.source === "user" || profile.source === "builtin") return undefined;
  if (profile.source === "project") return "this project (.omega/permission-profiles.json)";
  return "managed settings";
}

/**
 * The network rule a launch asks the sandbox for. A typed `--sandbox-network` wins over a profile of the person's own,
 * the profile's hosts included. Over a profile of the company or the project it can only be stricter: a wider network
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
}): { readonly rule: LaunchNetworkRule; readonly notice?: string; readonly isClash?: boolean } {
  const { network, hosts, profile, managed } = input;
  const managedNetwork = managed === undefined ? undefined : ownField(managed, "network");
  const owner = profile === undefined ? undefined : profileRuleOwner(profile, input.typedProfile);
  // An empty list is no list, as for the sandbox.
  const profileHosts = profile?.egressAllowlist?.length === 0 ? undefined : profile?.egressAllowlist;
  // A profile that lists hosts limits the network to them, whether or not its `sandboxNetwork` says so. Where neither the
  // option nor managed settings name a network, the profile is passed on as written, and the sandbox refuses it.
  const profileNetwork = profileHosts !== undefined && (network ?? managedNetwork) !== undefined ? stricterNetwork("egress", profile?.sandboxNetwork) : profile?.sandboxNetwork;
  // The empty list with "none" also leaves out a list from the variable or from managed settings, which the sandbox would refuse.
  const profileRule = launchNetworkRule(profileNetwork, profileNetwork === "none" ? [] : profileHosts);
  const otherHosts = owner === undefined || profileHosts === undefined ? [] : (hosts ?? []).filter((host) => !profileHosts.some((entry) => hostEntryAdmits(entry, host)));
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
      return { rule, notice: `the network that managed settings set for the sandbox (${networkRuleWords({ network: managedNetwork })}) does not go together with the list of hosts in ${hostList}. To start with that network, remove the list.`, isClash: true };
    }
    const managedStays = (other: string) => `${other} is not used: managed settings set the network of the sandbox to ${networkRuleWords(launchNetworkRule(managedNetwork, managedHosts))}.`;
    if (network !== undefined && network !== managedNetwork) return withLine(rule, managedStays(typed));
    if (profileNetwork !== undefined && profileNetwork !== managedNetwork) return withLine(rule, managedStays(ofProfile));
    return withLine(rule, typedHostsStay);
  }
  const isWider = network !== undefined && stricterNetwork(profileNetwork, network) !== network;
  if (owner !== undefined && (isWider || (hasOtherHosts && network !== "none"))) {
    return withLine(launchNetworkRule(profileNetwork, profileNetwork === "none" ? [] : allowedHosts), isWider ? profileStays(typed) : typedHostsStay);
  }
  const rule = launchNetworkRule(network ?? profileNetwork, network === undefined || network === "egress" ? allowedHosts : hosts);
  if (network === undefined) return withLine(rule);
  const hostList = network === "egress" ? undefined : hostListSource(managed, hosts, input.env);
  if (hostList !== undefined) {
    return { rule, notice: `${typed} does not go together with the list of hosts in ${hostList}. Use --sandbox-network allowlist, or remove the list.`, isClash: true };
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
  const asked = requestedChatBackend(args) ?? loadChatConfig(workspaceRoot, env).backend;
  if (asked === undefined) {
    return (
      launchArgValue(args, "--model")?.includes("/") === true ||
      agreedEnvKey(env) !== undefined ||
      (await storedChatVendors(env)).size > 0
    );
  }
  if (chatProviderBackendId(asked) === "echo") return false;
  const vendor = chatProviderCatalogEntryForBackend(asked)?.vendor;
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
    const sendsAllowed =
      input.preflightOnly === true &&
      shortNameIsAllowed(managed.settings, effectiveModel, namedProvider);
    if (
      !modelCheck.allowed &&
      !decidedAfterStartup &&
      !sendsAllowed &&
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
    const skipped = input.skipGuessedLoginMethod === true && loginCheck.guessed === true;
    if (!loginCheck.allowed && !skipped && !(savedMayAnswer && unnamed())) {
      return {
        ok: false,
        blockedByManagedSettings: true,
        reason: loginCheck.reason,
        ...(loginCheck.guessed === true ? { guessedLoginMethod: true } : {}),
      };
    }
  }

  const requestedProfileName =
    launchArgValue(input.args, "--permission-profile") ??
    managed.settings.defaultPermissionProfile ??
    managed.settings.modes?.defaultProfile;
  // The project's profile takes the place of another one when the folder is trusted in this start. The check after that decides.
  const isDecidedLater =
    input.preflightOnly === true &&
    requestedProfileName !== undefined &&
    hasProfileOnceTrusted(requestedProfileName, input.workspaceRoot, input.env);
  let profile: PermissionProfile | undefined;
  // A mistake that stops nothing: the rest of the file applies, and this part does not.
  const notes: string[] = managedSettingsFindings(managed).map(
    ({ file, text }) => `managed settings in ${file}: ${text}`,
  );
  if (requestedProfileName !== undefined && requestedProfileName.length > 0) {
    const resolvedProfile = resolvePermissionProfile(
      requestedProfileName,
      input.workspaceRoot,
      input.env,
    );
    const asked = launchArgValue(input.args, "--permission-profile") !== undefined;
    const managedNetwork = ownField(managed.settings.sandbox ?? {}, "network");
    /** What the start sets besides the profile. `isWithFlag`: whether the network flags count as well. */
    const setElsewhere = (isWithFlag: boolean): SetElsewhere => ({
      network:
        managedNetwork ??
        (isWithFlag || parsedSandboxNetwork === "none" ? parsedSandboxNetwork : undefined),
      networkOtherwise:
        (isWithFlag ? undefined : parsedSandboxNetwork) ??
        normalizeSandboxNetworkPolicy(input.env[CHAT_SANDBOX_NETWORK_ENV_VAR]),
      hostsLimit: !isWithFlag && parsedSandboxNetwork !== undefined,
      hosts:
        managed.settings.sandbox?.egressAllowlist !== undefined ||
        (isWithFlag && (parsedEgressAllowlist?.length ?? 0) > 0),
      confinement:
        managed.settings.sandbox?.confineShell !== undefined ||
        resolveChatShellConfinement(input.env) === "required",
      mode:
        launchRequestsFullAccess(input.args) ||
        parseExplicitMode(launchArgValue(input.args, "--mode")) !== undefined,
    });
    const check: ProfileCheckTexts = isDecidedLater
      ? {}
      : profileCheckTexts(
          requestedProfileName,
          resolvedProfile,
          input.workspaceRoot,
          input.env,
          // Until 1.9 a flag always came before the profile, and what it limited then still starts.
          setElsewhere(true),
          (source) => setElsewhere(profileRuleOwner({ source }, asked) === undefined),
        );
    if (check.refusal !== undefined) {
      return {
        ok: false,
        blockedByManagedSettings: false,
        reason: `${check.refusal}${asked ? " To start without it, leave --permission-profile out." : " To start without it, name another one with --permission-profile."}`,
      };
    }
    if (check.note !== undefined) notes.push(check.note);
    if (!resolvedProfile.ok) {
      const typo = asked && resolvedProfile.unknown === true;
      return { ok: false, blockedByManagedSettings: !typo, reason: resolvedProfile.reason };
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
  // The scripted demo of the full screen has no sandbox. In line mode the check after this one counts.
  const isNetworkDecidedLater =
    isDecidedLater || (input.preflightOnly === true && input.args.includes("--demo"));
  const variable: ReturnType<typeof checkNetworkVariable> = isNetworkDecidedLater
    ? {}
    : checkNetworkVariable(sandboxPolicyOptions, input.env);
  if (variable.refusal !== undefined)
    return { ok: false, blockedByManagedSettings: false, reason: variable.refusal };
  if (variable.note !== undefined) notes.push(variable.note);
  const sandboxNetworkError = isNetworkDecidedLater
    ? undefined
    : sandboxNetworkErrorOf(sandboxPolicyOptions, {
        isExplained: launchNetwork.isClash === true,
        hosts: parsedEgressAllowlist ?? [],
        profile,
        typedProfile: launchArgValue(input.args, "--permission-profile") !== undefined,
        managed: managed.settings.sandbox,
      });

  return {
    ok: true,
    managed,
    ...(profile !== undefined ? { profile } : {}),
    sandboxPolicyOptions,
    // The name and the hosts of a profile come from a file of the project: no control character of theirs reaches the terminal.
    ...(launchNetwork.notice !== undefined && !isDecidedLater ? { sandboxNetworkNotice: regExpReplace(launchNetwork.notice, /[\p{C}\p{Zl}\p{Zp}]/gu, "?") } : {}),
    ...(sandboxNetworkError !== undefined ? { sandboxNetworkError } : {}),
    ...(requestedMode !== undefined ? { requestedMode } : {}),
    notes,
  };
}

/**
 * Whether a short name typed at launch (`gpt`, `opus`) can send a model the company allows: a rule names models by their IDs. A
 * deny rule for the name itself still refuses, and the model the session really sends is checked again after it started.
 */
function shortNameIsAllowed(
  settings: LoadedManagedSettings["settings"],
  typed: string,
  provider: string | undefined,
): boolean {
  if (provider === undefined) return false;
  const backend = chatProviderBackendId(provider);
  const name = typed.startsWith(`${backend}/`) ? typed.slice(backend.length + 1) : typed;
  const sent = shortNameModels(backend as ConnectVendor, name);
  return sent.some(
    (model) => model !== name && checkManagedModelPolicy(settings, model, backend, name).allowed,
  );
}

/**
 * A value of the variable that is none of the known names. It used to mean a full network without a word: one that asks
 * for an open network keeps that, with a note, and any other may have been meant to limit it.
 */
function checkNetworkVariable(
  options: ChatSandboxPolicyOptions,
  env: NodeJS.ProcessEnv,
): { readonly refusal?: string; readonly note?: string } {
  const typed = env[CHAT_SANDBOX_NETWORK_ENV_VAR]?.trim() ?? "";
  if (typed === "" || normalizeSandboxNetworkPolicy(typed) !== undefined) return {};
  const isNot = `${CHAT_SANDBOX_NETWORK_ENV_VAR} is not ${NETWORK_VALUES}, but ${quotedValue(typed)}`;
  if (ownField(resolveEffectiveChatNetworkFields(options), "network") !== undefined)
    return { note: `${isNot}. It has no effect, because the network is set elsewhere.` };
  return asksForOpenNetwork(typed)
    ? { note: `${isNot}. The network is full; write ${CHAT_SANDBOX_NETWORK_ENV_VAR}=full.` }
    : { refusal: `${isNot}, so the network would not be limited. Correct it, or unset it.` };
}

/**
 * The words with which the sandbox refuses the network of a start, and a way out. The sandbox says it when it is built,
 * but by then the session's MCP servers run, and the process does not end. `isExplained`: the line about the two rules
 * names the way out.
 */
function sandboxNetworkErrorOf(
  options: ChatSandboxPolicyOptions,
  from: {
    readonly isExplained: boolean;
    /** The hosts typed. A profile of others may have replaced them. */
    readonly hosts: readonly string[];
    readonly profile: PermissionProfile | undefined;
    readonly typedProfile: boolean;
    readonly managed: ManagedSettings["sandbox"];
  },
): string | undefined {
  const fields = resolveEffectiveChatNetworkFields(options);
  const network = ownField(fields, "network");
  const egressAllowlist = ownField(fields, "egressAllowlist") ?? [];
  try {
    // The words are checked, and no program of the host is looked for: the sandbox does that.
    resolveSandboxNetworkConfinement({
      ...(network !== undefined ? { network } : {}),
      egressAllowlist,
      platform: "win32",
    });
    return undefined;
  } catch (error) {
    const said = printableLine(error instanceof Error ? error.message : String(error));
    if (from.isExplained) return said;
    const isManagedNetwork = from.managed !== undefined && Object.hasOwn(from.managed, "network");
    const isManagedList = from.managed?.egressAllowlist !== undefined;
    const source = isManagedList
      ? "managed settings (sandbox.egressAllowlist)"
      : egressAllowlist.every((host) => from.hosts.includes(host))
        ? "--sandbox-egress-allowlist"
        : (from.profile?.egressAllowlist?.length ?? 0) > 0
          ? `the permission profile "${from.profile?.name}"`
          : CHAT_SANDBOX_EGRESS_ALLOWLIST_ENV_VAR;
    // The option does not lift the network of a profile of others, so it is no way out of that one.
    const isOfOthers =
      from.profile !== undefined &&
      (ownField(from.profile, "sandboxNetwork") === network ||
        (network === "egress" && (from.profile.egressAllowlist?.length ?? 0) > 0)) &&
      profileRuleOwner(from.profile, from.typedProfile) !== undefined;
    if (network !== "egress")
      return `${said} It is the list of hosts in ${source}. ${isOfOthers && network === "none" ? "Remove" : "Use --sandbox-network allowlist, or remove"} the list.`;
    if (egressAllowlist.length > 0) return `${said} Correct it in ${source}.`;
    const hosts = isManagedList
      ? "Add hosts to sandbox.egressAllowlist in the managed settings"
      : "Add --sandbox-egress-allowlist <host,host>";
    if (isManagedNetwork) return `${said} ${hosts}.`;
    return `${said} ${hosts}, or use --sandbox-network off${isOfOthers ? "" : " or full"}.`;
  }
}
