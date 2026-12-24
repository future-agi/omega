import path from "node:path";
import { OmegaConnectStore, connectHomeDir, savedProfileHomeDir } from "../connect/store.js";
import { OmegaProviderStore } from "../providers/provider-store.js";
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
