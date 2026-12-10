/**
 * @module connectors/oss-registry/vendor-oauth
 *
 * What a vendor's OAuth sign-in must accept for `omega mcp login` to complete it, beyond what the
 * shared catalog records, and the vendor's own statements of it (`overlay.json`, `oauthEndpoints`).
 *
 * `omega mcp login` sends three things no bundle record states a vendor accepts
 * (packages/cli/src/chat/mcp-oauth.ts):
 *   - scopes joined by one space in the authorize URL's `scope` (`buildMcpAuthorizeUrl`), as RFC 6749
 *     section 3.3 says. Linear and Slack take them comma-separated instead;
 *   - the pinned loopback redirect URL `OAUTH_REDIRECT_URI`, which the user registers with the vendor;
 *   - no client secret in the token request (`exchangeCode`), so the vendor must accept a public client.
 *
 * So a recipe states an OAuth sign-in only when the vendor documents all three for the record's
 * authorize endpoint (the scope separator only when the record asks for two scopes or more). Each
 * statement is kept with its source and the vendor's words. A missing statement is a gap, not a
 * pass: an unchecked fact is how a sign-in the vendor refuses got shipped once. The
 * reason names what the vendor documents against the CLI when it documents anything; otherwise it
 * names the statements Omega does not have.
 */

/**
 * The redirect URL every OAuth recipe pins (`--oauth-redirect`) and tells the user to register with
 * the vendor. A vendor matches the redirect URL exactly, and without a pinned one the CLI listens on a
 * port the OS picks, which no registered app can name. A loopback IP literal on the CLI's own listen
 * host (127.0.0.1), as RFC 8252 section 7.3 recommends.
 */
export const OAUTH_REDIRECT_URI = "http://127.0.0.1:47318/callback";

/** The separator `omega mcp login` joins scopes with (packages/cli/src/chat/mcp-oauth.ts, `buildMcpAuthorizeUrl`). */
export const CLI_SCOPE_SEPARATOR = " ";

const SEPARATOR_NAMES = Object.freeze({ " ": "space-separated", ",": "comma-separated" });

/**
 * Each fact: whether it applies to a record, the value the CLI needs, what the reason says when the
 * vendor documents another value, and what it says when the vendor documents nothing.
 */
const FACTS = Object.freeze({
  scopeSeparator: {
    applies: (oauth2) => (oauth2.scopes ?? []).length > 1,
    valid: (value) => Object.hasOwn(SEPARATOR_NAMES, value),
    needed: CLI_SCOPE_SEPARATOR,
    refused: (value) => `its authorize endpoint takes scopes ${SEPARATOR_NAMES[value]}, and \`omega mcp login\` sends them ${SEPARATOR_NAMES[CLI_SCOPE_SEPARATOR]}`,
    unknown: `scopes ${SEPARATOR_NAMES[CLI_SCOPE_SEPARATOR]}`
  },
  loopbackRedirect: {
    applies: () => true,
    valid: (value) => typeof value === "boolean",
    needed: true,
    refused: () => `the OAuth apps you register with its vendor refuse a loopback redirect URL, and \`omega mcp login\` redirects to \`${OAUTH_REDIRECT_URI}\``,
    unknown: `the loopback redirect URL \`${OAUTH_REDIRECT_URI}\``
  },
  publicClient: {
    applies: () => true,
    valid: (value) => typeof value === "boolean",
    needed: true,
    refused: () => "its token endpoint needs a client secret, and `omega mcp login` sends none",
    unknown: "a client with no secret"
  }
});

/**
 * The vendor statements in `overlay.oauthEndpoints`, by authorize URL. Throws when an entry is not
 * one https authorize URL listed once, with only known facts, each a valid value with an https
 * `source` and the vendor's words in `quote`.
 */
export function readVendorOAuth(overlay) {
  const problems = [];
  const endpoints = new Map();
  for (const entry of overlay.oauthEndpoints ?? []) {
    const where = `oauthEndpoints ${entry.authorizeUrl}`;
    if (typeof entry.authorizeUrl !== "string" || !entry.authorizeUrl.startsWith("https://")) problems.push(`${where}: authorizeUrl must be an https URL`);
    if (endpoints.has(entry.authorizeUrl)) problems.push(`${where}: listed twice`);
    for (const [name, fact] of Object.entries(entry)) {
      if (name === "authorizeUrl" || name === "checked") continue;
      if (!Object.hasOwn(FACTS, name)) {
        problems.push(`${where}: ${name} is not one of ${Object.keys(FACTS).join(", ")}`);
        continue;
      }
      if (!FACTS[name].valid(fact?.value)) problems.push(`${where}: ${name} has value ${JSON.stringify(fact?.value)}`);
      if (typeof fact?.source !== "string" || !fact.source.startsWith("https://")) problems.push(`${where}: ${name} needs an https source`);
      if (typeof fact?.quote !== "string" || fact.quote.trim().length === 0) problems.push(`${where}: ${name} needs the vendor's words in quote`);
    }
    if (typeof entry.checked !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(entry.checked)) problems.push(`${where}: checked must be the date the source was read (YYYY-MM-DD)`);
    endpoints.set(entry.authorizeUrl, entry);
  }
  if (problems.length > 0) throw new Error(`overlay.json:\n  ${problems.join("\n  ")}`);
  return endpoints;
}

/**
 * Why `omega mcp login` cannot complete this OAuth record's sign-in by what its vendor documents,
 * or undefined when the vendor documents everything the CLI sends. `endpoints` is `readVendorOAuth`'s
 * map (absent: no statements, so every applicable fact is a gap). Speaks only for this record.
 */
export function vendorOAuthGap(oauth2, endpoints = new Map()) {
  const stated = endpoints.get(oauth2.authorizeUrl) ?? {};
  const refused = [];
  const unknown = [];
  for (const [name, fact] of Object.entries(FACTS)) {
    if (!fact.applies(oauth2)) continue;
    const value = stated[name]?.value;
    if (value === undefined) unknown.push(fact.unknown);
    else if (value !== fact.needed) refused.push(fact.refused(value));
  }
  if (refused.length > 0) return refused.join("; ");
  if (unknown.length === 0) return undefined;
  const list = unknown.length === 1 ? unknown[0] : `${unknown.slice(0, -1).join(", ")} and ${unknown[unknown.length - 1]}`;
  return `Omega has no statement from its vendor that its OAuth sign-in accepts what \`omega mcp login\` sends: ${list}`;
}
