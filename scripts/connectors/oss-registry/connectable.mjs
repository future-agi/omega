/**
 * @module connectors/oss-registry/connectable
 *
 * Which servers OSS Omega's MCP server catalog may list. The rule since 2026-10-22: the OSS
 * registry lists only servers OSS can really sign in to with what it ships; "prove it or leave it
 * out". Three ways a server the shared catalog knows stays out of `MCP_SERVER_CATALOG`:
 *
 *   - left out by the gateway's emit (`eligibility.mjs`): its id is reserved, the emit does
 *     not list it, and the overlay's entry for a built-in id (linear, notion, sentry-remote) is never
 *     used in its place;
 *   - denied locally (`registry-deny.json`): a server the emit still lists that OSS must not list,
 *     until the bundle drops it; every entry names a server the emit lists, else generation fails and
 *     says to delete the entry;
 *   - the sign-in gate: an http server that signs in is listed only when some record the bundle has
 *     for its URL gives the CLI a way in (`server-records.mjs` `chooseSignIn`): an OAuth sign-in
 *     `omega mcp login` can complete by what its vendor documents, or a supported key shape. A stdio server
 *     or an http server that needs no sign-in passes.
 *
 * Each reason speaks for the record it names, never for every way into the server.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { HERE } from "./inputs.mjs";
import { OAUTH_PUBLIC_CLIENT_NOT_PROVEN } from "./eligibility.mjs";
import { chooseSignIn, serverRecords } from "./server-records.mjs";
import { selfRegistrationWays } from "./sign-in.mjs";

export const DENY_FILE = path.join(HERE, "registry-deny.json");
export const DENY_SCHEMA = "omega-oss-registry-deny/v1";
const SERVER_ID = /^[a-z][a-z0-9-]{1,39}$/;
/** How the sign-in gate let a server through, in words (`chooseSignIn`'s kinds). */
const GATE_KINDS = Object.freeze({ bearer: "a record that takes one key in a header or query parameter, with optional setting headers", oauth: "an OAuth sign-in `omega mcp login` can complete" });

/** The entries of registry-deny.json, checked: `[{ id, rule, reason, source, checked }]`. */
export function readDeny(file = DENY_FILE) {
  const deny = JSON.parse(readFileSync(file, "utf8"));
  if (deny.schema !== DENY_SCHEMA) throw new Error(`${path.basename(file)}: schema is ${deny.schema}, not ${DENY_SCHEMA}`);
  const servers = Array.isArray(deny.servers) ? deny.servers : [];
  const problems = [];
  const seen = new Set();
  for (const entry of servers) {
    const where = `registry-deny.json server ${JSON.stringify(entry?.id)}`;
    if (typeof entry?.id !== "string" || !SERVER_ID.test(entry.id)) problems.push(`${where}: id is not ^[a-z][a-z0-9-]{1,39}$`);
    if (seen.has(entry?.id)) problems.push(`${where}: listed twice`);
    seen.add(entry?.id);
    for (const field of ["rule", "reason"]) {
      if (typeof entry?.[field] !== "string" || entry[field].trim() === "") problems.push(`${where}: needs a ${field}`);
    }
    if (typeof entry?.source !== "string" || !entry.source.startsWith("https://")) problems.push(`${where}: needs the https source its reason was read from`);
    if (typeof entry?.checked !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(entry.checked)) problems.push(`${where}: checked must be the date the source was read (YYYY-MM-DD)`);
  }
  if (problems.length > 0) throw new Error(`registry-deny.json:\n  ${problems.join("\n  ")}`);
  return servers;
}

/**
 * Throws when a deny entry names a server the emit does not list: the deny list is a stop-gap for
 * servers the emit still lists, so an entry the emit has dropped is deleted, never kept.
 */
export function checkDenySubset(deny, joined, version) {
  const listed = new Set(joined.map((row) => row.server.id));
  const stale = deny.filter((entry) => !listed.has(entry.id)).map((entry) => entry.id);
  if (stale.length > 0) {
    throw new Error(
      `registry-deny.json: the emit of bundle ${version} does not list ${stale.join(", ")}; ` +
        `delete ${stale.length === 1 ? "that entry" : "those entries"} (the deny list holds only servers the emit lists)`
    );
  }
}

/** The sign-in gate for one joined row: `{}` when it needs none, `{ kind }` when the CLI can sign in, else `{ reason }`. */
export function signInGate(row, bundle, endpoints) {
  const { server } = row;
  if (server.transport !== "http" || server.auth === "none") return {};
  const chosen = chooseSignIn(server.id, server.url, serverRecords(bundle, row), undefined, endpoints);
  return chosen.reason !== undefined ? { reason: chosen.reason } : { kind: chosen.kind };
}

/**
 * Why a left-out server (`leftOutServers`) is not listed, for a reader (`/connect` and the docs show
 * it): scoped to the sign-in the shared catalog records for open-source use, never to every way into
 * the server. The rule name and the provider id go in the generated header (`render.mjs`), not here.
 */
export function leftOutDetail({ provider, rule }) {
  if (rule === OAUTH_PUBLIC_CLIENT_NOT_PROVEN) {
    return "the shared catalog's record does not prove the vendor lets a person register a client without a secret, while `omega mcp login` sends no client secret";
  }
  const ways = selfRegistrationWays(provider.auth.oauth2.registration);
  return (
    "the shared catalog leaves its server out of the open-source list: the sign-in it records for open-source use " +
    `accepts only a client that registers itself with the server (${ways}), and \`omega mcp login\` signs in only with a client id you register with the vendor`
  );
}

/**
 * The emitted servers `MCP_SERVER_CATALOG` does not list, by id: `{ id, app, provider, why, detail,
 * gate? }`, where `why` is `deny` (with the entry's `rule`, and `gate`: what the sign-in gate alone
 * would have said) or `sign-in`. `joined` is joinRegistry's rows, `bundle` the slot's catalog.json,
 * `endpoints` the vendor statements (`readVendorOAuth`).
 */
export function withheldServers(joined, bundle, endpoints, deny = []) {
  const denied = new Map(deny.map((entry) => [entry.id, entry]));
  const out = new Map();
  for (const row of joined) {
    const { id } = row.server;
    const where = { id, app: row.app.id, provider: row.provider.id };
    const gate = signInGate(row, bundle, endpoints);
    const entry = denied.get(id);
    if (entry !== undefined) {
      const alone = gate.reason !== undefined ? `the sign-in gate alone would also leave it out: ${gate.reason}` : `without this entry the sign-in gate would list it, through ${GATE_KINDS[gate.kind] ?? "a server that needs no sign-in"}`;
      out.set(id, { ...where, why: "deny", rule: entry.rule, detail: entry.reason, gate: alone });
    } else if (gate.reason !== undefined) {
      out.set(id, { ...where, why: "sign-in", detail: gate.reason });
    }
  }
  return out;
}
