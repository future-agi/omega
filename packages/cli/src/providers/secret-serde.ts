/**
 * On-disk representation of secret material, and nothing else.
 *
 * This is the ONE place a `RedactedSecret` is unwrapped for persistence and re-wrapped on load, so
 * `reveal()` has exactly two call sites in the local credential plane: here, and the resolver's
 * egress. Keeping it in its own module is what makes that greppable.
 */
import { RedactedSecret } from "../connect/redacted-secret.js";
import type { ProviderSecretMaterial } from "./account.js";

/** The JSON shape written to `providers.json` under the `secrets` key. */
export interface OnDiskSecret {
  readonly kind: ProviderSecretMaterial["kind"];
  readonly secret?: string;
  readonly access?: string;
  readonly refresh?: string;
  readonly expiresAt?: number;
  readonly path?: string;
}

export function materialToDisk(material: ProviderSecretMaterial): OnDiskSecret {
  switch (material.kind) {
    case "api-key":
      return { kind: "api-key", secret: material.secret.reveal() };
    case "oauth":
      return {
        kind: "oauth",
        access: material.access.reveal(),
        ...(material.refresh !== undefined ? { refresh: material.refresh.reveal() } : {}),
        ...(material.expiresAt !== undefined ? { expiresAt: material.expiresAt } : {})
      };
    case "service-account":
      return { kind: "service-account", path: material.path };
    case "none":
      return { kind: "none" };
  }
}

/** Re-wrap a persisted secret. Every string becomes a `RedactedSecret` the moment it leaves disk. */
export function materialFromDisk(accountId: string, stored: OnDiskSecret): ProviderSecretMaterial | undefined {
  switch (stored.kind) {
    case "api-key":
      return typeof stored.secret === "string"
        ? { kind: "api-key", secret: new RedactedSecret(stored.secret, `${accountId}-api-key`) }
        : undefined;
    case "oauth":
      return typeof stored.access === "string"
        ? {
            kind: "oauth",
            access: new RedactedSecret(stored.access, `${accountId}-access`),
            ...(typeof stored.refresh === "string"
              ? { refresh: new RedactedSecret(stored.refresh, `${accountId}-refresh`) }
              : {}),
            ...(typeof stored.expiresAt === "number" ? { expiresAt: stored.expiresAt } : {})
          }
        : undefined;
    case "service-account":
      return typeof stored.path === "string" ? { kind: "service-account", path: stored.path } : undefined;
    case "none":
      return { kind: "none" };
    default:
      return undefined;
  }
}
