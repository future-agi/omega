/**
 * @module connectors/oss-registry/recipes
 *
 * Builds the terminal agent's /connect recipes (`CONNECTOR_CATALOG`, packages/cli/src/chat/
 * connectors.ts) from the generated MCP_SERVER_CATALOG and the overlay.
 *
 * Three kinds of recipe, in this order:
 *   1. overlay recipes with `from`: a catalog server, presented for the CLI (label, category,
 *      summary, auth) and optionally adapted (`authTokenEnv`, `appendArgs`);
 *   2. overlay recipes with `server`: a vendor's server the catalog does not list (a messaging app's
 *      own local server, say), with its publisher and the source that proves it;
 *   3. one recipe per server the shared catalog's public subset emits that no overlay recipe covers
 *      and `recipeExclusions` does not exclude, derived from the bundle alone (see `bundleRecipe`).
 *
 * Every recipe names its publisher, and only vendor, reference and futureagi are allowed (the community-package policy).
 *
 * An http recipe that signs in takes its credential from a record the bundle has for its server's
 * URL (`server-records.mjs`): the emitted provider's, or a sibling's on the same URL, never the
 * emitted one alone. An OAuth sign-in is stated only when `omega mcp login` can complete it
 * (`sign-in.mjs`), and its setup note is always derived from the record, never written in the
 * overlay; a key needs one secret header or query part and at most two non-secret headers. An overlay recipe names the
 * kind it prefers (`auth`), and takes the other kind when only that one works. A server with no
 * usable record gets no recipe: a derived one is skipped and an overlay one withdrawn (reason
 * `sign-in`, the records' reason as `detail`), so `/connect <id>` says why instead of offering a
 * sign-in that cannot work, and the reason holds for every record of that server. A derived recipe
 * whose id the overlay lists as withdrawn by publisher (an earlier recipe on a server that policy refuses) and whose
 * vendor server now has no usable record is withdrawn for sign-in too, so `/connect` gives the true
 * reason rather than the old publisher one. An OAuth sign-in also needs its vendor's statements in
 * `overlay.oauthEndpoints` (`vendor-oauth.mjs`).
 *
 * Recipes follow the catalog: a server the catalog does not list (`catalog.absent`: left out by the
 * emit, denied locally, or refused by the sign-in gate, `connectable.mjs`) gets no recipe, and an
 * overlay recipe `from` such a server is withdrawn (reason `sign-in`) with the catalog's reason as
 * `detail`, never rebuilt from the overlay's hard-coded entry.
 */
import { ALLOWED_PUBLISHERS } from "./publishers.mjs";
import { bearerOnly, chooseSignIn, helpNote, serverRecords } from "./server-records.mjs";
import { readVendorOAuth } from "./vendor-oauth.mjs";

export const CATEGORIES = Object.freeze(["messaging", "productivity", "dev", "search", "files"]);
export const AUTHS = Object.freeze(["none", "api_key", "oauth", "local-setup"]);
const RECIPE_ID = /^[a-z][a-z0-9-]{1,39}$/;

/** Tags that decide a derived recipe's category, checked in this order; the default is productivity. */
const CATEGORY_TAGS = [
  ["files", ["files", "filesystem", "storage", "cloud-drive"]],
  ["dev", ["developer", "dev-tools", "code-host", "issue-tracking", "issues", "observability", "errors", "browser", "automation", "ci"]],
  ["search", ["search", "research", "web", "fetch"]],
  ["productivity", ["email", "calendar", "notes", "docs", "wiki", "crm", "payments", "finance", "data-warehouse", "spreadsheet"]],
  ["messaging", ["messaging", "chat", "communication"]]
];

/** The CLI category for a server's tags. */
export function categoryFor(tags = []) {
  for (const [category, names] of CATEGORY_TAGS) if (tags.some((tag) => names.includes(tag))) return category;
  return "productivity";
}

/** The environment variable a derived header-key recipe reads: `<ID>_API_KEY`. */
export function apiKeyEnvName(id) {
  return `${id.toUpperCase().replace(/-/g, "_")}_API_KEY`;
}

/**
 * The http part of a recipe signed in with `chosen` (`chooseSignIn`): an OAuth setup note, or the
 * header key `envName` (with the record's credential help as the note unless `setupNote` is given).
 */
function signedIn(base, url, chosen, { envName, setupNote }) {
  const publisher = chosen.provider.publisher;
  if (chosen.kind === "oauth") return { ...base, auth: "oauth", setupNote: chosen.setupNote, server: { url }, publisher };
  const note = setupNote ?? helpNote(chosen.help);
  const parts = chosen.provider.auth.credentialParts;
  const key = parts.find((part) => part.secret === true);
  const { name: authHeader, prefix: authPrefix } = key;
  const header = key.in === "query" ? { authQueryParam: key.name } : bearerOnly([key]) ? {} : { authHeader, ...(authPrefix ? { authPrefix } : {}) };
  const settings = parts.filter((part) => part.secret === false);
  const headers = Object.fromEntries(settings.filter((part) => part.value !== undefined).map((part) => [part.name, (part.prefix ?? "") + part.value]));
  const settingsHeaders = settings.filter((part) => part.value === undefined).map(({ name, label, help, prefix }) => ({
    name, label: label ?? name, ...(help ? { help } : {}), ...(prefix ? { prefix } : {})
  }));
  return { ...base, auth: "api_key", requiresEnv: [envName], ...(note ? { setupNote: note } : {}),
    ...(settingsHeaders.length ? { settingsHeaders } : {}),
    server: { url, authTokenEnv: envName, ...header, ...(Object.keys(headers).length ? { headers, nonSecretHeaders: Object.keys(headers) } : {}) }, publisher };
}

/**
 * The recipe for an emitted server, or `{ skip: reason }`. `row` is `{ server, app, provider }`
 * from joinRegistry; `bundle` is the slot's catalog.json, whose other records for the same server
 * an http recipe may sign in with; `endpoints` are the vendor statements (`readVendorOAuth`).
 */
export function bundleRecipe(row, bundle, endpoints) {
  const { server, provider } = row;
  const base = { id: server.id, label: server.name, category: categoryFor(server.tags), summary: server.description };
  const publisher = provider.publisher;
  if (server.transport === "stdio") {
    const env = Object.keys(provider.transport?.env ?? {}).sort();
    return {
      ...base,
      auth: env.length > 0 ? "api_key" : "none",
      ...(env.length > 0 ? { requiresEnv: env } : {}),
      server: { command: server.command, args: [...server.args], ...(env.length > 0 ? { env: Object.fromEntries(env.map((key) => [key, ""])) } : {}) },
      publisher
    };
  }
  if (server.auth === "none") return { ...base, auth: "none", server: { url: server.url }, publisher };
  const chosen = chooseSignIn(server.id, server.url, serverRecords(bundle, row), undefined, endpoints);
  if (chosen.reason !== undefined) return { skip: chosen.reason };
  return signedIn(base, server.url, chosen, { envName: apiKeyEnvName(server.id) });
}

/** Whether an overlay recipe for an http server signs in, so its credential comes from the records. */
const signsIn = (recipe, entry) => entry.transport === "http" && (recipe.auth === "oauth" || recipe.auth === "api_key");

/**
 * The recipe for an overlay recipe with `from`, or `{ withdrawn }` when it signs in to an http server
 * none of whose records the CLI can use. `records` are the bundle's records for that server
 * (`serverRecords`); a listed http server that signs in always has some, since the catalog lists an
 * overlay http server only when the bundle carries it. An http key recipe's `requiresEnv` is its key.
 * `endpoints` are the vendor statements an OAuth record is judged with (`readVendorOAuth`).
 */
function fromRecipe(recipe, entry, source, records, endpoints) {
  const base = { id: recipe.id, label: recipe.label, category: recipe.category, summary: recipe.summary };
  if (signsIn(recipe, entry)) {
    const envName = recipe.authTokenEnv ?? apiKeyEnvName(recipe.id);
    const chosen = chooseSignIn(recipe.id, entry.url, records ?? [], recipe.auth === "oauth" ? "oauth" : "bearer", endpoints);
    if (chosen.reason !== undefined) return { withdrawn: { id: recipe.id, label: recipe.label, reason: "sign-in", detail: chosen.reason } };
    return signedIn(base, entry.url, chosen, { envName, setupNote: recipe.setupNote });
  }
  const server =
    entry.transport === "stdio"
      ? { command: entry.command, args: [...(entry.args ?? []), ...(recipe.appendArgs ?? [])] }
      : { url: entry.url, ...(recipe.authTokenEnv ? { authTokenEnv: recipe.authTokenEnv } : {}) };
  return {
    ...base,
    auth: recipe.auth,
    ...(recipe.requiresEnv ? { requiresEnv: [...recipe.requiresEnv] } : {}),
    ...(recipe.setupNote ? { setupNote: recipe.setupNote } : {}),
    server,
    publisher: source.publisher
  };
}

function checkRecipe(recipe, problems) {
  const where = `recipe ${recipe.id}`;
  if (!RECIPE_ID.test(recipe.id)) problems.push(`${where}: id is not ^[a-z][a-z0-9-]{1,39}$`);
  if (!CATEGORIES.includes(recipe.category)) problems.push(`${where}: category ${recipe.category} is not one of ${CATEGORIES.join(", ")}`);
  if (!AUTHS.includes(recipe.auth)) problems.push(`${where}: auth ${recipe.auth} is not one of ${AUTHS.join(", ")}`);
  if (!ALLOWED_PUBLISHERS.includes(recipe.publisher)) problems.push(`${where}: publisher ${recipe.publisher} is not allowed`);
  if (typeof recipe.label !== "string" || typeof recipe.summary !== "string") problems.push(`${where}: needs a label and a summary`);
  const server = recipe.server ?? {};
  if ((server.command === undefined) === (server.url === undefined)) problems.push(`${where}: the server needs a command or a url, not both`);
}

/**
 * Build the recipes. `catalog` is buildCatalog's result. Returns `{ recipes, skipped, withdrawn }`:
 * `skipped` lists bundle servers that got no recipe and why; `withdrawn` lists the overlay's publisher
 * withdrawals that no recipe has brought back, then the overlay recipes withdrawn because no record
 * of their server gives the CLI a way to sign in (reason `sign-in`, with `detail`), then the publisher
 * withdrawals whose app's vendor server has no usable record either (reason `sign-in`, replacing
 * the publisher entry).
 */
export function buildRecipes(catalog, overlay) {
  const problems = [];
  const endpoints = readVendorOAuth(overlay);
  const entries = new Map(catalog.entries.map((entry, index) => [entry.id, { entry, source: catalog.sources[index] }]));
  const absent = new Map((catalog.absent ?? []).map((entry) => [entry.id, entry]));
  const recordsById = new Map(catalog.joined.filter((row) => !absent.has(row.server.id)).map((row) => [row.server.id, serverRecords(catalog.bundle, row)]));
  const recipes = [];
  const signInWithdrawn = [];
  const covered = new Set();
  for (const recipe of overlay.recipes) {
    if (recipe.auth === "oauth" && recipe.setupNote !== undefined) {
      problems.push(`recipe ${recipe.id}: an OAuth recipe's setup note is derived from the bundle's OAuth record; remove setupNote from overlay.json`);
    }
    if (recipe.from !== undefined) {
      const found = entries.get(recipe.from);
      if (found === undefined && absent.has(recipe.from)) {
        covered.add(recipe.from);
        signInWithdrawn.push({ id: recipe.id, label: recipe.label, reason: "sign-in", detail: absent.get(recipe.from).detail });
        continue;
      }
      if (found === undefined) {
        problems.push(`recipe ${recipe.id}: from ${recipe.from}, which MCP_SERVER_CATALOG does not list`);
        continue;
      }
      if (signsIn(recipe, found.entry) && recipe.requiresEnv !== undefined) {
        problems.push(`recipe ${recipe.id}: an http recipe that signs in names its key in authTokenEnv, and requiresEnv is derived from it; remove requiresEnv from overlay.json`);
      }
      covered.add(recipe.from);
      const built = fromRecipe(recipe, found.entry, found.source, recordsById.get(recipe.from), endpoints);
      if (built.withdrawn !== undefined) signInWithdrawn.push(built.withdrawn);
      else recipes.push(built);
      continue;
    }
    if (recipe.auth === "oauth") {
      problems.push(`recipe ${recipe.id}: an OAuth recipe needs "from" a catalog server, so its sign-in is checked against the bundle's OAuth record`);
    }
    if (typeof recipe.publisherSource !== "string" || !recipe.publisherSource.startsWith("https://")) {
      problems.push(`recipe ${recipe.id}: an inline server needs an https publisherSource proving the publisher`);
    }
    const { publisherSource: _source, ...inline } = recipe;
    recipes.push(inline);
  }
  const excluded = new Map((overlay.recipeExclusions ?? []).map((entry) => [entry.id, entry.reason]));
  for (const id of excluded.keys()) {
    if (!entries.has(id)) problems.push(`recipeExclusions ${id}: MCP_SERVER_CATALOG does not list it, so there is nothing to exclude; remove it from overlay.json`);
  }
  const earlier = new Map((overlay.withdrawn ?? []).map((entry) => [entry.id, entry]));
  const skipped = [];
  const vendorWithdrawn = [];
  for (const entry of absent.values()) {
    if (!covered.has(entry.id) && earlier.has(entry.id)) {
      vendorWithdrawn.push({ id: entry.id, label: earlier.get(entry.id).label, reason: "sign-in", detail: entry.detail });
    }
  }
  for (const row of catalog.joined) {
    const id = row.server.id;
    if (covered.has(id) || absent.has(id)) continue;
    if (excluded.has(id)) {
      skipped.push({ id, reason: excluded.get(id) });
      continue;
    }
    const derived = bundleRecipe(row, catalog.bundle, endpoints);
    if (derived.skip === undefined) recipes.push(derived);
    else if (earlier.has(id)) vendorWithdrawn.push({ id, label: earlier.get(id).label, reason: "sign-in", detail: derived.skip });
    else skipped.push({ id, reason: derived.skip });
  }
  const ids = recipes.map((recipe) => recipe.id);
  for (const id of new Set(ids)) {
    if (ids.indexOf(id) !== ids.lastIndexOf(id)) {
      problems.push(`recipe id ${id} is used twice: map the bundle server with "from" or add it to recipeExclusions in overlay.json`);
    }
  }
  for (const recipe of recipes) checkRecipe(recipe, problems);
  if (problems.length > 0) throw new Error(`connector recipes:\n  ${problems.join("\n  ")}`);
  const signInIds = [...signInWithdrawn, ...vendorWithdrawn].map((entry) => entry.id);
  const policyWithdrawn = (overlay.withdrawn ?? []).filter((entry) => !ids.includes(entry.id) && !signInIds.includes(entry.id));
  return { recipes, skipped, withdrawn: [...policyWithdrawn, ...signInWithdrawn, ...vendorWithdrawn] };
}
