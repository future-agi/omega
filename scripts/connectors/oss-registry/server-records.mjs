/**
 * @module connectors/oss-registry/server-records
 *
 * Every way the shared catalog records to sign in to one emitted server, and the one a recipe uses.
 *
 * The OSS subset emits one provider per server, but the catalog can record several providers on the
 * same URL: an OAuth record for clients that register themselves, another for an OAuth app you
 * register with the vendor, and an API key, say, and two apps can share one server (Jira and
 * Confluence on one Rovo URL). A provider's `x-omega.oss: exclude` (or its app's) says only that the
 * OSS emitter does not emit it as a server of its own (the catalog's rule on "whether the emitter may
 * emit"). Its record still says how that same server takes a credential, so a recipe reads it, as the
 * generator already reads the emitted provider's own record for facts the emit leaves out.
 *
 * So what a recipe states about signing in, including that there is no way in, comes from every
 * record for its server's URL, whichever app holds it, never from the emitted provider alone: a
 * reason that a server accepts "only" one kind of client must be true of all of them.
 */
import { ALLOWED_PUBLISHERS } from "./publishers.mjs";
import { providerOrder } from "./eligibility.mjs";
import { oauthSignIn, oauthSignInGap } from "./sign-in.mjs";

/** Whether a key record uses the legacy `Authorization: Bearer <token>` shape, needing no header metadata. */
export function bearerOnly(parts = []) {
  return (
    parts.length === 1 &&
    parts[0].secret === true &&
    parts[0].in === "header" &&
    String(parts[0].name).toLowerCase() === "authorization" &&
    parts[0].prefix === "Bearer "
  );
}

/** A header part the CLI can send without overriding the transport. */
function headerPart(part) {
  return part.in === "header" &&
    typeof part.name === "string" && part.name.length > 0 && !/[^!#$%&'*+.^_`|~0-9A-Za-z-]/.test(part.name) &&
    !/^(host|content-length|transfer-encoding|connection|cookie|upgrade|accept|content-type|mcp-session-id|mcp-protocol-version)$/i.test(part.name) &&
    (part.prefix === undefined || (typeof part.prefix === "string" && part.prefix.length <= 32 && !/[^\x20-\x7e]/.test(part.prefix)));
}

/** One secret, plus at most two fixed or prompted non-secret headers. */
function keyPartsUsable(parts, url) {
  const keys = parts.filter((part) => part.secret === true);
  if (keys.length !== 1 || parts.length > 3) return false;
  const key = keys[0];
  if (key.in === "query") {
    if (typeof key.name !== "string" || !/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(key.name) || (key.prefix ?? "") !== "") return false;
    try {
      const endpoint = new URL(url);
      if (!/^https?:$/.test(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.hash || endpoint.searchParams.has(key.name)) return false;
    } catch { return false; }
  } else if (!headerPart(key)) return false;
  const names = parts.map((part) => `${part.in}:${part.in === "header" ? String(part.name).toLowerCase() : part.name}`);
  if (new Set(names).size !== parts.length) return false;
  return parts.filter((part) => part !== key).every((part) => part.secret === false && headerPart(part)
    && part.name.toLowerCase() !== "authorization"
    && (part.value === undefined || (typeof part.value === "string" && part.value.trim().length > 0 && part.value.length <= 4096 && !/[^\x20-\x7e]/.test(part.value))));
}

/**
 * The records for the server of joined row `{ app, provider }`: the emitted provider first, then
 * every other provider in the bundle that is a vendor MCP server at the same http URL, with a
 * publisher the community-package policy allows and a lifecycle that is not sunset: the same app's in its provider order
 * (default provider first), then other apps' in the bundle's provider order. A provider is known by
 * its app and id together, so another app's `mcp` is never mistaken for the emitted one.
 * `bundle` is the slot's catalog.json.
 */
export function serverRecords(bundle, { app, provider }) {
  const url = provider.transport?.url;
  const sameServer = (other) =>
    !(other.app === provider.app && other.id === provider.id) &&
    other.kind === "vendor_mcp" &&
    other.transport?.kind === "http" &&
    other.transport.url === url &&
    ALLOWED_PUBLISHERS.includes(other.publisher) &&
    other.lifecycle?.status !== "sunset";
  const own = providerOrder(app, bundle.providers);
  const others = bundle.providers.filter((other) => other.app !== app.id);
  return [provider, ...[...own, ...others].filter(sameServer)];
}

/**
 * How a recipe for server `id` at `url` can use one record: `{ kind: "oauth", setupNote }` when
 * `omega mcp login` can complete its OAuth sign-in (`sign-in.mjs`, with the vendor statements in
 * `endpoints`, `vendor-oauth.mjs`), `{ kind: "bearer", help }` (legacy kind) for a supported key shape, else
 * `{ reason }`, which states only what that record and its vendor's statements say.
 */
export function recordUse(id, url, provider, endpoints) {
  const auth = provider.auth;
  if (auth?.kind === "oauth2") {
    const signIn = oauthSignIn(id, url, auth, endpoints);
    return signIn.gap !== undefined ? { reason: signIn.gap } : { kind: "oauth", setupNote: signIn.setupNote };
  }
  if (auth?.kind === "api_key") {
    const parts = auth.credentialParts ?? [];
    if (keyPartsUsable(parts, url)) return { kind: "bearer", help: parts.find((part) => part.secret === true).help };
    const names = parts.map((part) => `${part.in} ${part.name}`).join(", ") || "no credential part";
    return { reason: `its API-key sign-in takes its credential as ${names}, and a recipe needs one secret header or query key plus at most two non-secret setting headers` };
  }
  return { reason: `the catalog records its sign-in as ${auth?.kind ?? "nothing"}, which a recipe cannot state` };
}

/**
 * The record a recipe uses, from `records` (`serverRecords`; empty for a server only the overlay
 * lists): the first usable one of kind `prefer` ("oauth" or "bearer"), else the first usable one of
 * any kind, judged with the vendor statements in `endpoints` (`readVendorOAuth`). Returns
 * `{ kind, setupNote | help, provider }`, or `{ reason }` when no record is usable: the one reason
 * every record gives, or each distinct reason in record order, so the reason is true of every
 * sign-in the catalog records for the server.
 */
export function chooseSignIn(id, url, records, prefer, endpoints) {
  if (records.length === 0) return { reason: oauthSignInGap(undefined) };
  const uses = records.map((provider) => ({ ...recordUse(id, url, provider, endpoints), provider }));
  const usable = uses.filter((use) => use.kind !== undefined);
  const chosen = usable.find((use) => use.kind === prefer) ?? usable[0];
  if (chosen !== undefined) return chosen;
  const reasons = [...new Set(uses.map((use) => use.reason))];
  return { reason: reasons.length === 1 ? reasons[0] : `no sign-in the catalog records for its server works in a recipe: ${reasons.join("; ")}` };
}

/**
 * A record's credential help as a setup note, starting lower-case like the overlay's notes when its
 * first word is a plain capitalised word ("A", "An"), never when it is an acronym ("API").
 */
export function helpNote(help) {
  if (typeof help !== "string" || help.trim().length === 0) return undefined;
  const text = help.trim();
  return /^[A-Z][a-z]*\s/.test(text) ? `${text[0].toLowerCase()}${text.slice(1)}` : text;
}
