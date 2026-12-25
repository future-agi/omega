/**
 * The managed sign-in rules (`auth`: providers, login methods, organization) at the place where a provider is about to be
 * used: at the start of `omega chat`, and in the commands that name or take a provider. The rules themselves live in
 * `chat/managed-settings.ts`; `model-policy.ts` asks here next to the rules about models.
 *
 * What counts is the credential the provider really uses. Where that is known, the variables of other vendors say nothing.
 */
import { describeModelRoute, type ModelProvider } from "@omega/core";
import {
  addedProviderAddress,
  checkManagedLoginPolicy,
  inferActiveManagedLoginMethod,
  loadManagedSettings,
  matchesPolicyPattern,
  providerAtSetAddress,
  providerBehind,
  type ManagedCheckResult,
  type ManagedLoginMethod,
  type ManagedSettings,
} from "./chat/managed-settings.js";
import {
  chatProviderBackendId,
  chatProviderCatalogEntryForBackend,
} from "./chat/provider-catalog-data.js";
import { isFutureAgiAddress, vendorBillsRequests } from "./connect/own-address.js";
import { providerCredential } from "./connect/provider-credential.js";
import type { ConnectVendor } from "./connect/store.js";
import { VENDOR_PROFILES, vendorAtAddress, vendorEnvApiKey } from "./connect/vendor-metadata.js";
import { resolveVertexServiceAccount } from "./connect/vertex-service-account.js";
import { loadGatewayAuth } from "./gateway-auth-store.js";

type Methods = readonly (ManagedLoginMethod | undefined)[];
type SignInEnv = Readonly<Record<string, string | undefined>>;

const CLAUDE_CODE = "claude-code";
/** What a rule may call the Future AGI gateway, beside `gateway`. The managed settings page uses the first. */
const GATEWAY_NAMES = ["future-agi", "futureagi"];
const CLAUDE_CODE_SIGN_IN: Methods = ["oauth-browser"];
/** An endpoint the person gave by address, with or without a key. */
const ENDPOINT: Methods = ["gateway", "custom", "api-key"];
/** A saved sign-in does not say whether it was made in the browser or with a device code. */
const SIGN_IN: Methods = ["oauth-browser", "oauth-device"];

const vendorOf = (name: string | undefined): ConnectVendor | undefined =>
  chatProviderCatalogEntryForBackend(name)?.vendor;
const backendOf = (name: string | undefined): string | undefined =>
  name === undefined ? undefined : chatProviderBackendId(name);
const isSet = (env: SignInEnv, name: string): boolean => Boolean(env[name]?.trim());

/**
 * Whether the backend `gateway` is the Future AGI gateway (its own address, or the one of the login or of the one key), and
 * not another server the person gave by address.
 */
function isFutureAgiGateway(env: SignInEnv, given: string | undefined): boolean {
  const address = given?.trim() || env["OMEGA_MODEL_BASE_URL"]?.trim();
  if (!address || isFutureAgiAddress(address)) return true;
  const host = (url: string | undefined): string | undefined =>
    url !== undefined && URL.canParse(url) ? new URL(url).host : undefined;
  const login = loadGatewayAuth(env as NodeJS.ProcessEnv)?.gatewayUrl;
  return (
    host(address) !== undefined &&
    [env["AGENTCC_BASE_URL"], env["OMEGA_GATEWAY_URL"], login].some(
      (known) => host(known) === host(address),
    )
  );
}

/**
 * Every name a rule may give a provider: its vendor, its backend and the short name it was asked by. `address` is where a
 * command sends, when it does not go by the environment.
 */
export function signInNames(
  env: SignInEnv,
  asked: string | undefined,
  { credentialVendor, address }: { credentialVendor?: string | undefined; address?: string } = {},
): string[] {
  const vendor = vendorOf(credentialVendor) ?? vendorOf(asked);
  const same = vendor === undefined || vendorOf(asked) === vendor;
  const local = backendOf(asked) === CLAUDE_CODE ? "anthropic" : undefined; // the Claude subscription of its own program
  const ours = backendOf(asked) === "gateway" && isFutureAgiGateway(env, address);
  const gateway = same && ours ? ["gateway", ...GATEWAY_NAMES] : [];
  // Whose server answers. Where nobody named a provider, its credential says which one Omega chose. A server that only
  // OMEGA_MODEL_BASE_URL names is left to the login methods then, unless it is Future AGI's.
  const chosen = asked ?? (credentialVendor === "gateway" ? undefined : credentialVendor);
  const at =
    chosen === undefined
      ? undefined
      : providerBehind(env, chosen, address ?? coreAddress(env, chosen));
  if (at === "gateway") return [...ONE_KEY_NAMES]; // what is sent to Future AGI needs a rule that names it
  const names = [vendor, local, ...gateway, ...(same ? [backendOf(asked), asked?.trim()] : []), at];
  return [...new Set(names.filter((name) => name !== undefined))];
}

/**
 * The first refusal of the rules for a provider that goes by any one of `names` and signs in by any one of `methods`, or
 * that they allow it.
 */
export function checkSignInOf(
  settings: ManagedSettings,
  env: SignInEnv,
  names: readonly string[],
  methods: Methods,
  org?: string,
): ManagedCheckResult {
  const orgId = org ?? env["OMEGA_ORG_ID"]?.trim();
  const attempts = methods.flatMap((method) =>
    (names.length > 0 ? names : [undefined]).map((provider) => ({ method, provider })),
  );
  let refused: ManagedCheckResult | undefined;
  for (const { method, provider } of attempts) {
    const result = checkManagedLoginPolicy(settings, {
      ...(method !== undefined ? { method } : {}),
      ...(provider !== undefined ? { provider } : {}),
      ...(orgId ? { orgId } : {}),
    });
    if (result.allowed) return result;
    refused ??= { ...result, reason: `${result.reason}${wayOut(settings, env, method)}` };
  }
  return refused ?? { allowed: true };
}

/** Between a gateway and a key of a vendor, when the rules allow only the one that did not answer: what works. */
function wayOut(
  settings: ManagedSettings,
  env: SignInEnv,
  method: ManagedLoginMethod | undefined,
): string {
  const works = (provider: string, other: ManagedLoginMethod): boolean =>
    checkManagedLoginPolicy(settings, { provider, method: other }).allowed;
  if (method === "api-key" && isSet(env, "AGENTCC_API_KEY") && works("gateway", "gateway"))
    return " Your AGENTCC_API_KEY is a gateway key: name the gateway instead, with --backend gateway.";
  if (method !== "gateway") return "";
  for (const vendor of Object.keys(VENDOR_PROFILES) as ConnectVendor[]) {
    const key = vendorEnvApiKey(vendor, env);
    if (key !== undefined && key.shared !== true && works(vendor, "api-key"))
      return ` ${key.envVar} is a key the rules allow: name its provider, with --backend ${chatProviderBackendId(vendor)}.`;
  }
  return "";
}

function inferred(env: SignInEnv, backend: string | undefined): ManagedLoginMethod | undefined {
  return inferActiveManagedLoginMethod({
    ...(backend !== undefined ? { backend } : {}),
    env: env as NodeJS.ProcessEnv,
  });
}

/** How a provider signs in that takes the account of a cloud, or undefined for any other. */
function cloudMethods(env: SignInEnv, id: string | undefined): Methods | undefined {
  if (id === "bedrock") {
    const key = isSet(env, "AWS_BEARER_TOKEN_BEDROCK") || isSet(env, "AWS_ACCESS_KEY_ID");
    return key ? ["api-key"] : ["api-key", ...SIGN_IN]; // a profile, which may be either
  }
  if (id !== "vertex" && id !== "vertex-anthropic") return undefined;
  const file = env["GOOGLE_APPLICATION_CREDENTIALS"]?.trim();
  const signedIn = file !== undefined && file !== "" && !resolveVertexServiceAccount(file).ok;
  return signedIn ? [...SIGN_IN, "api-key"] : ["api-key"]; // the key file of a service account
}

/** The login methods the name alone says (`gateway`, `ollama`), or the cloud account a provider takes. */
export function namedLoginMethods(env: SignInEnv, asked: string | undefined): Methods | undefined {
  if (backendOf(asked) === CLAUDE_CODE) return CLAUDE_CODE_SIGN_IN;
  const method = asked === undefined ? undefined : inferred({ HOME: "" }, backendOf(asked));
  if (method === undefined) return cloudMethods(env, backendOf(asked));
  const vendor = vendorOf(asked);
  const keyed =
    method === "custom" && vendor !== undefined && vendorEnvApiKey(vendor, env) !== undefined;
  return keyed ? [method, "api-key"] : [method]; // a local server may also ask for a key
}

/** The ways the credential of a resolved provider may count as signed in. */
function resolvedMethods(
  provider: ModelProvider,
  asked: string | undefined,
  env: SignInEnv,
): Methods {
  const credential = providerCredential(provider);
  if (credential?.vendor === "gateway") return ["gateway"];
  if (credential?.authMode === "oauth") return SIGN_IN;
  const named = namedLoginMethods(env, asked);
  if (credential?.authMode === "apiKey" && named?.includes("custom") !== true) return ["api-key"];
  if (credential !== undefined) return ["api-key", "custom"]; // the key of a custom provider or of a local server
  if (named !== undefined) return named;
  // The gateway's one key stands in for a vendor without a credential of its own.
  if (vendorOf(asked) !== undefined && isSet(env, "AGENTCC_API_KEY")) return ["gateway"];
  return [inferred(env, asked)];
}

/** A resolved provider, and the name it was asked by: a flag, the saved config, or the saved choice. */
export interface SignInAttempt {
  readonly provider: Pick<ModelProvider, "route">;
  readonly asked: string | undefined;
  /** False when nobody named the backend. The rules on providers then leave a server of the person's own. */
  readonly named: boolean;
  /** How the route signs in, for a provider that keeps no record of its credential. */
  readonly method?: ManagedLoginMethod | undefined;
  readonly org?: string | undefined;
}

/**
 * Where the requests go of a provider that the CLI does not know: to the address in the person's own file, which wins over
 * core's provider of the same name, or to where core sends them, which can come from a variable of the provider's own.
 */
export function coreAddress(env: SignInEnv, provider: string | undefined): string | undefined {
  if (
    provider === undefined ||
    backendOf(provider) === "gateway" ||
    vendorOf(provider) !== undefined
  )
    return undefined;
  const added = addedProviderAddress(provider);
  if (added !== undefined) return added;
  const { AGENTCC_API_KEY: _oneKey, ...own } = env; // its requests go to Future AGI by another rule
  try {
    return describeModelRoute(`${provider.trim()}:any`, { env: own }).requestUrl;
  } catch {
    return undefined; // a name of the CLI's own
  }
}

/** What the sign-in rules say to a resolved provider. */
export function checkSignIn(
  settings: ManagedSettings,
  env: SignInEnv,
  { provider: resolved, asked, named, method, org }: SignInAttempt,
): ManagedCheckResult {
  if (settings.auth === undefined) return { allowed: true };
  const provider = resolved as ModelProvider;
  const credential = providerCredential(provider);
  // The saved Future AGI login answers for the models of every vendor. What the rules on providers are about is the login.
  if (credential?.vendor === "gateway" && credential.source === "store")
    return checkGatewayLogin(settings, env, org);
  // Core built it on the gateway's one key: the request goes to Future AGI, whatever provider was asked for.
  if (credential === undefined && provider.billingSource === "managed") {
    const paid = checkSignInOf(settings, env, ONE_KEY_NAMES, ["gateway"], org);
    return asked === undefined ? paid : explained(paid, asked, env);
  }
  const ours = credential?.vendor === "gateway" && isFutureAgiGateway(env, undefined);
  const name = asked ?? (ours ? "gateway" : undefined);
  const names = signInNames(env, name, { credentialVendor: credential?.vendor });
  const methods =
    method !== undefined && credential === undefined
      ? [method]
      : resolvedMethods(provider, asked, env);
  const oneKey = methods.join() === "gateway" ? oneKeyNames(env, asked) : [];
  if (oneKey.length > 0)
    return explained(checkSignInOf(settings, env, oneKey, methods, org), asked!, env);
  const result = checkSignInOf(
    settings,
    env,
    !named && !ours && backendOf(asked) === "gateway" ? [] : names,
    methods,
    org,
  );
  return permittingFutureAgi(result, env, asked ?? credential?.vendor);
}

/**
 * A refusal by the list of providers of a request to Future AGI's own address: it says where the request would go, whatever
 * name it goes by, and what permits it.
 */
export function permittingFutureAgi(
  result: ManagedCheckResult,
  env: SignInEnv,
  asked: string | undefined,
  address?: string,
): ManagedCheckResult {
  if (result.allowed || !result.reason.startsWith("Provider ")) return result;
  const sentTo = address ?? coreAddress(env, asked);
  if (providerAtSetAddress(env, asked ?? "gateway", sentTo) !== "gateway") return result;
  const file = loadManagedSettings(env as NodeJS.ProcessEnv).sourcePath ?? "the managed settings";
  return {
    ...result,
    reason: `${result.reason} The request would go to Future AGI. To permit that, an administrator adds "future-agi" or "gateway" to auth.allowedProviders in ${file}.`,
  };
}

export const ONE_KEY_NAMES: readonly string[] = ["gateway", ...GATEWAY_NAMES];

/** A refusal of the one key that answers for `asked` names the gateway, which nobody typed. This says why. */
function explained(result: ManagedCheckResult, asked: string, env: SignInEnv): ManagedCheckResult {
  if (result.allowed || !result.reason.startsWith("Provider ")) return result;
  const vendor = vendorOf(asked);
  const label = vendor === undefined ? asked.trim() : VENDOR_PROFILES[vendor].label;
  const own = vendor === undefined ? undefined : vendorEnvApiKey(vendor, env)?.envVar;
  const why =
    own === undefined
      ? `There is no key for ${label.replace(/ \(.*\)$/u, "")} here, so your AGENTCC_API_KEY would answer, which is a key of Future AGI.`
      : `Your AGENTCC_API_KEY would answer here, which is a key of Future AGI, and not the key in ${own}. A chat with --backend ${vendor} uses that one.`;
  return { ...result, reason: `${result.reason} ${why}` };
}

/**
 * What a rule may call the gateway when its one key answers for `vendor`: the request goes there, so the rules are asked
 * about the gateway and not about the vendor. Empty when that key does not answer. It is always the Future AGI gateway.
 */
export function oneKeyNames(env: SignInEnv, vendor: string | undefined): readonly string[] {
  return vendor !== undefined && oneKeyAnswersFor(env, vendor) ? ONE_KEY_NAMES : [];
}

/**
 * Whether the gateway's one key answers for `vendor`, by the environment. Core decides, because it sends a key of the
 * vendor's own first and reads more variables than the CLI knows. False for a vendor that core does not know and for one
 * that takes no key.
 */
export function oneKeyAnswersFor(env: SignInEnv, vendor: string): boolean {
  const known = vendorOf(vendor);
  if (known !== undefined && vendorEnvApiKey(known, env) !== undefined) return false;
  return coreSendsOneKey(env, vendor);
}

/** {@link oneKeyAnswersFor} for a provider that core builds from `env`: a key that only the CLI reads does not count. */
export function coreSendsOneKey(env: SignInEnv, vendor: string): boolean {
  if (!isSet(env, "AGENTCC_API_KEY")) return false;
  const known = vendorOf(vendor);
  const answers = [vendor.trim(), ...(known !== undefined ? [known] : [])].flatMap((name) => {
    try {
      return [describeModelRoute(`${name}:any`, { env }).billing !== undefined];
    } catch {
      return []; // a name of the CLI's own
    }
  });
  return answers.length > 0 && !answers.includes(false);
}

/** What the sign-in rules say to the saved Future AGI login: the same as to `--backend gateway`. */
function checkGatewayLogin(
  settings: ManagedSettings,
  env: SignInEnv,
  org?: string,
): ManagedCheckResult {
  const address = loadGatewayAuth(env as NodeJS.ProcessEnv)?.gatewayUrl;
  const names = signInNames(env, "gateway", address === undefined ? {} : { address });
  return checkSignInOf(settings, env, names, ["gateway"], org);
}

/**
 * Whether the sign-in rules forbid the saved Future AGI login, so that a chat which names no provider passes over it. The
 * organization is left to the start of the chat, which says which one it wants.
 */
export function gatewayLoginForbidden(env: SignInEnv): boolean {
  const { settings } = loadManagedSettings(env as NodeJS.ProcessEnv);
  return settings.auth !== undefined && !checkGatewayLogin(settings, withPermittedOrg(env)).allowed;
}

/** The chat's surroundings with the organization of `--org` in the place of OMEGA_ORG_ID, so that every later question to the sign-in rules is about it. */
export function withTypedOrg<T extends { readonly env?: NodeJS.ProcessEnv }>(
  io: T,
  org: string | undefined,
): T {
  const env = io.env ?? process.env;
  if (org === undefined || loadManagedSettings(env).settings.auth === undefined) return io;
  return { ...io, env: { ...env, OMEGA_ORG_ID: org } };
}

/** `env` with an organization that the rules permit, for a question that is only about the provider or the login method. */
export function withPermittedOrg(env: SignInEnv): NodeJS.ProcessEnv {
  const { auth } = loadManagedSettings(env as NodeJS.ProcessEnv).settings;
  return { ...env, OMEGA_ORG_ID: auth?.forceOrgId ?? auth?.allowedOrgIds?.[0] };
}

/**
 * Why the sign-in rules refuse a resolved backend, or undefined when they allow it. `asked` is the name it was asked by.
 * `named` says that the command line names it.
 */
export function signInRuleRefusal(
  env: SignInEnv,
  resolved: { readonly provider: Pick<ModelProvider, "id" | "route">; readonly model?: string },
  asked: string | undefined,
  named = false,
): string | undefined {
  if (resolved.provider.id === "echo" && resolved.model === undefined) return undefined; // offline
  if (backendOf(asked) === CLAUDE_CODE) return undefined; // asked where it is resolved
  const { settings } = loadManagedSettings(env as NodeJS.ProcessEnv);
  return worded(checkSignIn(settings, env, { provider: resolved.provider, asked, named }));
}

function worded(result: ManagedCheckResult): string | undefined {
  return result.allowed ? undefined : `Blocked by managed settings: ${result.reason}`;
}

/** How a command that builds its own provider reaches it, where that is not the vendor's address and a key. */
export interface CommandSignIn {
  readonly method?: ManagedLoginMethod | undefined;
  readonly address?: string | undefined;
  /**
   * Whether the gateway's one key is the one that is sent: "provider" when the provider itself says that Future AGI
   * pays, "environment" when the command builds the provider from the environment it is asked about, so that no other
   * key can be sent than one found there, "chat" when a chat does so, which first takes a key that only the CLI reads,
   * "none" when a key of the provider's own is sent, which may not be in that environment. Left out where nothing of this
   * is known; the rules then go by the vendor alone.
   */
  readonly oneKey?: "provider" | "environment" | "chat" | "none" | undefined;
}

/** How a command signs in that sends a key it was given, to `address` or to the vendor, and never the gateway's one key. */
export const withOwnKey = (address: string | undefined): CommandSignIn =>
  address === undefined ? { method: "api-key" } : { address };

/** {@link signInRuleRefusal} for a command that builds its provider from `vendor` and a key in the environment. */
export function commandSignInRefusal(
  env: SignInEnv,
  vendor: string | undefined,
  { method, address, oneKey }: CommandSignIn = {},
): string | undefined {
  const { settings } = loadManagedSettings(env as NodeJS.ProcessEnv);
  if (settings.auth === undefined) return undefined;
  const id = backendOf(vendor);
  if (id === "echo") return undefined;
  if (id === CLAUDE_CODE)
    return worded(checkSignInOf(settings, env, ["anthropic"], CLAUDE_CODE_SIGN_IN));
  const at = vendorAtAddress(address);
  // Where the one key pays, the request goes to Future AGI: the rules are asked about the gateway and not about the vendor.
  if (oneKey === "provider") {
    const paid = checkSignInOf(settings, env, ONE_KEY_NAMES, ["gateway"]);
    if (paid.allowed) return undefined;
    return `${worded(paid)} The request would go to Future AGI, with AGENTCC_API_KEY.`;
  }
  const byEnvironment =
    (oneKey === "environment" || oneKey === "chat") &&
    address === undefined &&
    method === undefined;
  const sendsOneKey = oneKey === "chat" ? oneKeyAnswersFor : coreSendsOneKey;
  if (byEnvironment && vendor !== undefined && sendsOneKey(env, vendor))
    return worded(explained(checkSignInOf(settings, env, ONE_KEY_NAMES, ["gateway"]), vendor, env));
  // A key sent to a server of the person's own is not a key of the vendor whose protocol it speaks.
  const own =
    id === undefined ||
    id === "gateway" ||
    (address !== undefined && (at === undefined || at === "gateway"));
  const names =
    at === "gateway"
      ? ONE_KEY_NAMES
      : at !== undefined && id !== "gateway"
        ? [at]
        : [
            ...(at !== undefined ? [at] : []),
            ...signInNames(env, vendor, address === undefined ? {} : { address }),
            ...(own ? ["gateway", "custom"] : []),
          ];
  const methods = (): Methods => {
    if (method !== undefined) return [method];
    if (own)
      return id === "gateway" || id === undefined ? ENDPOINT : ["api-key", "custom", "gateway"];
    const known = namedLoginMethods(env, vendor);
    if (known !== undefined) return known;
    if (oneKey !== undefined || !isSet(env, "AGENTCC_API_KEY")) return ["api-key"];
    // Where it is not known which key is sent, it may be either one for a vendor that only core knows.
    if (vendor === undefined || vendorOf(vendor) === undefined) return ["api-key", "gateway"];
    return [oneKeyAnswersFor(env, vendor) ? "gateway" : "api-key"];
  };
  const result = checkSignInOf(settings, env, names, methods());
  return worded(permittingFutureAgi(result, env, vendor, address));
}

/** Whether the list of allowed providers names `vendor`, or there is no list. The other rules are not asked. */
export function providerListed(env: SignInEnv, vendor: string): boolean {
  const list = loadManagedSettings(env as NodeJS.ProcessEnv).settings.auth?.allowedProviders;
  const names = signInNames(env, vendor);
  return (
    list === undefined ||
    names.some((name) => list.some((rule) => matchesPolicyPattern(rule, name)))
  );
}

/** Whether the rules permit a chat that names no provider to start on Vertex AI. The start itself checks the organization. */
export function vertexPermitted(env: SignInEnv): boolean {
  return commandSignInRefusal(withPermittedOrg(env), "vertex") === undefined;
}

/**
 * `vendor`, which the chat runs on, while the rules still permit it with the credential it sends; else undefined. The
 * company can change its rules while a chat runs.
 */
export function permittedInUse(
  env: SignInEnv,
  vendor: string,
  provider: Pick<ModelProvider, "id" | "route"> | undefined,
): string | undefined {
  if (provider === undefined) return vendor;
  return signInRuleRefusal(withPermittedOrg(env), { provider }, vendor) === undefined
    ? vendor
    : undefined;
}

/** The variable with a key of `vendor` when the rules forbid its saved sign-in and allow that key; else undefined. */
export function keyInsteadOfSignIn(vendor: ConnectVendor, env: SignInEnv): string | undefined {
  const { settings } = loadManagedSettings(env as NodeJS.ProcessEnv);
  if (settings.auth === undefined) return undefined;
  const key = vendorEnvApiKey(vendor, env);
  if (key === undefined || key.shared === true) return undefined;
  const allows = (methods: Methods): boolean =>
    checkSignInOf(settings, env, signInNames(env, vendor), methods).allowed;
  return !allows(SIGN_IN) && allows(["api-key"]) ? key.envVar : undefined;
}

/**
 * The candidates of an automatic choice without the vendors whose credential the sign-in rules forbid, so that Omega
 * chooses among the others. The vendor `inUse` stays: {@link permittedInUse} asked about it.
 */
export function signInAllowedCandidates<
  T extends {
    readonly vendor: string;
    readonly configured: boolean;
    readonly authMode?: "oauth" | "apiKey";
  },
>(candidates: readonly T[], env: SignInEnv, inUse: string | undefined): readonly T[] {
  const { settings } = loadManagedSettings(env as NodeJS.ProcessEnv);
  if (settings.auth === undefined) return candidates;
  const allowed = ({ vendor: name, authMode }: T): boolean => {
    const vendor = vendorOf(name);
    if (vendor === undefined || authMode === undefined)
      return commandSignInRefusal(env, name, { oneKey: "chat" }) === undefined; // the one chosen is asked again
    const saved: Methods =
      authMode === "apiKey" ? (namedLoginMethods(env, name) ?? ["api-key"]) : SIGN_IN;
    return (
      checkSignInOf(settings, env, signInNames(env, name), saved).allowed ||
      (authMode === "oauth" && keyInsteadOfSignIn(vendor, env) !== undefined)
    );
  };
  return candidates.filter(
    (candidate) => !candidate.configured || candidate.vendor === inUse || allowed(candidate),
  );
}

/** What the person is told when a chat passes over the saved Future AGI login that the rules forbid, and who is paid instead. */
export function passedOverLoginLine(provider: ModelProvider, name: string, env: SignInEnv): string {
  const instead = "The managed settings do not allow the saved Future AGI sign-in, so Omega uses";
  if (backendOf(name) === "gateway") {
    const address = env["OMEGA_MODEL_BASE_URL"]?.trim() ?? "";
    const host = URL.canParse(address) ? new URL(address).host : "OMEGA_MODEL_BASE_URL";
    const own = isSet(env, "OMEGA_MODEL_API_KEY") ? " with the key in OMEGA_MODEL_API_KEY" : "";
    return `${instead} the server at ${host}${own}.`;
  }
  const vendor = vendorOf(name);
  const credential = providerCredential(provider);
  const label =
    vendor === undefined ? name : VENDOR_PROFILES[vendor].label.replace(/ \(.*\)$/u, "");
  const key = vendor === undefined ? undefined : vendorEnvApiKey(vendor, env)?.envVar;
  const signedIn = credential?.authMode === "oauth";
  const used =
    credential === undefined || (credential.source === "env" && key === undefined)
      ? label
      : credential.source === "env"
        ? `the key in ${key}`
        : `your saved ${label} ${signedIn ? "sign-in" : "key"}`;
  const bills =
    vendor !== undefined && !signedIn && vendorBillsRequests(vendor, env as NodeJS.ProcessEnv);
  return `${instead} ${used}${bills ? `, and ${label} bills each request` : ""}.`;
}

/** What the person is told once when {@link keyInsteadOfSignIn} decides: the key may be billed, the sign-in was not. */
export function keyInsteadOfSignInLine(
  vendor: ConnectVendor,
  envVar: string,
  env: SignInEnv,
): string {
  const label = VENDOR_PROFILES[vendor].label.replace(/ \(.*\)$/u, "");
  const bills = vendorBillsRequests(vendor, env as NodeJS.ProcessEnv);
  return `The managed settings do not allow the saved ${label} sign-in, so Omega uses the key in ${envVar}${bills ? `, and ${label} bills each request` : ""}.`;
}
