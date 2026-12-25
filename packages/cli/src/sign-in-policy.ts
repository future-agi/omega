/**
 * The managed sign-in rules (`auth`: providers, login methods, organization) at the place where a provider is about to be
 * used: at the start of `omega chat`, and in the commands that name or take a provider. The rules themselves live in
 * `chat/managed-settings.ts`; `model-policy.ts` asks here next to the rules about models.
 *
 * What counts is the credential the provider really uses. Where that is known, the variables of other vendors say nothing.
 */
import { describeModelRoute, type ModelProvider } from "@omega/core";
import {
  checkManagedLoginPolicy,
  inferActiveManagedLoginMethod,
  loadManagedSettings,
  matchesPolicyPattern,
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
import { VENDOR_PROFILES, vendorEnvApiKey } from "./connect/vendor-metadata.js";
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
  const names = [vendor, local, ...gateway, ...(same ? [backendOf(asked), asked?.trim()] : [])];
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
  /** False for a gateway login nobody named: it answers for every provider, so the rules on providers leave it. */
  readonly named: boolean;
  /** How the route signs in, for a provider that keeps no record of its credential. */
  readonly method?: ManagedLoginMethod | undefined;
  readonly org?: string | undefined;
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
  const names = signInNames(env, asked, { credentialVendor: credential?.vendor });
  const said =
    method !== undefined && credential === undefined
      ? [method]
      : resolvedMethods(provider, asked, env);
  // Core sends a key of the vendor's own before the gateway's one key, also one that only core reads.
  const own =
    credential === undefined &&
    provider.billingSource === "caller" &&
    vendorOf(asked) !== undefined;
  const methods: Methods = own && said.join() === "gateway" ? ["api-key"] : said;
  if (methods.join() === "gateway") names.push(...oneKeyNames(env, asked));
  return checkSignInOf(
    settings,
    env,
    !named && backendOf(asked) === "gateway" ? [] : names,
    methods,
    org,
  );
}

const ONE_KEY_NAMES: readonly string[] = ["gateway", ...GATEWAY_NAMES];

/**
 * What a rule may call the gateway when its one key answers for `vendor`: a list that permits the gateway then permits the
 * request. Empty when that key does not answer. It is always the Future AGI gateway.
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
  if (!isSet(env, "AGENTCC_API_KEY")) return false;
  const known = vendorOf(vendor);
  if (known !== undefined && vendorEnvApiKey(known, env) !== undefined) return false;
  const answers = [vendor.trim(), ...(known !== undefined ? [known] : [])].flatMap((name) => {
    try {
      return [describeModelRoute(`${name}:any`, { env }).billing !== undefined];
    } catch {
      return []; // a name of the CLI's own
    }
  });
  return answers.length > 0 && !answers.includes(false);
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

/** The vendor whose own service answers at `address`, or undefined for another server. */
function vendorAt(address: string): string | undefined {
  const host = (url: string | undefined): string | undefined =>
    url !== undefined && URL.canParse(url) ? new URL(url).hostname : undefined;
  const asked = host(address);
  if (asked === undefined) return undefined;
  if (asked === "api.openai.com") return "openai";
  if (asked === "api.anthropic.com") return "anthropic";
  return Object.entries(VENDOR_PROFILES).find(
    ([, profile]) => profile.keyless !== true && host(profile.baseUrl) === asked,
  )?.[0];
}

/** How a command that builds its own provider reaches it, where that is not the vendor's address and a key. */
export interface CommandSignIn {
  readonly method?: ManagedLoginMethod | undefined;
  readonly address?: string | undefined;
  /**
   * Whether the gateway's one key is the one that is sent: "provider" when the provider itself says that Future AGI
   * pays, "environment" when the command builds the provider from the environment it is asked about, so that no other
   * key can be sent than one found there. Left out where neither is known; the rules then go by the vendor alone.
   */
  readonly oneKey?: "provider" | "environment" | undefined;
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
  const at = address === undefined ? undefined : vendorAt(address);
  // A key sent to a server of the person's own is not a key of the vendor whose protocol it speaks.
  const own = id === undefined || id === "gateway" || (address !== undefined && at === undefined);
  const names =
    at !== undefined && id !== "gateway"
      ? [at]
      : [
          ...(at !== undefined ? [at] : []),
          ...signInNames(env, vendor, address === undefined ? {} : { address }),
          ...(own ? ["gateway", "custom"] : []),
          ...(!own && method === undefined && oneKey === "environment"
            ? oneKeyNames(env, vendor)
            : []),
        ];
  if (oneKey === "provider")
    return worded(checkSignInOf(settings, env, [...names, ...ONE_KEY_NAMES], ["gateway"]));
  const methods = (): Methods => {
    if (method !== undefined) return [method];
    if (own)
      return id === "gateway" || id === undefined ? ENDPOINT : ["api-key", "custom", "gateway"];
    const answers = vendor !== undefined && oneKeyAnswersFor(env, vendor);
    if (answers && oneKey === "environment") return ["gateway"];
    const known = namedLoginMethods(env, vendor);
    if (known !== undefined) return known;
    // Where it is not known which key is sent, it may be either one for a vendor that only core knows.
    if (oneKey === undefined && isSet(env, "AGENTCC_API_KEY") && vendorOf(vendor) === undefined)
      return ["api-key", "gateway"];
    return [answers ? "gateway" : "api-key"];
  };
  return worded(checkSignInOf(settings, env, names, methods()));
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

/** The environment for a question that is only about the provider: the start of the chat checks the organization. */
function withPermittedOrg(env: SignInEnv): SignInEnv {
  const { auth } = loadManagedSettings(env as NodeJS.ProcessEnv).settings;
  return auth === undefined
    ? env
    : { ...env, OMEGA_ORG_ID: auth.forceOrgId ?? auth.allowedOrgIds?.[0] };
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
      return commandSignInRefusal(env, name, { oneKey: "environment" }) === undefined; // the one chosen is asked again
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
