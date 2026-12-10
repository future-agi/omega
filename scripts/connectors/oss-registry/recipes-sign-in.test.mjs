/**
 * The /connect recipes the current bundle's sign-in records give once each is judged with its
 * vendor's statements (vendor-oauth.mjs). An earlier Linear recipe stated an OAuth sign-in
 * whose space-separated scopes Linear's authorize endpoint refuses. Bundle 2026.11.16.1 lists
 * Linear through its API-key record, while its OAuth app still fails the comma-separated-scope rule.
 * Slack stays withdrawn because its public-client sign-in is not proven; its OAuth scopes still
 * cannot be sent by the CLI. Airtable, whose docs state everything the CLI sends, keeps its exact sign-in.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { buildCatalog } from "./catalog.mjs";
import { readDeny } from "./connectable.mjs";
import { eligibleServers } from "./eligibility.mjs";
import { readOverlay } from "./generate.mjs";
import { HERE, readSlot } from "./inputs.mjs";
import { buildRecipes } from "./recipes.mjs";
import { recordUse, serverRecords } from "./server-records.mjs";
import { oauthSignIn } from "./sign-in.mjs";
import { readVendorOAuth } from "./vendor-oauth.mjs";

const LEGACY = JSON.parse(readFileSync(path.join(HERE, "testdata", "legacy-2afe4a0cc.json"), "utf8"));
const clone = (value) => JSON.parse(JSON.stringify(value));

function goldenOverlay() {
  // The overlay as it matched bundle 2026.10.20.0.
  const overlay = structuredClone(readOverlay());
  overlay.recipeExclusions = overlay.recipeExclusions.filter((entry) => entry.id !== "notion");
  for (const id of ["github-remote", "linear", "notion"]) overlay.servers.find((server) => server.id === id).auth = "oauth";
  return overlay;
}

const catalogFor = (slotName, overlay = slotName === "golden" ? goldenOverlay() : readOverlay()) => buildCatalog(readSlot(slotName), overlay, { deny: slotName === "current" ? readDeny() : [] });
const recipesFor = (slotName, overlay = slotName === "golden" ? goldenOverlay() : readOverlay()) => buildRecipes(catalogFor(slotName, overlay), overlay);
const ENDPOINTS = readVendorOAuth(readOverlay());
const COMMA = "its authorize endpoint takes scopes comma-separated, and `omega mcp login` sends them space-separated";

/** The bundle's records for the server a recipe (derived, or an overlay recipe `from` it) signs in to. */
function recordsFor(slotName, id) {
  const overlay = slotName === "golden" ? goldenOverlay() : readOverlay();
  const catalog = catalogFor(slotName, overlay);
  const serverId = overlay.recipes.find((recipe) => recipe.id === id)?.from ?? id;
  const row = catalog.joined.find((entry) => entry.server.id === serverId);
  return row === undefined ? [] : serverRecords(catalog.bundle, row);
}

test("current bundle 2026.11.16.1: Linear is listed through its API key, never its unusable OAuth app", () => {
  const slot = readSlot("current");
  const linear = eligibleServers(slot.catalog).find((entry) => entry.id === "linear");
  const records = serverRecords(slot.catalog, linear);
  assert.deepEqual(records.map((provider) => provider.id), ["api-key", "mcp", "oauth-app"], "the record for OSS first, then the app's others in provider order");
  assert.deepEqual(records[1].auth.oauth2.registration, ["cimd", "dcr"], "the sibling MCP OAuth record still registers its own clients");
  assert.equal(recordUse("linear", "https://mcp.linear.app/mcp", records[0], ENDPOINTS).kind, "bearer");
  assert.deepEqual(oauthSignIn("linear", "https://mcp.linear.app/mcp", records[2].auth, ENDPOINTS), { gap: COMMA });
  const current = recipesFor("current");
  const expected = {
    id: "linear",
    label: "Linear",
    category: "dev",
    summary: "issues, projects & cycles",
    auth: "api_key",
    requiresEnv: ["LINEAR_API_KEY"],
    setupNote: "a Linear API key. A key with only the Read permission gives read-only access.",
    server: { url: "https://mcp.linear.app/mcp", authTokenEnv: "LINEAR_API_KEY" },
    publisher: "vendor"
  };
  assert.deepEqual(current.recipes.find((recipe) => recipe.id === "linear"), expected);
  assert.equal(current.withdrawn.find((entry) => entry.id === "linear"), undefined);
  // Preferring OAuth cannot make either OAuth record usable: the token remains the only sign-in.
  const prefersOAuth = clone(readOverlay());
  prefersOAuth.recipes.find((recipe) => recipe.id === "linear").auth = "oauth";
  assert.deepEqual(recipesFor("current", prefersOAuth).recipes.find((recipe) => recipe.id === "linear"), expected);
  assert.doesNotMatch(JSON.stringify(current), /accepts sign-in only/);
});

test("golden bundle: Linear's only OAuth app is withdrawn for comma-separated scopes", () => {
  assert.deepEqual(recipesFor("golden").withdrawn.find((entry) => entry.id === "linear"), { id: "linear", label: "Linear", reason: "sign-in", detail: COMMA });
});

test("slack stays withdrawn: public-client sign-in is unproven, and its OAuth scopes still require commas", () => {
  const detail = "the shared catalog's record does not prove the vendor lets a person register a client without a secret, while `omega mcp login` sends no client secret";
  const legacy = LEGACY.connectorCatalog.find((old) => old.id === "slack");
  assert.deepEqual(legacy.server.args, ["-y", "@modelcontextprotocol/server-slack"], "the old recipe started the archived reference server");
  assert.equal(readOverlay().withdrawn.find((entry) => entry.id === "slack").reason, "archived");
  const { recipes, withdrawn, skipped } = recipesFor("current");
  assert.equal(recipes.find((recipe) => recipe.id === "slack"), undefined);
  const absent = catalogFor("current").absent.find((entry) => entry.id === "slack");
  assert.equal(absent?.detail, detail, "the catalog leaves it out with the same reason");
  assert.equal(absent?.rule, "oauth_public_client_not_proven");
  assert.equal(skipped.find((entry) => entry.id === "slack"), undefined, "an earlier recipe is withdrawn, never only skipped");
  assert.deepEqual(withdrawn.filter((entry) => entry.id === "slack"), [{ id: "slack", label: "Slack", reason: "sign-in", detail }]);
  const slot = readSlot("current");
  const records = serverRecords(slot.catalog, eligibleServers(slot.catalog).find((entry) => entry.id === "slack"));
  assert.deepEqual(records.map((provider) => `${provider.app}/${provider.id}`), ["slack/mcp"]);
  assert.equal(records[0].auth.oauth2.scopes.length, 5);
  assert.equal(ENDPOINTS.get(records[0].auth.oauth2.authorizeUrl).scopeSeparator.value, ",");
  assert.equal(records[0]["x-omega"].publicClient.supported, false);
  assert.deepEqual(oauthSignIn("slack", "https://mcp.slack.com/mcp", records[0].auth, ENDPOINTS), { gap: COMMA });
});

test("current bundle: Airtable's OAuth recipe states the endpoints, scopes and pinned redirect the bundle and the CLI need", () => {
  const airtable = recipesFor("current").recipes.find((recipe) => recipe.id === "airtable");
  assert.equal(
    airtable.setupNote,
    "sign-in uses an OAuth app you register with the vendor as a public client: PKCE on, no client secret (the CLI sends none), " +
      "redirect URL `http://127.0.0.1:47318/callback`. Add its client id with `omega mcp add airtable --url https://mcp.airtable.com/mcp " +
      "--oauth-authorize https://airtable.com/oauth2/v1/authorize --oauth-token https://airtable.com/oauth2/v1/token --oauth-client-id <your client id> " +
      "--oauth-redirect http://127.0.0.1:47318/callback --oauth-scope data.records:read --oauth-scope data.records:write --oauth-scope schema.bases:read " +
      "--oauth-scope schema.bases:write --oauth-scope data.recordComments:read --oauth-scope data.recordComments:write --oauth-scope workspacesAndBases:read`, " +
      "then run `omega mcp login airtable`"
  );
});
