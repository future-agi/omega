import { sameHostFetch } from "../same-host-fetch.js";

/**
 * The fetch for a sign-in's own requests: the exchange of a code, a refresh, a revocation, a device code. Each
 * carries its secret in the body, so a redirect is followed only on the provider's own host. Nothing a person typed is
 * in it, so local-only mode lets a person sign in.
 */
export function tokenRequestFetch(fetchImpl: typeof fetch): typeof fetch {
  return sameHostFetch(fetchImpl, { keyInBody: true, unchecked: "a sign-in" });
}
