/**
 * @module connectors/oss-registry/sign-in
 *
 * Whether a recipe can offer an OAuth sign-in, read from the server's OAuth record in the bundle, and
 * the exact setup it states when it can.
 *
 * `omega mcp login` signs in with Authorization Code and PKCE (S256) as a public client: it sends the
 * client id from the server's config entry and never a client secret, and it neither discovers the
 * server's endpoints nor registers a client itself (packages/cli/src/chat/mcp-oauth.ts,
 * `resolveMcpOAuthProvider` and `exchangeCode`). So a recipe offers OAuth only when the record says the
 * vendor accepts a client the user registers with it (`registration` includes `preregistered`), the
 * flow uses PKCE (`pkce: true`) and both endpoints are recorded. A record that fails gets a reason
 * built from that record alone, scoped to it ("its OAuth sign-in ..."), so no recipe states a
 * sign-in its server refuses. A record that passes must also be one whose vendor documents what the
 * CLI sends that no record states (scope separator, loopback redirect, no client secret):
 * `vendor-oauth.mjs`. Which of a server's records a recipe reads, and how the reasons of several
 * records combine, is `server-records.mjs`'s concern.
 */
import { OAUTH_REDIRECT_URI, vendorOAuthGap } from "./vendor-oauth.mjs";

export { OAUTH_REDIRECT_URI };

/** How a server that registers its own clients lets a client in, by the bundle's registration value. */
const SELF_REGISTRATION = Object.freeze({ cimd: "a client ID metadata document", dcr: "dynamic client registration" });

/** A record's self-registration values in words: `a client ID metadata document or dynamic client registration`. */
export function selfRegistrationWays(registration) {
  return registration.map((value) => SELF_REGISTRATION[value] ?? value).join(" or ");
}

/** Characters a POSIX shell, bash or zsh never expands or splits in an unquoted word. */
const SHELL_SAFE = /^[A-Za-z0-9_@%+=:,./-]+$/;

/**
 * `value` as one shell word: unchanged when every character is safe, else single-quoted. A URL with a
 * query (`?tools=all`) must be quoted: zsh, the macOS default, aborts an unquoted `?` that matches no
 * file ("no matches found"), and `&` or `;` would end the command in any shell.
 */
export function shellWord(value) {
  const text = String(value);
  return SHELL_SAFE.test(text) ? text : `'${text.replace(/'/g, "'\\''")}'`;
}

/**
 * Why `omega mcp login` cannot complete the sign-in of this OAuth record (`auth.oauth2` of one
 * provider), or undefined when it can. Each reason states only what this record, or its vendor's
 * statements in `endpoints` (`readVendorOAuth`; absent: none), say, never what the server as a whole
 * accepts: the server may have other records (`server-records.mjs`).
 */
export function oauthSignInGap(oauth2, endpoints) {
  if (oauth2 === undefined || oauth2 === null) {
    return "the catalog records no OAuth details for its server, so a recipe cannot say how to sign in";
  }
  const registration = Array.isArray(oauth2.registration) ? oauth2.registration : [];
  if (!registration.includes("preregistered")) {
    if (registration.length === 0) {
      return "the catalog does not record that its server accepts a client you register with the vendor, the only kind `omega mcp login` signs in with";
    }
    const ways = selfRegistrationWays(registration);
    return `its OAuth sign-in accepts only a client that registers itself with the server (${ways}), and \`omega mcp login\` signs in only with a client id you register with the vendor`;
  }
  if (oauth2.pkce !== true) {
    return "its sign-in does not use PKCE, so it needs a client secret, and `omega mcp login` sends none";
  }
  if (typeof oauth2.authorizeUrl !== "string" || typeof oauth2.tokenUrl !== "string") {
    return "the catalog does not record its authorize and token endpoints";
  }
  return vendorOAuthGap(oauth2, endpoints);
}

/**
 * The OAuth sign-in a recipe for server `id` at `url` states, from its provider's auth block:
 * `{ setupNote }` with the exact `omega mcp add` command and the login, or `{ gap }` with the reason
 * no recipe can offer one (`oauthSignInGap`, with the vendor statements in `endpoints`). A vendor
 * approval program, when the bundle names one, is stated first. Every value from the bundle is one
 * shell word (`shellWord`), so the command runs as copied; `<your client id>` is the one placeholder
 * the user replaces.
 */
export function oauthSignIn(id, url, auth, endpoints) {
  const oauth2 = auth?.oauth2;
  const gap = oauthSignInGap(oauth2, endpoints);
  if (gap !== undefined) return { gap };
  const scopes = (oauth2.scopes ?? []).map((scope) => ` --oauth-scope ${shellWord(scope)}`).join("");
  const add =
    `omega mcp add ${id} --url ${shellWord(url)} --oauth-authorize ${shellWord(oauth2.authorizeUrl)} ` +
    `--oauth-token ${shellWord(oauth2.tokenUrl)} --oauth-client-id <your client id> --oauth-redirect ${OAUTH_REDIRECT_URI}${scopes}`;
  const approval = auth?.clientApproval?.required === true ? `the vendor must approve the app first (${auth.clientApproval.program}); ` : "";
  return {
    setupNote:
      `${approval}sign-in uses an OAuth app you register with the vendor as a public client: PKCE on, no client secret ` +
      `(the CLI sends none), redirect URL \`${OAUTH_REDIRECT_URI}\`. Add its client id with \`${add}\`, then run \`omega mcp login ${id}\``
  };
}
