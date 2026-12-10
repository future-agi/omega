/**
 * @module connectors/oss-registry/catalog
 *
 * Builds `MCP_SERVER_CATALOG` (packages/core/src/mcp-registry.ts) from one slot of the shared
 * connector catalog plus the overlay's servers.
 *
 * Order: the overlay's servers in overlay order (the catalog's historical order, so ids keep their
 * place), then every other emitted server in emit order.
 *
 * Source of each entry: an id the emit carries is the emit's entry, field for field, except that a
 * stdio entry's description also states what its command needs (`withRequirements`: Docker, and the
 * environment variables the provider's transport names), which `McpCatalogServer` has no field for;
 * an overlay server is used only for ids the bundle does not carry. For an id in both, the overlay
 * entry is a behaviour lock: when the emit would change its transport, command, args, url, auth,
 * hosted or trusted, the build fails instead of silently changing what a caller connects to.
 *
 * Only servers OSS can sign in to are listed (`connectable.mjs`): a server the
 * emit leaves out (its id reserved by the bundle), a server `registry-deny.json` names, and a server
 * the sign-in gate refuses are absent, and the overlay's entry for such an id is never used in its
 * place (no fallback to a hard-coded entry). An overlay http server that signs in and that the bundle
 * does not carry is absent too: its sign-in would be read from the bundle's records, and it has none.
 *
 * Publisher policy (the community-package policy): the catalog names servers
 * published by the vendor, by Future AGI, or maintained by the MCP project as reference servers.
 * A provider whose publisher is anything else (community, partner) fails the build.
 */
import { checkDenySubset, leftOutDetail, withheldServers } from "./connectable.mjs";
import { joinRegistry, leftOutServers } from "./eligibility.mjs";
import { ALLOWED_PUBLISHERS } from "./publishers.mjs";
import { readVendorOAuth } from "./vendor-oauth.mjs";

export { ALLOWED_PUBLISHERS };

/** Why an overlay http server the bundle does not carry is not listed: no record says how to sign in to it. */
export const NO_RECORD = "the shared catalog carries no record of its server, so nothing says how the CLI signs in to it";
export const BEHAVIOUR_FIELDS = Object.freeze(["transport", "command", "args", "url", "auth", "hosted", "trusted"]);
const ENTRY_KEYS = ["id", "name", "description", "transport", "command", "args", "url", "trusted", "auth", "hosted", "tags"];

/** The McpCatalogServer fields of `source`, in a fixed key order, without absent ones. */
export function catalogEntry(source) {
  const entry = {};
  for (const key of ENTRY_KEYS) if (source[key] !== undefined) entry[key] = source[key];
  return entry;
}

/** `a`, `a and b`, `a, b and c`. */
function listWords(words) {
  return words.length <= 1 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}

/**
 * The emitted `server`'s description, followed by what a stdio command needs before it starts: Docker
 * when the command is `docker`, and the variables named by the provider's `transport.env` (the bundle
 * keeps their meaning there; the emit and `McpCatalogServer` carry no env). An http entry, or a stdio
 * entry that needs neither, keeps the emit's description unchanged.
 */
export function withRequirements(server, provider) {
  if (server.transport !== "stdio") return server.description;
  const needs = [];
  if (server.command === "docker") needs.push("runs in Docker, so it needs Docker");
  const env = Object.keys(provider?.transport?.env ?? {}).sort();
  if (env.length > 0) needs.push(`pass ${listWords(env)} in env`);
  if (needs.length === 0) return server.description;
  const sentence = needs.join("; ");
  const base = String(server.description ?? "").trim();
  const lead = base.length === 0 || /[.!?]$/.test(base) ? base : `${base}.`;
  return `${lead}${lead.length > 0 ? " " : ""}${sentence[0].toUpperCase()}${sentence.slice(1)}.`;
}

/** The catalog entry for a joined bundle row: the emit's fields, its description `withRequirements`. */
function bundleEntry({ server, provider }) {
  return catalogEntry({ ...server, description: withRequirements(server, provider) });
}

/** Behaviour of an entry as compared by the lock (absent `hosted`/`auth` read as their defaults). */
export function behaviour(entry) {
  return {
    transport: entry.transport,
    command: entry.command ?? null,
    args: entry.args ?? null,
    url: entry.url ?? null,
    auth: entry.auth ?? null,
    hosted: entry.hosted === true,
    trusted: entry.trusted === true
  };
}

/** The fields where `next` changes `locked`'s behaviour, as `field: before -> after` strings. */
export function behaviourChanges(locked, next) {
  const before = behaviour(locked);
  const after = behaviour(next);
  return BEHAVIOUR_FIELDS.filter((field) => JSON.stringify(before[field]) !== JSON.stringify(after[field])).map(
    (field) => `${field}: ${JSON.stringify(before[field])} -> ${JSON.stringify(after[field])}`
  );
}

function checkOverlayServer(server) {
  if (!ALLOWED_PUBLISHERS.includes(server.publisher)) {
    throw new Error(`overlay server ${server.id}: publisher ${JSON.stringify(server.publisher)} is not one of ${ALLOWED_PUBLISHERS.join(", ")}`);
  }
  if (typeof server.publisherSource !== "string" || !server.publisherSource.startsWith("https://")) {
    throw new Error(`overlay server ${server.id}: needs an https publisherSource proving the publisher`);
  }
}

/**
 * The servers the shared catalog knows that the catalog does not list, in emit order:
 * `{ id, app, provider, why, detail, rule?, gate? }` with `why` `left-out` (the emit leaves it out,
 * self-registration only), `deny` (registry-deny.json) or `sign-in` (the sign-in gate). `buildCatalog` appends the
 * overlay http servers the bundle does not carry (`sign-in`, no app or provider, detail NO_RECORD).
 */
function absentServers(bundle, withheld) {
  const leftOut = leftOutServers(bundle).map((entry) => ({
    id: entry.id,
    app: entry.app.id,
    provider: entry.provider.id,
    why: "left-out",
    rule: entry.rule,
    detail: leftOutDetail(entry)
  }));
  return [...leftOut, ...withheld.values()];
}

/**
 * Build the catalog. `deny` is registry-deny.json's entries (`readDeny`). Returns `{ entries,
 * sources, joined, absent, bundle }`: `entries` are McpCatalogServer objects in catalog order;
 * `sources[i]` says where entry i came from (`bundle` or `overlay`), its publisher, and, for bundle
 * entries, the app and provider ids; `joined` pairs each emitted server with its app and provider
 * (`joinRegistry`), listed or not; `absent` lists every server the catalog leaves out and why
 * (`absentServers`); `bundle` is the slot's catalog.json, whose other records the recipes read.
 */
export function buildCatalog(slot, overlay, { deny = [] } = {}) {
  const joined = joinRegistry(slot.catalog, slot.registry);
  checkDenySubset(deny, joined, slot.version);
  const withheld = withheldServers(joined, slot.catalog, readVendorOAuth(overlay), deny);
  const absent = absentServers(slot.catalog, withheld);
  const absentIds = new Set(absent.map((entry) => entry.id));
  const fromBundle = new Map(joined.map((row) => [row.server.id, row]));
  const problems = [];
  for (const { server, app, provider } of joined) {
    if (!ALLOWED_PUBLISHERS.includes(provider.publisher)) {
      problems.push(`server ${server.id} (${app.id}/${provider.id}): publisher ${provider.publisher} is not allowed in the open catalog`);
    }
  }
  const overlayIds = new Set();
  const rows = [];
  for (const server of overlay.servers) {
    checkOverlayServer(server);
    if (overlayIds.has(server.id)) throw new Error(`overlay server ${server.id} is listed twice`);
    overlayIds.add(server.id);
    if (absentIds.has(server.id)) continue;
    const bundled = fromBundle.get(server.id);
    if (bundled === undefined) {
      if (server.transport === "http" && server.auth !== "none") {
        absent.push({ id: server.id, why: "sign-in", detail: NO_RECORD });
        continue;
      }
      rows.push({ entry: catalogEntry(server), source: { from: "overlay", publisher: server.publisher, publisherSource: server.publisherSource } });
      continue;
    }
    const changes = behaviourChanges(server, bundled.server);
    if (changes.length > 0) problems.push(`bundle would change kept server ${server.id}: ${changes.join("; ")}`);
    rows.push({ entry: bundleEntry(bundled), source: bundleSource(bundled) });
  }
  for (const row of joined) {
    if (!overlayIds.has(row.server.id) && !absentIds.has(row.server.id)) rows.push({ entry: bundleEntry(row), source: bundleSource(row) });
  }
  if (problems.length > 0) throw new Error(`MCP_SERVER_CATALOG from bundle ${slot.version}:\n  ${problems.join("\n  ")}`);
  return { entries: rows.map((row) => row.entry), sources: rows.map((row) => row.source), joined, absent, bundle: slot.catalog };
}

function bundleSource({ app, provider }) {
  return { from: "bundle", app: app.id, provider: provider.id, publisher: provider.publisher };
}
