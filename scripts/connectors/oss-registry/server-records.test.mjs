/**
 * Crafted bundles for the rule in server-records.mjs: what a recipe says about signing in, including
 * that there is no way in, holds for every record the bundle has for its server's URL, not only for
 * the one the OSS subset emits. An earlier generation gave a reason that said Linear's server accepted
 * "only" self-registered clients while the bundle recorded an OAuth app and an API key for it. Since
 * bundle 2026.10.22.1 the emit never lists a self-registration-only record, so the crafted emitted record here is
 * one the CLI cannot complete for another reason (no statement from its vendor); a server none of
 * whose records works is not listed at all (connectable.mjs), and the reason is on `catalog.absent`.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildCatalog } from "./catalog.mjs";
import { readDeny } from "./connectable.mjs";
import { readOverlay } from "./generate.mjs";
import { readSlot } from "./inputs.mjs";
import { buildRecipes } from "./recipes.mjs";
import { bearerOnly, chooseSignIn, helpNote, recordUse, serverRecords } from "./server-records.mjs";
import { readVendorOAuth } from "./vendor-oauth.mjs";

const clone = (value) => JSON.parse(JSON.stringify(value));
const URL_ACME = "https://mcp.acme.example/mcp";
const SELF = {
  kind: "oauth2",
  oauth2: { authorizeUrl: "https://mcp.acme.example/authorize", tokenUrl: "https://mcp.acme.example/token", pkce: true, registration: ["cimd", "dcr"], scopes: ["read"] }
};
const APP_CLIENT = {
  kind: "oauth2",
  oauth2: { authorizeUrl: "https://acme.example/oauth/authorize", tokenUrl: "https://api.acme.example/oauth/token", pkce: true, registration: ["preregistered"], scopes: ["read", "write"] }
};
/** Pre-registered and PKCE, at an authorize endpoint whose vendor states nothing: listed by the emit, unusable by the CLI. */
const UNSTATED = {
  kind: "oauth2",
  oauth2: { authorizeUrl: "https://mcp.acme.example/authorize", tokenUrl: "https://mcp.acme.example/token", pkce: true, registration: ["preregistered"], scopes: ["read"] }
};
const UNSTATED_GAP =
  "Omega has no statement from its vendor that its OAuth sign-in accepts what `omega mcp login` sends: " +
  "the loopback redirect URL `http://127.0.0.1:47318/callback` and a client with no secret";
const said = (value) => ({ value, source: "https://acme.example/docs/oauth", quote: "crafted for this test" });
/** The overlay, plus crafted statements that Acme's OAuth app endpoint takes everything the CLI sends. */
const OVERLAY = (() => {
  const overlay = clone(readOverlay());
  overlay.oauthEndpoints.push({
    authorizeUrl: APP_CLIENT.oauth2.authorizeUrl,
    checked: "2026-10-21",
    scopeSeparator: said(" "),
    loopbackRedirect: said(true),
    publicClient: said(true)
  });
  return overlay;
})();
const ENDPOINTS = readVendorOAuth(OVERLAY);
const KEY = { kind: "api_key", credentialParts: [{ in: "header", name: "Authorization", prefix: "Bearer ", secret: true, label: "API key", help: "An Acme API key." }] };
const CUSTOM_KEY = { kind: "api_key", credentialParts: [{ in: "header", name: "X-Acme-Key", secret: true, label: "API key" }] };
const MULTIPART_KEY = { kind: "api_key", credentialParts: [...KEY.credentialParts, ...CUSTOM_KEY.credentialParts] };
const SELF_GAP =
  "its OAuth sign-in accepts only a client that registers itself with the server (a client ID metadata document or dynamic client registration), " +
  "and `omega mcp login` signs in only with a client id you register with the vendor";

function provider(id, auth, extra = {}) {
  return {
    app: "acme",
    id,
    kind: "vendor_mcp",
    publisher: "vendor",
    transport: { kind: "http", url: URL_ACME },
    hosted: true,
    trusted: false,
    lifecycle: { status: "active" },
    auth,
    ...(id === "mcp" ? {} : { "x-omega": { oss: "exclude" } }),
    ...extra
  };
}

/**
 * The current bundle with app `acme` in front: its `mcp` provider is the one the subset emits (a
 * pre-registered OAuth record without vendor statements unless `emitted` says otherwise), and
 * `siblings` are its other providers.
 */
function withAcme(siblings, { emitted = UNSTATED, defaultProvider = "mcp", extraProviders = [] } = {}) {
  const slot = clone(readSlot("current"));
  slot.catalog.apps.unshift({ id: "acme", name: "Acme", defaultProvider });
  // Satisfy the current slot's emit-level public-client rule, not the independent vendor-statement
  // sign-in gate: UNSTATED still has no documented endpoint in OVERLAY and remains unusable.
  slot.catalog.providers.unshift(provider("mcp", emitted, { "x-omega": { publicClient: { supported: true } } }), ...siblings, ...extraProviders);
  slot.registry.servers.unshift({
    id: "acme",
    name: "Acme",
    description: "Acme projects.",
    transport: "http",
    url: URL_ACME,
    trusted: false,
    auth: emitted.kind === "oauth2" ? "oauth" : "api_key",
    hosted: true,
    tags: ["developer"]
  });
  return slot;
}

function build(slot, overlay = OVERLAY) {
  const catalog = buildCatalog(slot, overlay, { deny: readDeny() });
  return { catalog, ...buildRecipes(catalog, overlay) };
}

test("an emitted record the CLI cannot complete, with a pre-registered PKCE sibling its vendor documents, gives an OAuth recipe, never an 'only' reason", () => {
  const { recipes, skipped } = build(withAcme([provider("oauth-app", APP_CLIENT)]));
  const acme = recipes.find((recipe) => recipe.id === "acme");
  assert.equal(acme?.auth, "oauth");
  assert.deepEqual(acme.server, { url: URL_ACME });
  assert.match(acme.setupNote, /--oauth-authorize https:\/\/acme\.example\/oauth\/authorize --oauth-token https:\/\/api\.acme\.example\/oauth\/token /);
  assert.match(acme.setupNote, /--oauth-scope read --oauth-scope write`, then run `omega mcp login acme`$/);
  assert.equal(skipped.find((entry) => entry.id === "acme"), undefined);
  assert.doesNotMatch(JSON.stringify({ recipes, skipped }), /only from a client that registers itself/);
});

test("an emitted record the CLI cannot complete, with a bearer-key sibling, gives a key recipe with the record's help", () => {
  const { recipes } = build(withAcme([provider("api-key", KEY)]));
  assert.deepEqual(recipes.find((recipe) => recipe.id === "acme"), {
    id: "acme",
    label: "Acme",
    category: "dev",
    summary: "Acme projects.",
    auth: "api_key",
    requiresEnv: ["ACME_API_KEY"],
    setupNote: "an Acme API key.",
    server: { url: URL_ACME, authTokenEnv: "ACME_API_KEY" },
    publisher: "vendor"
  });
});

test("an emitted record the CLI cannot complete, with a single named-header key sibling, stays listed and gives a key recipe", () => {
  const { catalog, recipes, skipped } = build(withAcme([provider("custom-key", clone(CUSTOM_KEY))]));
  assert.equal(catalog.entries.some((entry) => entry.id === "acme"), true);
  assert.equal(catalog.absent.find((entry) => entry.id === "acme"), undefined);
  assert.equal(skipped.find((entry) => entry.id === "acme"), undefined);
  assert.deepEqual(recipes.find((recipe) => recipe.id === "acme"), {
    id: "acme",
    label: "Acme",
    category: "dev",
    summary: "Acme projects.",
    auth: "api_key",
    requiresEnv: ["ACME_API_KEY"],
    server: { url: URL_ACME, authTokenEnv: "ACME_API_KEY", authHeader: "X-Acme-Key" },
    publisher: "vendor"
  });
});

test("a derived recipe takes the first usable record in the app's provider order, default provider first", () => {
  const siblings = [provider("api-key", KEY), provider("oauth-app", APP_CLIENT)];
  assert.equal(build(withAcme(siblings, { defaultProvider: "api-key" })).recipes.find((recipe) => recipe.id === "acme").auth, "api_key");
  assert.equal(build(withAcme(siblings, { defaultProvider: "oauth-app" })).recipes.find((recipe) => recipe.id === "acme").auth, "oauth");
  // The emitted record comes first when it is usable itself.
  const emittedKey = build(withAcme([provider("oauth-app", APP_CLIENT)], { emitted: KEY }));
  assert.equal(emittedKey.recipes.find((recipe) => recipe.id === "acme").auth, "api_key");
});

/** OVERLAY plus an overlay recipe `from` the crafted acme server that prefers `auth`. */
function overlayWithAcmeRecipe(auth) {
  const overlay = clone(OVERLAY);
  overlay.recipes.push({ id: "acme-tools", from: "acme", label: "Acme tools", category: "dev", summary: "Acme projects.", auth });
  return overlay;
}

test("an overlay recipe that prefers OAuth takes a bearer-key sibling when no OAuth record of its server works", () => {
  const { recipes, withdrawn } = build(withAcme([provider("api-key", KEY), provider("self", clone(SELF))]), overlayWithAcmeRecipe("oauth"));
  const acme = recipes.find((recipe) => recipe.id === "acme-tools");
  assert.equal(withdrawn.find((entry) => entry.id === "acme-tools"), undefined);
  assert.deepEqual(
    { auth: acme.auth, requiresEnv: acme.requiresEnv, server: acme.server, setupNote: acme.setupNote, label: acme.label },
    { auth: "api_key", requiresEnv: ["ACME_TOOLS_API_KEY"], server: { url: URL_ACME, authTokenEnv: "ACME_TOOLS_API_KEY" }, setupNote: "an Acme API key.", label: "Acme tools" }
  );
});

test("with no usable record, the server is not listed and an overlay recipe is withdrawn with each record's own reason, in record order", () => {
  const slot = withAcme([provider("self", clone(SELF)), provider("multi-part-key", clone(MULTIPART_KEY)), provider("no-pkce", { ...clone(APP_CLIENT), oauth2: { ...APP_CLIENT.oauth2, pkce: false } })]);
  const { catalog, recipes, withdrawn } = build(slot, overlayWithAcmeRecipe("api_key"));
  const detail =
    `no sign-in the catalog records for its server works in a recipe: ${UNSTATED_GAP}; ${SELF_GAP}; ` +
    "its API-key sign-in takes its credential as header Authorization, header X-Acme-Key, and a recipe needs one secret header or query key plus at most two non-secret setting headers; " +
    "its sign-in does not use PKCE, so it needs a client secret, and `omega mcp login` sends none";
  assert.equal(catalog.entries.find((entry) => entry.id === "acme"), undefined);
  assert.deepEqual(catalog.absent.find((entry) => entry.id === "acme"), { id: "acme", app: "acme", provider: "mcp", why: "sign-in", detail });
  assert.equal(recipes.find((recipe) => recipe.id === "acme-tools"), undefined);
  assert.deepEqual(withdrawn.find((entry) => entry.id === "acme-tools"), { id: "acme-tools", label: "Acme tools", reason: "sign-in", detail });
});

test("records that all fail the same way give that one reason once", () => {
  const { catalog } = build(withAcme([provider("mcp-2", clone(UNSTATED))]));
  assert.equal(catalog.absent.find((entry) => entry.id === "acme")?.detail, UNSTATED_GAP);
});

test("only vendor MCP records at the same URL, with an allowed publisher and not sunset, count", () => {
  const ignored = [
    provider("other-url", APP_CLIENT, { transport: { kind: "http", url: "https://mcp.acme.example/v2/mcp" } }),
    provider("community", APP_CLIENT, { publisher: "community" }),
    provider("sunset", APP_CLIENT, { lifecycle: { status: "sunset" } }),
    provider("rest", APP_CLIENT, { kind: "rest" }),
    provider("stdio", KEY, { kind: "vendor_local", transport: { kind: "stdio", command: "acme-mcp" } })
  ];
  const otherAppElsewhere = { ...provider("oauth-app", APP_CLIENT, { transport: { kind: "http", url: "https://mcp.acme-labs.example/mcp" } }), app: "acme-labs" };
  const slot = withAcme(ignored, { extraProviders: [otherAppElsewhere] });
  slot.catalog.apps.push({ id: "acme-labs", name: "Acme Labs", defaultProvider: "oauth-app", "x-omega": { oss: "exclude" } });
  const { catalog } = build(slot);
  const row = catalog.joined.find((entry) => entry.server.id === "acme");
  assert.deepEqual(serverRecords(catalog.bundle, row).map((entry) => entry.id), ["mcp"]);
  assert.equal(catalog.absent.find((entry) => entry.id === "acme")?.detail, UNSTATED_GAP);
  // A deprecated record still works until it is sunset.
  const deprecated = build(withAcme([provider("oauth-app", APP_CLIENT, { lifecycle: { status: "deprecated" } })]));
  assert.equal(deprecated.recipes.find((recipe) => recipe.id === "acme").auth, "oauth");
});

test("another app's record on the same server counts too, even one with the emitted provider's id, so 'no way in' holds for the whole catalog", () => {
  // Two apps on one server (Jira and Confluence on one Rovo URL, say): the second app's records are
  // ways into the same server. Its `mcp` provider shares the emitted provider's id and still counts.
  const otherAppKey = { ...provider("mcp", KEY), app: "acme-labs" };
  const otherAppClient = { ...provider("oauth-app", APP_CLIENT), app: "acme-labs" };
  const slot = withAcme([], { extraProviders: [otherAppKey, otherAppClient] });
  slot.catalog.apps.push({ id: "acme-labs", name: "Acme Labs", defaultProvider: "oauth-app", "x-omega": { oss: "exclude" } });
  const { catalog, recipes, skipped } = build(slot);
  const row = catalog.joined.find((entry) => entry.server.id === "acme");
  assert.deepEqual(
    serverRecords(catalog.bundle, row).map((entry) => `${entry.app}/${entry.id}`),
    ["acme/mcp", "acme-labs/mcp", "acme-labs/oauth-app"],
    "the emitted record, then the other app's in the bundle's provider order"
  );
  assert.equal(skipped.find((entry) => entry.id === "acme"), undefined, "a usable record of another app gives a recipe, never a skip reason");
  const acme = recipes.find((recipe) => recipe.id === "acme");
  assert.deepEqual({ auth: acme.auth, server: acme.server }, { auth: "api_key", server: { url: URL_ACME, authTokenEnv: "ACME_API_KEY" } });
  assert.doesNotMatch(JSON.stringify({ recipes, skipped }), /accepts only a client that registers itself/);
});

test("record uses and the reason for a server with no records", () => {
  assert.equal(recordUse("acme", URL_ACME, provider("k", KEY)).kind, "bearer");
  assert.equal(recordUse("acme", URL_ACME, provider("o", APP_CLIENT), ENDPOINTS).kind, "oauth");
  assert.match(recordUse("acme", URL_ACME, provider("o", APP_CLIENT)).reason, /^Omega has no statement from its vendor/, "without its vendor's statements the same record is not usable");
  assert.deepEqual(recordUse("acme", URL_ACME, provider("p", { kind: "partner" })), {
    reason: "the catalog records its sign-in as partner, which a recipe cannot state"
  });
  assert.deepEqual(chooseSignIn("acme", URL_ACME, []), { reason: "the catalog records no OAuth details for its server, so a recipe cannot say how to sign in" });
  assert.equal(chooseSignIn("acme", URL_ACME, [provider("k", KEY), provider("o", APP_CLIENT)], "oauth", ENDPOINTS).kind, "oauth");
  assert.equal(chooseSignIn("acme", URL_ACME, [provider("o", APP_CLIENT), provider("k", KEY)], "bearer", ENDPOINTS).kind, "bearer");
  assert.equal(chooseSignIn("acme", URL_ACME, [provider("k", KEY), provider("o", APP_CLIENT)], "oauth").kind, "bearer", "an OAuth record its vendor documents nothing for yields to the key");
  assert.equal(bearerOnly(KEY.credentialParts), true);
  assert.equal(bearerOnly(CUSTOM_KEY.credentialParts), false);
  assert.equal(bearerOnly([...KEY.credentialParts, ...CUSTOM_KEY.credentialParts]), false);
});

test("a record's help becomes a lower-case setup note, never lower-casing an acronym", () => {
  assert.equal(helpNote("A GitHub personal access token."), "a GitHub personal access token.");
  assert.equal(helpNote("An API key of an Atlassian service account."), "an API key of an Atlassian service account.");
  assert.equal(helpNote("API key for the workspace."), "API key for the workspace.");
  assert.equal(helpNote("  "), undefined);
  assert.equal(helpNote(undefined), undefined);
});
