import { readProviderKeyFile } from "../connect/key-file.js";
import { VENDOR_PROFILES, vendorEnvApiKey } from "../connect/vendor-metadata.js";
import { loadGatewayAuth } from "../gateway-auth-store.js";
import { OmegaProviderStore } from "../providers/provider-store.js";
import { profileConnectStore } from "./profiles.js";
import {
  chatProviderCatalogEntryForBackend,
  chatProviderCredentialCheck,
} from "./provider-catalog.js";

/**
 * Whether a chat on `backend` finds a credential, or needs none. It only reads what is stored or set on this machine:
 * nothing is sent, refreshed or written. A service that the person added counts by its own key; a name it does not know is a no.
 */
export async function backendCredentialPresent(
  backend: string,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  const entry = chatProviderCatalogEntryForBackend(backend);
  if (entry === undefined) {
    const { detectAllProviderOptions } = await import("./custom-providers/options.js");
    const name = backend.trim().toLowerCase();
    return detectAllProviderOptions(env).some((option) => option.configured && option.vendor === name);
  }
  if (entry.credential === "gateway") {
    return Boolean(env.OMEGA_MODEL_BASE_URL?.trim()) || loadGatewayAuth(env) !== undefined;
  }
  const { vendor } = entry;
  if (vendor === undefined) return chatProviderCredentialCheck(backend, env).ok;
  if (vendorEnvApiKey(vendor, env) !== undefined) return true;
  const { dir } = profileConnectStore(env);
  const keyFile = await readProviderKeyFile(dir, vendor, VENDOR_PROFILES[vendor].aliases ?? []);
  if (keyFile !== undefined) return true;
  const accounts = await new OmegaProviderStore({ env, dir }).accountsFor(vendor);
  return entry.keyless === true || accounts.some((account) => account.status !== "revoked");
}
