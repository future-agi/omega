import path from "node:path";
import { resolveVertexCredentialsPath, type ModelProvider } from "@omega/core";
import { getProviderCredential, normalizeProviderId } from "../auth/keyring.js";
import {
  DEFAULT_PROFILE_NAME,
  canChatOn,
  OMEGA_PROFILE_ENV,
  type ConnectAuthMode,
  type ConnectVendor,
} from "../connect/store.js";
import {
  CONNECT_VENDORS,
  NATIVE_CONNECT_VENDORS,
  VENDOR_PROFILES,
  vendorApiKeyEnvNames,
  vendorEnvApiKey,
  vendorsByEnvKey,
  vendorForBackend,
} from "../connect/vendor-metadata.js";
import { readProviderKeyFile } from "../connect/key-file.js";
import { providerCredential, withProviderCredential } from "../connect/provider-credential.js";
import { resolveVertexServiceAccount } from "../connect/vertex-service-account.js";
import { loadGatewayAuth } from "../gateway-auth-store.js";
import { savedProfileHomes, savedProviderStore } from "./key-stores.js";
import {
  CHAT_MODEL_MEMORY_FILE,
  type ChatModelMemory,
  declinedEnvKeys,
  readChatModelMemory,
  withoutRefusedEnvKeys,
} from "./chat-model-memory.js";
import { writeChatConfigFileAtomically } from "./config.js";
import { keyGoesToOtherServer } from "../connect/own-address.js";
import { chatProviderCatalogEntryForBackend } from "./provider-catalog-data.js"; import type { ChatSessionRoute } from "./session-route.js";
import { loadCustomProviders } from "./custom-providers/with-overlay.js";
import type { CustomProviderDef } from "./custom-providers/types.js";
import { overlayProviderConfigured } from "../connect/model-registry-providers.js";
import { loadModelRegistry } from "../connect/model-registry-overlay.js";
import { profileConnectStore, profileHome } from "./profiles.js";
import { ciEnvironment } from "./directory-trust-line-card.js";
import { checkSignIn, keyInsteadOfSignIn, vertexPermitted } from "../sign-in-policy.js";
import { loadManagedSettings, managedModelRefusal } from "./managed-settings.js";
import { takeEnvKey } from "./taken-env-keys.js";
import type { ChatCommandIo } from "./types.js";
import { valueAfter } from "./utils.js";

export { readChatModelMemory, withoutRefusedEnvKeys };
export type { ChatModelMemory };

/**
 * Which model a plain `omega chat` runs on when nothing names one: no `--backend`, no `--model` and no saved
 * choice. A provider the person signed in to, or whose key they saved, is used without a flag, in the full screen and
 * in line mode, and one line says which. With several, the one used last wins, else the first in the order `omega
 * setup` lists them. A key that is only in the environment is not a choice and never decides here. With no saved
 * provider, an endpoint the person added (`omega provider add`) is used in the same way ({@link addedEndpointChoice}).
 */
export type StoredChatChoice = StoredVendorChoice | AddedEndpointChoice;

export interface StoredVendorChoice {
  readonly vendor: ConnectVendor;
  /** How the saved credential signs in; it decides the default model. */
  readonly authMode: ConnectAuthMode;
  /** What answers for this vendor: a saved sign-in, a saved key, or the variable that is set and wins over a saved key. */
  readonly credential: "sign-in" | "key" | { readonly envVar: string };
  /** True when several providers are saved and this is the one used last. */
  readonly usedLast: boolean;
  /** Another saved provider, for the line that says how to change; absent when this is the only one. */
  readonly other?: ConnectVendor;
}

export interface AddedEndpointChoice {
  /** The endpoint's id, as `--backend` takes it. */
  readonly vendor: string;
  readonly endpointModel: string;
  readonly usedLast: boolean;
  /** Another added endpoint. */
  readonly other?: string;
}

/** The value in `--backend=openai`, also one that starts with `--`, which `valueAfter` leaves out. */
function gluedFlagValue(args: readonly string[], flag: string): string | undefined {
  return args
    .find((arg) => arg.startsWith(`${flag}=`))
    ?.slice(flag.length + 1)
    .trim();
}

/** Whether the launch arguments, a saved gateway login or the environment already name where the chat goes. */
export function chatRouteNamed(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  gatewayLogin = loadGatewayAuth(env) !== undefined,
): boolean {
  if (valueAfter(args, "--backend") !== undefined || valueAfter(args, "--model") !== undefined)
    return true;
  // `--demo` is the offline show, also without a full screen.
  if (args.includes("--demo") || gluedFlagValue(args, "--model") === "echo") return true;
  if (gatewayLogin || env["OMEGA_CHAT_LIVE"]?.trim()) return true;
  // Only a readable Vertex key that the company allows routes the chat; another one does not hide a saved provider.
  const vertexKey = resolveVertexCredentialsPath(env);
  return vertexKey !== undefined && resolveVertexServiceAccount(vertexKey).ok && vertexPermitted(env);
}

/** The vendors with a saved sign-in or key, in setup order. A store that can not be read counts as empty. */
export async function storedChatVendors(
  env: NodeJS.ProcessEnv,
): Promise<ReadonlyMap<ConnectVendor, ConnectAuthMode>> {
  const found = new Map<ConnectVendor, ConnectAuthMode>();
  const store = profileConnectStore(env);
  const connect = await store
    .load()
    .then((config) => config.credentials)
    .catch(() => undefined);
  const accounts = await savedProviderStore(env)
    .list()
    .then((view) => view.accounts)
    .catch(() => []);
  for (const vendor of [...CONNECT_VENDORS, ...NATIVE_CONNECT_VENDORS]) {
    const credential = connect?.[vendor];
    if (credential !== undefined) {
      if (canChatOn(vendor, credential, env)) found.set(vendor, credential.authMode);
      continue;
    }
    // `omega providers add` and `omega login --provider` save in their own files; `--backend <vendor>` reads both.
    const added = accounts.filter(
      (account) =>
        account.providerId === vendor &&
        account.status !== "revoked" &&
        (Object.hasOwn(account, "provenance") ? account.provenance : undefined) !== "connect-v1",
    );
    if (added.some((account) => canChatOn(vendor, { authMode: account.authMethod }, env))) {
      found.set(vendor, "apiKey");
      continue;
    }
    const keyringId = normalizeProviderId(vendor);
    const saved = keyringId === undefined ? undefined : getProviderCredential(keyringId, env);
    const token = saved?.accessToken?.trim();
    if (token && canChatOn(vendor, { authMode: saved?.authMethod }, env))
      found.set(vendor, saved?.authMethod?.includes("oauth") ? "oauth" : "apiKey");
    // `--backend <vendor>` reads a key file before these accounts, so beside one that the chat cannot run on its key answers.
    else if (
      (token || added.length > 0) &&
      canChatOn(vendor, { authMode: "apiKey" }, env) &&
      (await readProviderKeyFile(store.dir, vendor, VENDOR_PROFILES[vendor].aliases ?? [])) !==
        undefined
    )
      found.set(vendor, "apiKey");
  }
  return found;
}

/** A provider whose key is in the environment, and the variable it is in. */
export interface EnvKey {
  readonly vendor: ConnectVendor;
  readonly envVar: string;
}

/** The first set key variable the person said yes to (`env-key-question.ts`). */
export function agreedEnvKey(env: NodeJS.ProcessEnv): EnvKey | undefined {
  const agreed = readChatModelMemory(env).envKeys;
  for (const vendor of agreed.length > 0 ? vendorsByEnvKey(env) : []) {
    const envVar =
      VENDOR_PROFILES[vendor].keyless === true ? undefined : vendorEnvApiKey(vendor, env)?.envVar;
    if (envVar !== undefined && agreed.includes(envVar)) return { vendor, envVar };
  }
  return undefined;
}

/** Remembers the yes for this variable's name, never its value. False when it could not be saved. */
export function rememberEnvKey(env: NodeJS.ProcessEnv, envVar: string): boolean {
  const memory = readChatModelMemory(env);
  return (
    memory.envKeys.includes(envVar) ||
    writeChatModelMemory(env, { ...memory, envKeys: [...memory.envKeys, envVar] })
  );
}

/**
 * A sign-out takes back the yes for the key variables of `vendor`, or for all of them. With a saved profile it does so in
 * both homes when it signs out of all, or when the key it removed was in the default home (`keyDir`). `line` says so,
 * `names` are the variables. `error` says why the yes still counts.
 */
export function takeBackEnvKeys(
  env: NodeJS.ProcessEnv,
  vendor?: string,
  keyDir?: string,
): { readonly line?: string; readonly names?: readonly string[]; readonly error?: string } {
  const named = CONNECT_VENDORS.find((each) => each === vendor);
  if (vendor !== undefined && named === undefined) return {};
  const names = named === undefined ? undefined : vendorApiKeyEnvNames(named);
  const taken = new Set<string>();
  const defaultHome = { ...env, [OMEGA_PROFILE_ENV]: DEFAULT_PROFILE_NAME };
  const both =
    savedProfileHomes(env) !== undefined &&
    (vendor === undefined || keyDir === profileHome(defaultHome));
  for (const home of both ? [env, defaultHome] : [env]) {
    const memory = readChatModelMemory(home);
    const gone = memory.envKeys.filter((name) => names?.includes(name) !== false);
    const paid = (memory.paid ?? []).filter((name) => names !== undefined && !names.includes(name) && name !== vendor);
    if (gone.length === 0 && paid.length === (memory.paid ?? []).length) continue;
    const envKeys = memory.envKeys.filter((name) => !gone.includes(name));
    if (!writeChatModelMemory(home, { ...memory, envKeys, paid })) {
      const file = path.join(profileHome(home), CHAT_MODEL_MEMORY_FILE);
      return {
        error: `Could not take back your yes to the key in ${[...new Set([...gone, ...(memory.paid ?? []).filter((name) => !paid.includes(name))])].join(" and ")}: ${file} can not be written.`,
      };
    }
    for (const name of gone) taken.add(name);
  }
  return taken.size === 0
    ? {}
    : {
        names: [...taken],
        line: `Your yes to the key in ${[...taken].join(" and ")} is taken back: a chat that names no provider no longer uses it.`,
      };
}

/** The vendors whose key the variables `names` hold. */
export function vendorsOfEnvKeys(names: readonly string[]): ConnectVendor[] {
  return CONNECT_VENDORS.filter((vendor) =>
    vendorApiKeyEnvNames(vendor).some((name) => names.includes(name)),
  );
}

/** Remembers the no for this variable's name, so the question is asked once. */
export function refuseEnvKey(env: NodeJS.ProcessEnv, envVar: string): void {
  const memory = readChatModelMemory(env);
  if (memory.refusedEnvKeys.includes(envVar)) return;
  writeChatModelMemory(env, { ...memory, refusedEnvKeys: [...memory.refusedEnvKeys, envVar] });
}

/**
 * {@link storedChatChoice}, else the environment key the person said yes to in this home. The yes counts like a saved
 * provider, so for a script too. Without one, a key that is only in the environment is never used.
 */
export async function personChatChoice(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  /** `false` leaves the saved Future AGI login out, which the company's rules may forbid. */
  gatewayLogin?: false,
): Promise<StoredVendorChoice | undefined> {
  const stored = await storedChatChoice(args, env, gatewayLogin);
  if (stored !== undefined || chatRouteNamed(args, env, gatewayLogin)) return stored;
  const key = agreedEnvKey(env);
  const glued = gluedFlagValue(args, "--backend"); // as in storedChatChoice: a name nobody read is not another provider
  return key === undefined || (glued !== undefined && glued !== key.vendor)
    ? undefined
    : {
        vendor: key.vendor,
        authMode: "apiKey",
        credential: { envVar: key.envVar },
        usedLast: false,
      };
}

/** The saved provider a plain launch uses, or `undefined` when something names a route or nothing is saved. */
export async function storedChatChoice(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  gatewayLogin?: false,
): Promise<StoredVendorChoice | undefined> {
  if (chatRouteNamed(args, env, gatewayLogin)) return undefined;
  await dropRefusedEnvKeys(env);
  const stored = await storedChatVendors(env);
  // A `--backend=` that `chatRouteNamed` does not count as a name never turns into a saved provider.
  const glued = gluedFlagValue(args, "--backend");
  const vendors = [...stored.keys()].filter((vendor) => glued === undefined || vendor === glued);
  const last = readChatModelMemory(env).lastVendor;
  const usedLast = vendors.length > 1 && vendors.some((vendor) => vendor === last);
  const vendor = vendors.find((candidate) => usedLast && candidate === last) ?? vendors[0];
  const authMode = vendor === undefined ? undefined : stored.get(vendor);
  if (vendor === undefined || authMode === undefined) return undefined;
  const other = vendors.find((candidate) => candidate !== vendor);
  // The order `resolveConnectBackend` applies: a saved sign-in (when the company allows it), then the key variable, then a saved key.
  const envKey = vendorEnvApiKey(vendor, env);
  const envWins =
    envKey !== undefined &&
    envKey.shared !== true &&
    (authMode !== "oauth" ||
      keyInsteadOfSignIn(vendor, env) !== undefined ||
      (vendor.startsWith("openai") && Boolean(env["OPENAI_BASE_URL"]?.trim())) ||
      keyGoesToOtherServer(vendor, env, await savedSignInMeta(vendor, env)));
  return {
    vendor,
    authMode,
    credential: envWins ? { envVar: envKey.envVar } : authMode === "oauth" ? "sign-in" : "key",
    usedLast,
    ...(other !== undefined ? { other } : {}),
  };
}

/** What the saved sign-in of `vendor` says about itself, such as the server it was made for. */
async function savedSignInMeta(
  vendor: ConnectVendor,
  env: NodeJS.ProcessEnv,
): Promise<Readonly<Record<string, string>> | undefined> {
  const saved = await profileConnectStore(env)
    .load()
    .catch(() => undefined);
  return saved?.credentials[vendor]?.meta;
}

/**
 * The endpoints the person added themselves and that can be called now: their `~/.omega/providers.json` and
 * `~/.omega/models.json`. An endpoint of a project's own file never counts, also in a trusted folder: which server gets
 * the text of a plain chat is not for a repository to choose. Neither does one with the name of a provider Omega knows:
 * the text could go to that provider.
 */
function addedEndpoints(env: NodeJS.ProcessEnv): readonly CustomProviderDef[] {
  const own = new Set(
    loadModelRegistry({ env })
      .providers.filter((provider) => provider.layer === "global")
      .map((provider) => provider.id.toLowerCase()),
  );
  return loadCustomProviders(env).filter(
    (def) =>
      chatProviderCatalogEntryForBackend(def.id) === undefined &&
      (def.source !== "models.json" || own.has(def.id.toLowerCase())) &&
      overlayProviderConfigured(def, env),
  );
}

/**
 * Whether the company's rules permit a provider that Omega takes or offers by itself, so that a start with its name is
 * not refused. That start itself checks the organization.
 */
export function unnamedRoutePermitted(
  route: Pick<CustomProviderDef, "id" | "keyless"> &
    Partial<Pick<CustomProviderDef, "defaultModel">>,
  env: NodeJS.ProcessEnv,
): boolean {
  const { id, defaultModel: model } = route;
  if (model !== undefined && managedModelRefusal(env, model, id) !== undefined) return false;
  const { settings } = loadManagedSettings(env);
  // The credential record that resolveCustomProviderBackend gives it, which says how it signs in.
  const provider = withProviderCredential(
    { id: model ?? id } as ModelProvider,
    route.keyless === true
      ? undefined
      : { vendor: id, source: "env", place: "env", held: async () => true },
  );
  const org = settings.auth?.forceOrgId ?? settings.auth?.allowedOrgIds?.[0];
  return checkSignIn(settings, env, { provider, asked: id, named: true, org }).allowed;
}

/**
 * The endpoint the person added that answers a plain chat: nothing names a route, no provider is saved, and no key of
 * the environment got a yes. A store of saved keys that can not be read may hold a provider, so then nothing is chosen.
 * Nobody named the endpoint, so one that the rules do not permit is passed over.
 */
export async function addedEndpointChoice(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<AddedEndpointChoice | undefined> {
  if (chatRouteNamed(args, env) || agreedEnvKey(env) !== undefined) return undefined;
  try {
    await profileConnectStore(env).load();
    await savedProviderStore(env).list();
    if ((await storedChatVendors(env)).size > 0) return undefined;
    // `--backend=echo` never turns into an endpoint; `--backend=lab` is the endpoint `lab` or nothing.
    const glued = gluedFlagValue(args, "--backend");
    const endpoints = addedEndpoints(env).filter(
      (def) => (glued === undefined || def.id === glued) && unnamedRoutePermitted(def, env),
    );
    const last = readChatModelMemory(env).lastVendor;
    const lastUsed = endpoints.length > 1 ? endpoints.find(({ id }) => id === last) : undefined;
    const endpoint = lastUsed ?? endpoints[0];
    if (endpoint === undefined) return undefined;
    const another = endpoints.find(({ id }) => id !== endpoint.id);
    return {
      vendor: endpoint.id,
      endpointModel: endpoint.defaultModel,
      usedLast: lastUsed !== undefined,
      ...(another !== undefined ? { other: another.id } : {}),
    };
  } catch {
    return undefined;
  }
}

/** The vendor's name without its own bracket: `Anthropic`, not `Anthropic (Claude)`, before `(<model>)`. */
export function chatVendorName(vendor: ConnectVendor): string {
  return VENDOR_PROFILES[vendor].label.replace(/ \(.*\)$/u, "");
}

/** `Using OpenAI (gpt-4o) with your saved key.`, and with several saved providers why this one and how to change it. */
export function storedChatChoiceLine(choice: StoredChatChoice, model: string): string {
  if ("endpointModel" in choice) {
    const using = `Using ${choice.vendor} (${model})`;
    if (choice.other === undefined) return `${using}, the endpoint you added.`;
    return (
      `${using}, ${choice.usedLast ? "the endpoint you used last" : "the first endpoint you added"}. ` +
      `To change it: /model in the chat, or start with --backend ${choice.other}.`
    );
  }
  const credential =
    typeof choice.credential === "object"
      ? `the key in ${choice.credential.envVar}`
      : `your saved ${choice.credential}`;
  const using = `Using ${chatVendorName(choice.vendor)} (${model}) with ${credential}`;
  if (choice.other === undefined) return `${using}.`;
  return (
    `${using}, ${choice.usedLast ? "the provider you used last" : "the first of your saved providers"}. ` +
    `To change it: /model in the chat, or start with --backend ${choice.other}.`
  );
}

function writeChatModelMemory(env: NodeJS.ProcessEnv, memory: ChatModelMemory): boolean {
  try {
    const file = path.join(profileHome(env), CHAT_MODEL_MEMORY_FILE);
    writeChatConfigFileAtomically(file, { ...memory }, false);
    return true;
  } catch {
    return false; // A read-only home costs the memory, never the chat.
  }
}

/** Remembers the provider a chat just used, when it is one the person saved, or with none saved an endpoint they added. */
export async function rememberChatVendor(env: NodeJS.ProcessEnv, vendor: string): Promise<void> {
  const memory = readChatModelMemory(env);
  if (memory.lastVendor === vendor) return;
  const saved = await storedChatVendors(env);
  if (saved.size > 0) {
    if (!saved.has(vendor as ConnectVendor)) return;
  } else {
    // Which endpoint was used last only matters when there are several.
    const added = addedEndpoints(env);
    if (added.length < 2 || !added.some(({ id }) => id === vendor)) return;
  }
  writeChatModelMemory(env, { ...memory, lastVendor: vendor });
}

/**
 * What pays for a chat on `route`: a saved key pays for a key, a saved sign-in for a plan. For what is not saved, `name` is the
 * variable with its key, else the provider.
 */
async function payerOf(
  env: NodeJS.ProcessEnv,
  { provider, payer }: ChatSessionRoute,
): Promise<{ readonly name: string; readonly isSaved: boolean }> {
  if (payer === "gateway") return { name: payer, isSaved: false };
  const saved = await storedChatVendors(env);
  const modes = [provider, ...(provider === "openai" ? ["openai-chatgpt"] : [])].map((name) => saved.get(name as ConnectVendor));
  const isSaved = modes.includes(payer === "key" ? "apiKey" : "oauth");
  const vendor = CONNECT_VENDORS.find((each) => each === provider);
  const variable = isSaved || payer !== "key" || vendor === undefined ? undefined : vendorEnvApiKey(vendor, env)?.envVar;
  return { name: variable ?? provider, isSaved };
}

/** Remembers it once a chat got an answer that the person had started on `route` or moved there. Never a key. */
export async function rememberPayer(env: NodeJS.ProcessEnv, route: ChatSessionRoute): Promise<void> {
  const { name, isSaved } = await payerOf(env, route);
  const memory = readChatModelMemory(env);
  if (isSaved || memory.paid?.includes(name) === true) return;
  writeChatModelMemory(env, { ...memory, paid: [...(memory.paid ?? []), name] });
}

/**
 * Whether this person still uses what pays for `route`: it is saved, the provider takes no key, they added it themselves, they said yes
 * to its key, or a chat of theirs got an answer that it paid. A key that is only in the environment is no choice, also not beside a
 * sign-in with the same provider.
 */
export async function payerKnown(env: NodeJS.ProcessEnv, route: ChatSessionRoute): Promise<boolean> {
  if (addedEndpoints(env).some(({ id }) => id === route.provider)) return true;
  const vendor = CONNECT_VENDORS.find((each) => each === route.provider);
  if (vendor !== undefined && VENDOR_PROFILES[vendor].keyless === true) return true;
  const { name, isSaved } = await payerOf(env, route);
  const { envKeys, paid = [] } = readChatModelMemory(env);
  return isSaved || [...envKeys, ...paid].includes(name);
}

/** A person who can answer a question: the CLI's own terminal, not `--json`, a prompt argument, piped input or CI. */
export function personAtTerminal(
  io: ChatCommandIo,
  json: boolean,
  terminal = process.stdin.isTTY === true && process.stdout.isTTY === true,
): boolean {
  return (
    terminal &&
    !json &&
    io.oneShot !== true &&
    io.stdin === undefined &&
    io.stdout === undefined &&
    io.isTty !== false &&
    !ciEnvironment(io.env ?? process.env)
  );
}

/** Printed after every answer of the offline echo a person chose at a terminal. A script gets the bare echo. */
export const DEMO_ANSWER_LINE =
  "Offline demo: this repeats your message, no AI model answered. /login connects one.";

/** The environment without any provider's key, for the model list of a launch that runs on no provider yet. */
export function withoutProviderKeys(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const keys = new Set(
    CONNECT_VENDORS.flatMap((vendor) =>
      VENDOR_PROFILES[vendor].keyless === true ? [] : vendorApiKeyEnvNames(vendor),
    ),
  );
  return Object.fromEntries(Object.entries(env).filter(([name]) => !keys.has(name)));
}

/** The model options for the setup guide: a key the person just said no to does not make its provider ready there. */
export function optionsWithoutRefusedKeys<
  T extends { readonly vendor: string; readonly configured: boolean; readonly via?: string },
>(options: readonly T[], env: NodeJS.ProcessEnv): readonly T[] {
  const left = withoutRefusedEnvKeys(env);
  if (left === env) return options;
  const refused = new Set<string>(
    CONNECT_VENDORS.filter(
      (vendor) =>
        vendorEnvApiKey(vendor, env) !== undefined && vendorEnvApiKey(vendor, left) === undefined,
    ),
  );
  return options.map((option) =>
    option.via === "env" && refused.has(option.vendor)
      ? { ...option, configured: false, via: "none" }
      : option,
  );
}

/**
 * The line for a chat that runs on a key variable the person once said no to: the command or the folder's settings name
 * its provider, and nothing else is saved for it. It reads the credential that `provider` sends, not the name that was
 * typed: with a Future AGI login `--model openai/<model>` is paid by that login. Read it after the provider is resolved,
 * when {@link dropRefusedEnvKeys} has taken out the variables that gave way.
 */
export function refusedKeyInUseLine(
  provider: ModelProvider | undefined,
  model: string,
  env: NodeJS.ProcessEnv,
  person = startedByPerson(env),
): string | undefined {
  const sent = person ? providerCredential(provider) : undefined;
  const vendor = sent?.source === "env" ? vendorForBackend(sent.vendor) : undefined;
  if (vendor === undefined || VENDOR_PROFILES[vendor].keyless === true) return undefined;
  const envVar = vendorEnvApiKey(vendor, env)?.envVar;
  if (envVar === undefined || !declinedEnvKeys(env).includes(envVar))
    return undefined;
  return (
    `Using ${chatVendorName(vendor)} (${model}) with the key in ${envVar}. You said no to this key before: ` +
    `nothing else is saved for ${chatVendorName(vendor)}. To use another key: omega login ${vendor}.`
  );
}

/** Whether a person started this run: its input or its output is a terminal. A pipe on one side does not change who pays. */
export function startedByPerson(env: NodeJS.ProcessEnv): boolean {
  return (process.stdin.isTTY === true || process.stdout.isTTY === true) && !ciEnvironment(env);
}

/**
 * A variable wins over a saved key everywhere ({@link storedChatChoice}). Once the person said no to it and saved
 * something else for that provider, the saved one has to answer. So the provider's key variables are taken out of `env`
 * itself: then nothing in this process reads them, and neither does an `omega` it starts, which has no terminal of its
 * own to ask; only a tool server that names one still gets it (`taken-env-keys.ts`). With nothing saved they stay, for a launch that names the provider. A script keeps the order it always
 * had: nobody said no for it.
 */
export async function dropRefusedEnvKeys(
  env: NodeJS.ProcessEnv,
  person = startedByPerson(env),
): Promise<void> {
  const refused = person ? declinedEnvKeys(env) : [];
  if (refused.length === 0) return;
  const asked = CONNECT_VENDORS.filter((vendor) => {
    const key = VENDOR_PROFILES[vendor].keyless === true ? undefined : vendorEnvApiKey(vendor, env);
    return key !== undefined && refused.includes(key.envVar);
  });
  if (asked.length === 0) return;
  const saved = await storedChatVendors(env);
  const { dir } = profileConnectStore(env);
  for (const vendor of asked) {
    if (
      !saved.has(vendor) &&
      (await readProviderKeyFile(dir, vendor, VENDOR_PROFILES[vendor].aliases ?? [])) === undefined
    )
      continue;
    for (const name of vendorApiKeyEnvNames(vendor)) takeEnvKey(env, name);
  }
}

/** The providers that would run on a key variable the person said no to. */
function refusedVendors(env: NodeJS.ProcessEnv): readonly ConnectVendor[] {
  const refused = declinedEnvKeys(env);
  if (refused.length === 0) return [];
  return CONNECT_VENDORS.filter((vendor) => {
    const profile = VENDOR_PROFILES[vendor];
    // A subscription's profile names its vendor's variable too, but never signs in with it.
    const envVar = vendorEnvApiKey(vendor, env)?.envVar ?? profile.apiKeyEnv;
    return profile.keyless !== true && refused.includes(envVar) && Boolean(env[envVar]?.trim());
  });
}

/** What a person's own choices change where Omega chooses the provider itself. */
export interface PersonAutoChoice {
  /** Every provider they saved a key or sign-in for, also with `omega providers add`. */
  readonly saved: ReadonlyMap<string, ConnectAuthMode>;
  /** The providers that are left out: only a key variable they said no to would pay there. Also their own custom ones. */
  readonly refused: ReadonlySet<string>;
}

/**
 * For `--model auto`, `/model auto` and the provider that takes over when one fails. `named` is the provider that `--backend`
 * names for this chat: it stays, also on a refused variable. Both are empty for a script and for a person who said no to no
 * variable: they choose as they always did.
 */
export async function personAutoChoice(
  env: NodeJS.ProcessEnv,
  named?: string,
  person = startedByPerson(env),
): Promise<PersonAutoChoice> {
  const refusedEnvKeys = declinedEnvKeys(env);
  if (!person || refusedEnvKeys.length === 0) return { saved: new Map(), refused: new Set() };
  await dropRefusedEnvKeys(env, person);
  const saved = new Map(await storedChatVendors(env));
  const { dir } = profileConnectStore(env);
  // A key in a file (`<provider>.key`) is a saved one too, and the variable gave way to it.
  for (const vendor of vendorsOfEnvKeys(refusedEnvKeys))
    if (
      !saved.has(vendor) &&
      (await readProviderKeyFile(dir, vendor, VENDOR_PROFILES[vendor].aliases ?? [])) !== undefined
    )
      saved.set(vendor, "apiKey");
  const refused = new Set<string>(
    refusedVendors(env).filter(
      (vendor) => !saved.has(vendor) && vendor !== vendorForBackend(named),
    ),
  );
  const { loadCustomProviders } = await import("./custom-providers.js");
  for (const { id, apiKeyEnv, headers = {} } of loadCustomProviders(env)) {
    // A gateway can take its key in a header of its own: `"headers": {"x-api-key": {"env": …}}`.
    const variables = Object.values(headers).map((value) => (typeof value === "string" ? "" : value.env));
    if ([apiKeyEnv, ...variables].some((name) => refusedEnvKeys.includes(name)) && id.toLowerCase() !== named?.toLowerCase())
      refused.add(id);
  }
  return { saved, refused };
}
