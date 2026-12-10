/**
 * @module connectors/oss-registry/eligibility
 *
 * Which bundle provider each emitted OSS server came from, and which servers the emit leaves out.
 * This re-states the gateway's `manifest.EligibleForOSS`, `OSSLeftOutReason` and `OSSListed`
 * (agentcc-gateway/internal/connectorcatalog/manifest/eligibility.go and publicclient.go), so
 * the generator can read facts the emit leaves out (the publisher, a stdio server's environment, an
 * http server's credential placement and OAuth endpoints) from catalog.json, and can prove the two
 * files agree: `joinRegistry` fails unless the listed set is exactly the emit, in set and order.
 *
 * Rules, as eligibility.go states them:
 *   - eligible: an app excluded from OSS has no server; its providers are taken in ProviderOrder
 *     (defaultProvider first, then the rest in bundle order, which is by id); a provider counts when
 *     it is a vendor_mcp provider over http or a vendor_local provider over stdio and is not
 *     excluded; its id is x-omega.ossId when set, otherwise the app id for the first server and
 *     `<app>-<provider>` after that;
 *   - left out (rule `oauth_client_self_registration_only`): an eligible server whose
 *     provider has `auth.kind === "oauth2"` and a non-empty `auth.oauth2.registration` that does not
 *     name "preregistered". `omega mcp login` signs in only with a client id registered beforehand;
 *     it neither registers a client (DCR) nor presents a client ID metadata document (CIMD);
 *   - then, from bundle 2026.10.22.2: `oauth_public_client_not_proven` leaves out oauth2 or mcp_oauth
 *     providers whose x-omega.publicClient.supported is not exactly true; older bundles use only rule 1;
 *   - listed: eligible less left out. Ids are assigned before the filter, so a left-out server still
 *     takes its place in the `<app>-<provider>` count and no listed id moves; a left-out server keeps
 *     its id, which no other server may take.
 */

const excluded = (xOmega) => xOmega?.oss === "exclude";

/** The gateway's name for the self-registration-only rule (manifest.ReasonOAuthSelfRegistrationOnly). */
export const OAUTH_SELF_REGISTRATION_ONLY = "oauth_client_self_registration_only";
export const OAUTH_PUBLIC_CLIENT_NOT_PROVEN = "oauth_public_client_not_proven";
/** The first bundle generation whose emit applies the public-client rule. */
export const PUBLIC_CLIENT_RULE_SINCE = "2026.10.22.2";
const own = (value, key) => value != null && Object.hasOwn(value, key) ? value[key] : undefined;

function publicClientRequired(bundle) {
  if (!Object.hasOwn(bundle, "version")) return false; // Preserve legacy versionless callers.
  const version = own(bundle, "version");
  if (typeof version !== "string" || version.match(/^\d{4}\.(0[1-9]|1[0-2])\.(0[1-9]|[12]\d|3[01])\.\d+$/)?.[0] !== version) throw new Error("bundle version must be YYYY.MM.DD.N");
  const parts = version.split(".").map(BigInt);
  const since = PUBLIC_CLIENT_RULE_SINCE.split(".").map(BigInt);
  for (let i = 0; i < parts.length; i += 1) {
    if (parts[i] !== since[i]) return parts[i] > since[i];
  }
  return true;
}

/** The registration value of a client registered with the vendor beforehand. */
const PREREGISTERED = "preregistered";

function ossKind(provider) {
  const transport = provider.transport?.kind;
  return (provider.kind === "vendor_mcp" && transport === "http") || (provider.kind === "vendor_local" && transport === "stdio");
}

/** The app's providers in ProviderOrder. */
export function providerOrder(app, providers) {
  const own = providers.filter((provider) => provider.app === app.id);
  const first = own.find((provider) => provider.id === app.defaultProvider);
  return [...(first ? [first] : []), ...own.filter((provider) => provider.id !== app.defaultProvider)];
}

/** `[{ id, app, provider }]` for every OSS server the bundle yields, listed or left out, in emission order. */
export function eligibleServers(bundle) {
  const out = [];
  for (const app of bundle.apps) {
    if (excluded(app["x-omega"])) continue;
    let count = 0;
    for (const provider of providerOrder(app, bundle.providers)) {
      if (!ossKind(provider) || excluded(provider["x-omega"])) continue;
      const ossId = provider["x-omega"]?.ossId;
      const id = ossId ? ossId : count > 0 ? `${app.id}-${provider.id}` : app.id;
      out.push({ id, app, provider });
      count += 1;
    }
  }
  return out;
}

/**
 * Why a provider is left out, or "": self-registration first, then public-client proof only when
 * `requirePublicClient` is true. Direct calls default to the legacy self-registration rule alone.
 */
export function ossLeftOutReason(provider, { requirePublicClient = false } = {}) {
  const auth = own(provider, "auth");
  const kind = own(auth, "kind");
  const registration = own(own(auth, "oauth2"), "registration");
  if (kind === "oauth2" && Array.isArray(registration) && registration.length > 0 && !registration.includes(PREREGISTERED)) {
    return OAUTH_SELF_REGISTRATION_ONLY;
  }
  if (requirePublicClient && (kind === "oauth2" || kind === "mcp_oauth") && own(own(own(provider, "x-omega"), "publicClient"), "supported") !== true) {
    return OAUTH_PUBLIC_CLIENT_NOT_PROVEN;
  }
  return "";
}

/** The servers the OSS registry lists: `eligibleServers` less those `ossLeftOutReason` leaves out, ids unchanged. */
export function listedServers(bundle) {
  const options = { requirePublicClient: publicClientRequired(bundle) };
  return eligibleServers(bundle).filter((entry) => ossLeftOutReason(entry.provider, options) === "");
}

/** `[{ id, app, provider, rule }]` for every eligible server the OSS registry leaves out, in emission order. */
export function leftOutServers(bundle) {
  const options = { requirePublicClient: publicClientRequired(bundle) };
  return eligibleServers(bundle)
    .map((entry) => ({ ...entry, rule: ossLeftOutReason(entry.provider, options) }))
    .filter((entry) => entry.rule !== "");
}

/**
 * Join each emitted server with the app and provider it came from. Throws when the emit and the
 * bundle's listed servers disagree on the set or the order of servers, or on a field the emit copies.
 */
export function joinRegistry(bundle, registry) {
  const listed = listedServers(bundle);
  const want = listed.map((entry) => entry.id).join(", ");
  const got = registry.servers.map((server) => server.id).join(", ");
  if (want !== got) throw new Error(`oss-registry.json lists [${got}], but the bundle's listed OSS servers are [${want}]`);
  return registry.servers.map((server, index) => {
    const { app, provider } = listed[index];
    const transport = provider.transport;
    const same =
      server.transport === transport.kind &&
      (transport.kind === "http" ? server.url === transport.url : server.command === transport.command) &&
      server.trusted === provider.trusted &&
      server.hosted === provider.hosted;
    if (!same) throw new Error(`server ${server.id}: the emit and provider ${app.id}/${provider.id} disagree on transport, trusted or hosted`);
    return { server, app, provider };
  });
}
