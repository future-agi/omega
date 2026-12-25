import path from "node:path";
import { OmegaConnectStore, connectHomeDir, savedProfileHomeDir } from "../connect/store.js";
import { OmegaProviderStore, type ProviderStoreView } from "../providers/provider-store.js";
import { CONNECT_VENDORS } from "../connect/vendor-metadata.js";
import { holdsKeyFor, type KeyHomes, keyHomeOf, keyLeftNote, namedHome } from "./key-homes.js";

/** The two files with saved keys in each of `homes`. `OMEGA_PROVIDERS_FILE` names one file for all of them. */
export function keyStores(homes: readonly string[], env: NodeJS.ProcessEnv) {
  return homes.map((dir) => ({
    connectStore: new OmegaConnectStore({ dir }),
    providerStore: env.OMEGA_PROVIDERS_FILE?.trim()
      ? new OmegaProviderStore({ env })
      : new OmegaProviderStore({ env, dir }),
  }));
}

/** The two homes of a command, when `omega profiles use` saved a profile and `OMEGA_PROFILE` names none. */
export function savedProfileHomes(env: NodeJS.ProcessEnv): KeyHomes | undefined {
  const own = savedProfileHomeDir(env);
  return own === undefined
    ? undefined
    : { own, base: connectHomeDir(env), profile: path.basename(own) };
}

/** Where a command saves a key, and what a chat reads that starts without `--model`: the home of the saved profile. */
export function savedKeyStore(env: NodeJS.ProcessEnv): OmegaConnectStore {
  const own = savedProfileHomeDir(env);
  return new OmegaConnectStore(own === undefined ? { env } : { dir: own });
}

/** {@link savedKeyStore}, for the accounts of `omega providers`. */
export function savedProviderStore(env: NodeJS.ProcessEnv): OmegaProviderStore {
  return keyStores([savedKeyStore(env).dir], env)[0]!.providerStore;
}

/** The store whose key a request to `vendor` sends: the saved profile's, or the other one when only that has a key. */
export function keyStoreFor(vendor: string, env: NodeJS.ProcessEnv): OmegaConnectStore {
  const homes = savedProfileHomes(env);
  return new OmegaConnectStore(homes === undefined ? { env } : { dir: keyHomeOf(vendor, homes) });
}

/** {@link keyStoreFor}, for the store that `omega providers` writes. */
export function providerStoreFor(vendor: string, env: NodeJS.ProcessEnv): OmegaProviderStore {
  const homes = savedProfileHomes(env);
  if (homes === undefined) return new OmegaProviderStore({ env });
  const dir = keyHomeOf(vendor, homes);
  return env.OMEGA_PROVIDERS_FILE?.trim()
    ? new OmegaProviderStore({ env, connectStore: new OmegaConnectStore({ dir }) })
    : new OmegaProviderStore({ env, dir });
}

/** The provider store that lists: its own accounts, and the sign-ins of both homes, each vendor once. */
export function listedProviderStore(env: NodeJS.ProcessEnv): OmegaProviderStore {
  const homes = savedProfileHomes(env);
  if (homes === undefined) return new OmegaProviderStore({ env });
  const [own, base] = [homes.own, homes.base].map((dir) => new OmegaConnectStore({ dir }));
  return new OmegaProviderStore({
    env,
    connectStore: {
      load: async () => {
        const [first, second] = await Promise.all([own!.load(), base!.load()]);
        return { ...first, credentials: { ...second.credentials, ...first.credentials } };
      },
      markQuotaExhausted: (vendor, until) =>
        keyStoreFor(vendor, env).markQuotaExhausted(vendor, until),
    },
  });
}

/**
 * With a saved profile, the line on stderr that names the home whose keys a command shows, saves or deletes, and one
 * for keys that only the other home has. Nothing without one, so the output of every other command stays as it was.
 */
export function noteSavedProfileHome(
  env: NodeJS.ProcessEnv,
  stderr: { write(text: string): unknown },
  used?: readonly string[],
): void {
  const homes = savedProfileHomes(env);
  if (homes === undefined) return;
  const from = used ?? [homes.own];
  const [own, base] = [namedHome(homes.own, homes), namedHome(homes.base, homes)];
  const saved = "which `omega profiles use` saved";
  const also = from.includes(homes.base) ? `, and in ${base}` : "";
  stderr.write(
    from.includes(homes.own)
      ? `omega: keys in ${own}, ${saved}${also}.\n`
      : `omega: keys in ${base}, because the profile "${homes.profile}", ${saved}, has none for this provider.\n`,
  );
  const elsewhere = CONNECT_VENDORS.filter(
    (vendor) => holdsKeyFor(vendor, homes.base) && !holdsKeyFor(vendor, homes.own),
  );
  const left = keyLeftNote(
    elsewhere,
    homes,
    from,
    (vendor) => `\`omega chat --model ${vendor}/<model>\``,
  );
  if (left !== undefined) stderr.write(`omega: ${left}\n`);
}

/**
 * What `omega provider` reads and writes. With a saved profile a new account goes to its home, as a key of `omega login`
 * does; the accounts of the main home stay in the list, and each command about one of them changes it where it is.
 */
export function accountStore(env: NodeJS.ProcessEnv): OmegaProviderStore {
  const homes = savedProfileHomes(env);
  return homes === undefined || env.OMEGA_PROVIDERS_FILE?.trim()
    ? listedProviderStore(env)
    : new AccountsOfBothHomes(homes);
}

/** After `omega provider` changed the account `id`: the home it is in, when that is not the one of the saved profile. */
export async function noteAccountHome(
  store: OmegaProviderStore,
  id: string | undefined,
): Promise<string | undefined> {
  return store instanceof AccountsOfBothHomes && id !== undefined ? store.otherHome(id) : undefined;
}

/** Why the account `id` of the main home can not become the default for the chats of the saved profile, if so. */
export async function defaultNotUsed(
  store: OmegaProviderStore,
  provider: string,
  id: string,
): Promise<string | undefined> {
  return store instanceof AccountsOfBothHomes ? store.defaultNotUsed(provider, id) : undefined;
}

class AccountsOfBothHomes extends OmegaProviderStore {
  private readonly base: OmegaProviderStore;

  constructor(private readonly homes: KeyHomes) {
    super({ dir: homes.own });
    this.base = new OmegaProviderStore({ dir: homes.base });
  }

  /** The profile's accounts first. A provider's default is the one a request uses: the profile's, when it has a key. */
  override async list(): Promise<ProviderStoreView> {
    const [own, base] = await Promise.all([super.list(), this.base.list()]);
    const ids = new Set(own.accounts.map((account) => account.id));
    const defaults = Object.entries(base.defaults).filter(
      ([provider]) => !holdsKeyFor(provider, this.homes.own),
    );
    return {
      version: own.version,
      accounts: [...own.accounts, ...base.accounts.filter((account) => !ids.has(account.id))],
      defaults: Object.freeze({ ...Object.fromEntries(defaults), ...own.defaults }),
    };
  }

  async otherHome(id: string): Promise<string | undefined> {
    if ((await super.list()).accounts.some((account) => account.id === id)) return undefined;
    return (await this.base.account(id)) === undefined
      ? undefined
      : `Changed in ${namedHome(this.homes.base, this.homes)}, not in the one of the profile "${this.homes.profile}".`;
  }

  /** A chat asks the main home only when the profile has no key for the provider, whatever is the default there. */
  async defaultNotUsed(provider: string, id: string): Promise<string | undefined> {
    if ((await this.otherHome(id)) === undefined || !holdsKeyFor(provider, this.homes.own))
      return undefined;
    if (!(await this.base.accountsFor(provider)).some((account) => account.id === id))
      return undefined;
    return `The profile "${this.homes.profile}" has a key of its own for ${provider}, and its chats use that one. The default was not changed. Set OMEGA_PROFILE=default to change it for chats without the profile.`;
  }

  override async resolveSecret(id: string) {
    return (await super.resolveSecret(id)) ?? (await this.base.resolveSecret(id));
  }

  override async updateAccount(...change: Parameters<OmegaProviderStore["updateAccount"]>) {
    return (await super.updateAccount(...change)) ?? (await this.base.updateAccount(...change));
  }

  override async replaceSecret(...change: Parameters<OmegaProviderStore["replaceSecret"]>) {
    return (await super.replaceSecret(...change)) ?? (await this.base.replaceSecret(...change));
  }

  override async removeAccount(id: string): Promise<boolean> {
    return (await super.removeAccount(id)) || (await this.base.removeAccount(id));
  }

  override async setDefault(provider: string, id: string): Promise<boolean> {
    return (await this.otherHome(id)) === undefined
      ? await super.setDefault(provider, id)
      : await this.base.setDefault(provider, id);
  }
}
