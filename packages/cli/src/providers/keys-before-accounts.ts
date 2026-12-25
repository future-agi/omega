import path from "node:path";
import type { ModelRegistry } from "@omega/core";
import { keyStoreFor, providerStoreFor } from "../chat/key-stores.js";
import { providerKeyFiles } from "../connect/key-file.js";
import { keyGoesToOtherServer } from "../connect/own-address.js";
import { isConnectVendor, isUnusedClaudeToken, OmegaConnectStore } from "../connect/store.js";
import { vendorApiKeyEnvNames, VENDOR_PROFILES } from "../connect/vendor-metadata.js";
import { oneLine } from "../profile-name.js";
import type { ProviderAccount } from "./account.js";
import { type OmegaProviderStore, providerStorePath } from "./provider-store.js";

/** A key that a chat takes before the accounts of `omega provider`. Its place only, never the key. */
type KeyBefore =
  | { readonly source: "variable"; readonly name: string }
  | { readonly source: "file"; readonly file: string }
  | { readonly source: "login"; readonly signIn: boolean; readonly home: string };

/**
 * What a chat uses instead of an account that is its provider's default. The two ways to choose a model read the keys in
 * a different order: `resolveModelSelection` (`named`) puts the default account before the API key of `omega login`,
 * and `resolveConnectBackend` (`other`) puts it after. Each list is in the order of use, and empty where the chat uses
 * the account.
 */
export interface KeysBefore {
  readonly providerId: string;
  /** For `--model <provider>/<model>`. */
  readonly named: readonly KeyBefore[];
  /** For every other chat. The same as `named` for a provider that only `--model` reaches. */
  readonly other: readonly KeyBefore[];
  /** The account is a ChatGPT sign-in, and `--model openai/<model>` uses this API key instead. */
  readonly keyNotSignIn?: string | undefined;
}

export async function keysBeforeAccount(input: {
  readonly account: ProviderAccount;
  readonly registry: ModelRegistry;
  readonly env: NodeJS.ProcessEnv;
  /** A store that the caller was given: its folder then holds the other keys too. */
  readonly store?: OmegaProviderStore | undefined;
}): Promise<KeysBefore> {
  const { account, env } = input;
  const { providerId } = account;
  const vendor = isConnectVendor(providerId) ? providerId : undefined;
  const connect =
    input.store === undefined
      ? keyStoreFor(providerId, env)
      : new OmegaConnectStore({ dir: input.store.dir });
  const accountsDir =
    input.store === undefined && env.OMEGA_PROVIDERS_FILE?.trim()
      ? path.dirname(providerStorePath(env))
      : connect.dir;
  const provider = input.registry.provider(providerId);
  const fileIn = async (dir: string, aliases: readonly string[] = []): Promise<KeyBefore[]> =>
    (await providerKeyFiles(dir, providerId, aliases)).map((file) => ({ source: "file", file }));
  const variables = (...names: readonly (string | undefined)[]): KeyBefore[] =>
    names.flatMap((name) =>
      name !== undefined && env[name]?.trim() ? [{ source: "variable", name }] : [],
    );

  const envVar = provider?.authMethods.find((method) => method.envVar !== undefined)?.envVar;
  const keys = [
    ...variables(envVar, ...(providerId === "anthropic" ? ["ANTHROPIC_AUTH_TOKEN"] : [])),
    ...(await fileIn(accountsDir, provider?.aliases)),
  ];
  const signedIn = account.authMethod.startsWith("oauth");
  // A key in the environment goes to another server named there, before a sign-in that was not made for it.
  const elsewhere = (meta: Readonly<Record<string, string>> | undefined): boolean =>
    vendor !== undefined && keyGoesToOtherServer(vendor, env, meta);
  const named = signedIn && !elsewhere(account.meta) ? [] : keys;
  const keyNotSignIn =
    signedIn && providerId === "openai"
      ? keys[0] !== undefined
        ? keyText(keys[0])
        : await savedKeyAccount(input.store ?? providerStoreFor(providerId, env))
      : undefined;
  if (vendor === undefined) return { providerId, named, other: named };

  const saved = (await connect.load().catch(() => undefined))?.credentials[vendor];
  const signIn = saved?.authMode === "oauth";
  const login: KeyBefore[] =
    saved === undefined ||
    isUnusedClaudeToken(vendor, saved.authMode) ||
    account.provenance === "connect-v1"
      ? []
      : [{ source: "login", signIn, home: connect.dir }];
  // With an address and a key in the environment, a sign-in made for the provider itself is not used.
  const ownAddress =
    vendor === "openai"
      ? Boolean(env.OPENAI_BASE_URL?.trim() && env.OPENAI_API_KEY?.trim())
      : elsewhere(saved?.meta);
  if (signIn && !ownAddress) return { providerId, named, other: login, keyNotSignIn };
  const others = [
    ...variables(...vendorApiKeyEnvNames(vendor)),
    ...(await fileIn(connect.dir, VENDOR_PROFILES[vendor]?.aliases)),
    ...login,
  ];
  return { providerId, named, other: others, keyNotSignIn };
}

/** The added account whose API key `--model openai/<model>` uses while the default is a sign-in: the first one. */
async function savedKeyAccount(store: OmegaProviderStore): Promise<string | undefined> {
  const found = (await store.list()).accounts.find(
    ({ providerId, authMethod, endpointId }) =>
      providerId === "openai" && authMethod === "api-key" && (endpointId ?? "api") === "api",
  );
  return found && `the account ${found.id}`;
}

/** Says that `--model openai/<model>` does not use the sign-in, unless {@link keysBeforeText} says it already. */
export function signInNotUsedText({ other, keyNotSignIn }: KeysBefore): string | undefined {
  const [first] = other;
  if (keyNotSignIn === undefined || (first !== undefined && keyText(first) === keyNotSignIn))
    return undefined;
  const wayOut =
    first === undefined ? " To use the sign-in, start with: omega chat --backend openai" : "";
  return `\`omega chat --model openai/<model>\` still uses an API key (${keyNotSignIn}), not the ChatGPT sign-in.${wayOut}`;
}

/** Whether no chat uses the account, also when no variable is set. */
export function neverUsed({ named, other }: KeysBefore): boolean {
  return [named, other].every((keys) => keys.some((key) => key.source !== "variable"));
}

/** Which key the chats use, or undefined when all of them use the account. */
export function keysBeforeText(before: KeysBefore, account: ProviderAccount): string | undefined {
  const { providerId } = before;
  const [named, other] = [before.named[0], before.other[0]];
  if (named === undefined && other === undefined) return undefined;
  if (named !== undefined && other !== undefined && keyText(named) === keyText(other))
    return `Chats use ${keyText(named)} for ${providerId}, before any account.`;
  const model = [providerId, account.endpointId, "<model>"].filter(Boolean).join("/");
  const used = (key: KeyBefore | undefined) => (key === undefined ? account.id : keyText(key));
  return `\`omega chat --model ${model}\` uses ${used(named)}. Every other chat uses ${used(other)} for ${providerId}.`;
}

/** What to do so that the chats use the account. */
export function keysBeforeAdvice({ providerId, named, other }: KeysBefore): string {
  const steps = new Set<string>();
  for (const key of [...named, ...other]) {
    if (key.source === "variable") steps.add(`unset ${key.name}`);
    if (key.source === "file") steps.add(`delete ${oneLine(key.file)}`);
  }
  const login = other.find((key) => key.source === "login");
  return [
    ...(steps.size > 0 ? [`To use the account, ${[...steps].join(" and ")}.`] : []),
    ...(login !== undefined
      ? [
          `To use the account's key in every chat, save that key with \`omega login ${providerId}\`; it replaces the ${login.signIn ? "sign-in" : "saved key"}.`,
        ]
      : []),
  ].join(" ");
}

function keyText(key: KeyBefore): string {
  if (key.source === "variable") return `${key.name} from the environment`;
  if (key.source === "file") return `the key file ${oneLine(key.file)}`;
  return `the ${key.signIn ? "sign-in" : "key"} that \`omega login\` saved in ${oneLine(key.home)}`;
}
