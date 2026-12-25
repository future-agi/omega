import { readFileSync } from "node:fs";
import path from "node:path";
import { resolveVertexCredentialsPath, type ModelProvider } from "@omega/core";
import { getProviderCredential, normalizeProviderId } from "../auth/keyring.js";
import {
  DEFAULT_PROFILE_NAME,
  isUnusedClaudeToken,
  OMEGA_PROFILE_ENV,
  type ConnectAuthMode,
  type ConnectVendor,
} from "../connect/store.js";
import {
  CONNECT_VENDORS,
  VENDOR_PROFILES,
  vendorApiKeyEnvNames,
  vendorEnvApiKey,
  vendorsByEnvKey,
  vendorForBackend,
} from "../connect/vendor-metadata.js";
import { readProviderKeyFile } from "../connect/key-file.js";
import { providerCredential } from "../connect/provider-credential.js";
import { resolveVertexServiceAccount } from "../connect/vertex-service-account.js";
import { loadGatewayAuth } from "../gateway-auth-store.js";
import { savedProfileHomes, savedProviderStore } from "./key-stores.js";
import { writeChatConfigFileAtomically } from "./config.js";
import { profileConnectStore, profileHome } from "./profiles.js";
import { ciEnvironment } from "./directory-trust-line-card.js";
import {
  checkManagedLoginPolicy,
  inferActiveManagedLoginMethod,
  loadManagedSettings,
  type ManagedLoginMethod,
} from "./managed-settings.js";
import {
  chatProviderBackendId,
  chatProviderCatalogEntryForBackend,
} from "./provider-catalog-data.js";
import { takeEnvKey } from "./taken-env-keys.js";
import { vertexAllowed } from "./allowed-providers.js";
import type { ChatCommandIo } from "./types.js";
import { valueAfter } from "./utils.js";

/**
 * Which model a plain `omega chat` runs on when nothing names one: no `--backend`, no `--model` and no saved
 * choice. A provider the person signed in to, or whose key they saved, is used without a flag, in the full screen and
 * in line mode, and one line says which. With several, the one used last wins, else the first in the order `omega
 * setup` lists them. A key that is only in the environment is not a choice and never decides here.
 */
export interface StoredChatChoice {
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

/** The value in `--backend=openai`, also one that starts with `--`, which `valueAfter` leaves out. */
function gluedFlagValue(args: readonly string[], flag: string): string | undefined {
  return args
    .find((arg) => arg.startsWith(`${flag}=`))
    ?.slice(flag.length + 1)
    .trim();
}

/** Whether the launch arguments, a saved gateway login or the environment already name where the chat goes. */
export function chatRouteNamed(args: readonly string[], env: NodeJS.ProcessEnv): boolean {
  if (valueAfter(args, "--backend") !== undefined || valueAfter(args, "--model") !== undefined)
    return true;
  // `--demo` is the offline show, also without a full screen.
  if (args.includes("--demo") || gluedFlagValue(args, "--model") === "echo") return true;
  if (loadGatewayAuth(env) !== undefined || env["OMEGA_CHAT_LIVE"]?.trim()) return true;
  // Only a readable Vertex key that the company allows routes the chat; another one does not hide a saved provider.
  const vertexKey = resolveVertexCredentialsPath(env);
  return vertexKey !== undefined && resolveVertexServiceAccount(vertexKey).ok && vertexAllowed(env);
}

/** The vendors with a saved sign-in or key, in setup order. A store that can not be read counts as empty. */
export async function storedChatVendors(
  env: NodeJS.ProcessEnv,
): Promise<ReadonlyMap<ConnectVendor, ConnectAuthMode>> {
  const found = new Map<ConnectVendor, ConnectAuthMode>();
  const connect = await profileConnectStore(env)
    .load()
    .then((config) => config.credentials)
    .catch(() => undefined);
  const accounts = await savedProviderStore(env)
    .list()
    .then((view) => view.accounts)
    .catch(() => []);
  for (const vendor of CONNECT_VENDORS) {
    const credential = connect?.[vendor];
    if (credential !== undefined) {
      if (!isUnusedClaudeToken(vendor, credential.authMode)) found.set(vendor, credential.authMode);
      continue;
    }
    // `omega providers add` and `omega login --provider` save in their own files; `--backend <vendor>` reads both.
    if (
      accounts.some(
        (account) =>
          account.providerId === vendor &&
          account.status !== "revoked" &&
          (Object.hasOwn(account, "provenance") ? account.provenance : undefined) !== "connect-v1",
      )
    ) {
      found.set(vendor, "apiKey");
      continue;
    }
    const keyringId = normalizeProviderId(vendor);
    const saved = keyringId === undefined ? undefined : getProviderCredential(keyringId, env);
    if (saved?.accessToken?.trim())
      found.set(vendor, saved.authMethod?.includes("oauth") ? "oauth" : "apiKey");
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
 * A sign-out takes back the yes for the key variables of `vendor`, or for all of them, and with a saved profile then in
 * both homes, as the keys. `line` says so. `error` says why the yes still counts.
 */
export function takeBackEnvKeys(
  env: NodeJS.ProcessEnv,
  vendor?: string,
): { readonly line?: string; readonly error?: string } {
  const named = CONNECT_VENDORS.find((each) => each === vendor);
  if (vendor !== undefined && named === undefined) return {};
  const names = named === undefined ? undefined : vendorApiKeyEnvNames(named);
  const taken = new Set<string>();
  const both = vendor === undefined && savedProfileHomes(env) !== undefined;
  for (const home of both ? [env, { ...env, [OMEGA_PROFILE_ENV]: DEFAULT_PROFILE_NAME }] : [env]) {
    const memory = readChatModelMemory(home);
    const gone = memory.envKeys.filter((name) => names?.includes(name) !== false);
    if (gone.length === 0) continue;
    const envKeys = memory.envKeys.filter((name) => !gone.includes(name));
    if (!writeChatModelMemory(home, { ...memory, envKeys })) {
      const file = path.join(profileHome(home), CHAT_MODEL_MEMORY_FILE);
      return {
        error: `Could not take back your yes to the key in ${gone.join(" and ")}: ${file} can not be written.`,
      };
    }
    for (const name of gone) taken.add(name);
  }
  return taken.size === 0
    ? {}
    : {
        line: `Your yes to the key in ${[...taken].join(" and ")} is taken back: a chat that names no provider no longer uses it.`,
      };
}

/** Remembers the no for this variable's name, so the question is asked once. */
export function refuseEnvKey(env: NodeJS.ProcessEnv, envVar: string): void {
  const memory = readChatModelMemory(env);
  if (memory.refusedEnvKeys.includes(envVar)) return;
  writeChatModelMemory(env, { ...memory, refusedEnvKeys: [...memory.refusedEnvKeys, envVar] });
}

/** The environment without the key variables the person said no to, for setup and for the model list a launch fetches. */
export function withoutRefusedEnvKeys(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const refused = readChatModelMemory(env).refusedEnvKeys;
  if (refused.length === 0) return env;
  return Object.fromEntries(Object.entries(env).filter(([name]) => !refused.includes(name)));
}

/**
 * {@link storedChatChoice}, else the environment key the person said yes to in this home. The yes counts like a saved
 * provider, so for a script too. Without one, a key that is only in the environment is never used.
 */
export async function personChatChoice(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<StoredChatChoice | undefined> {
  const stored = await storedChatChoice(args, env);
  if (stored !== undefined || chatRouteNamed(args, env)) return stored;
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

/** What {@link signInRuleRefusal} reads of a resolved backend. */
interface ResolvedSignIn {
  readonly provider: ModelProvider;
  readonly model?: string;
}

/** The ways the credential of `provider` may count as signed in, for the rules on login methods. */
function loginMethods(
  provider: ModelProvider,
  backend: string | undefined,
  env: NodeJS.ProcessEnv,
): readonly (ManagedLoginMethod | undefined)[] {
  const credential = providerCredential(provider);
  // A saved sign-in does not say whether it was made in the browser or with a device code.
  if (credential?.authMode === "oauth") return ["oauth-browser", "oauth-device"];
  if (credential?.authMode === "apiKey") return ["api-key"];
  const inferred = inferActiveManagedLoginMethod({
    ...(backend !== undefined ? { backend } : {}),
    env,
  });
  if (credential?.vendor === "gateway") return ["gateway", inferred];
  if (credential !== undefined) return ["api-key", "custom", inferred]; // the key of a custom provider
  // The gateway's one key stands in for a vendor without a credential of its own.
  return inferred !== "custom" && env["AGENTCC_API_KEY"]?.trim()
    ? [inferred, "gateway"]
    : [inferred];
}

/**
 * Why the company's sign-in rules (providers, login methods, organization) refuse a resolved backend, or undefined when
 * they allow it. `omega chat` applies them at its launch; a command that takes the same saved choice without that launch
 * asks here, before it sends anything. `backend` is the saved one, or the vendor of {@link personChatChoice}.
 */
export function signInRuleRefusal(
  env: NodeJS.ProcessEnv,
  resolved: ResolvedSignIn,
  backend: string | undefined,
): string | undefined {
  const { settings } = loadManagedSettings(env);
  if (settings.auth === undefined) return undefined;
  if (resolved.provider.id === "echo" && resolved.model === undefined) return undefined; // offline
  if (chatProviderBackendId(backend) === "claude-code") return undefined; // asked where it is resolved
  const provider = [providerCredential(resolved.provider)?.vendor, backend]
    .map((name) => chatProviderCatalogEntryForBackend(name)?.vendor)
    .find((vendor) => vendor !== undefined);
  const orgId = env["OMEGA_ORG_ID"]?.trim();
  const checks = loginMethods(resolved.provider, backend, env).map((method) =>
    checkManagedLoginPolicy(settings, {
      ...(method !== undefined ? { method } : {}),
      ...(provider !== undefined ? { provider } : {}),
      ...(orgId ? { orgId } : {}),
    }),
  );
  const [first] = checks;
  return first === undefined || first.allowed || checks.some((check) => check.allowed)
    ? undefined
    : `Blocked by managed settings: ${first.reason}`;
}

/** The saved provider a plain launch uses, or `undefined` when something names a route or nothing is saved. */
export async function storedChatChoice(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<StoredChatChoice | undefined> {
  if (chatRouteNamed(args, env)) return undefined;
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
  // The order `resolveConnectBackend` applies: a saved sign-in, then the key variable, then a saved key.
  const envKey = vendorEnvApiKey(vendor, env);
  const envWins =
    envKey !== undefined &&
    envKey.shared !== true &&
    (authMode !== "oauth" ||
      (vendor.startsWith("openai") && Boolean(env["OPENAI_BASE_URL"]?.trim())));
  return {
    vendor,
    authMode,
    credential: envWins ? { envVar: envKey.envVar } : authMode === "oauth" ? "sign-in" : "key",
    usedLast,
    ...(other !== undefined ? { other } : {}),
  };
}

/** The vendor's name without its own bracket: `Anthropic`, not `Anthropic (Claude)`, before `(<model>)`. */
export function chatVendorName(vendor: ConnectVendor): string {
  return VENDOR_PROFILES[vendor].label.replace(/ \(.*\)$/u, "");
}

/** `Using OpenAI (gpt-4o) with your saved key.`, and with several saved providers why this one and how to change it. */
export function storedChatChoiceLine(choice: StoredChatChoice, model: string): string {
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

/** What the last chats taught: the provider used last, and the key variables the person said yes to. Never a key. */
export interface ChatModelMemory {
  readonly lastVendor?: string;
  readonly envKeys: readonly string[];
  /** The key variables the person said no to: not asked about again, and not sent anywhere at a launch. */
  readonly refusedEnvKeys: readonly string[];
}

const CHAT_MODEL_MEMORY_FILE = "chat-model-choice.json";

/** Reads the memory. A missing or broken file reads as empty. */
export function readChatModelMemory(env: NodeJS.ProcessEnv): ChatModelMemory {
  try {
    const raw = JSON.parse(
      readFileSync(path.join(profileHome(env), CHAT_MODEL_MEMORY_FILE), "utf8"),
    ) as Record<string, unknown>;
    return {
      ...(typeof raw["lastVendor"] === "string" ? { lastVendor: raw["lastVendor"] } : {}),
      envKeys: names(raw["envKeys"]),
      refusedEnvKeys: names(raw["refusedEnvKeys"]),
    };
  } catch {
    return { envKeys: [], refusedEnvKeys: [] };
  }
}

function names(value: unknown): readonly string[] {
  return Array.isArray(value)
    ? value.filter((name): name is string => typeof name === "string")
    : [];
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

/** Remembers the provider a chat just used, when it is one the person saved. */
export async function rememberChatVendor(env: NodeJS.ProcessEnv, vendor: string): Promise<void> {
  const memory = readChatModelMemory(env);
  if (memory.lastVendor === vendor || !(await storedChatVendors(env)).has(vendor as ConnectVendor))
    return;
  writeChatModelMemory(env, { ...memory, lastVendor: vendor });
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
 * its provider, and nothing else is saved for it. Read it after the provider is resolved, when {@link dropRefusedEnvKeys}
 * has taken out the variables that gave way.
 */
export function refusedKeyInUseLine(
  backend: string | undefined,
  model: string,
  env: NodeJS.ProcessEnv,
  person = startedByPerson(env),
): string | undefined {
  const vendor = person ? vendorForBackend(backend) : undefined;
  if (vendor === undefined || VENDOR_PROFILES[vendor].keyless === true) return undefined;
  const envVar = vendorEnvApiKey(vendor, env)?.envVar;
  if (envVar === undefined || !readChatModelMemory(env).refusedEnvKeys.includes(envVar))
    return undefined;
  return (
    `Using ${chatVendorName(vendor)} (${model}) with the key in ${envVar}. You said no to this key before: ` +
    `nothing else is saved for ${chatVendorName(vendor)}. To use another key: omega login ${vendor}.`
  );
}

/** Whether a person started this run: its input or its output is a terminal. A pipe on one side does not change who pays. */
function startedByPerson(env: NodeJS.ProcessEnv): boolean {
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
  const refused = person ? readChatModelMemory(env).refusedEnvKeys : [];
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
  const refused = readChatModelMemory(env).refusedEnvKeys;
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
  const { refusedEnvKeys } = readChatModelMemory(env);
  if (!person || refusedEnvKeys.length === 0) return { saved: new Map(), refused: new Set() };
  await dropRefusedEnvKeys(env, person);
  const saved = await storedChatVendors(env);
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
