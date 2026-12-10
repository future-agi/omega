/**
 * Since 2026-10-22 the catalog lists only servers OSS can sign in to. The local deny
 * list (registry-deny.json) holds the emitted servers OSS must not list until the bundle drops them:
 * it must stay a subset of the emit, each entry with its reason, and a take whose emit drops an
 * entry fails and says to delete it. The sign-in gate leaves out every other emitted server none of
 * whose records the CLI can complete.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildCatalog } from "./catalog.mjs";
import { DENY_SCHEMA, checkDenySubset, leftOutDetail, readDeny, signInGate } from "./connectable.mjs";
import { eligibleServers, joinRegistry } from "./eligibility.mjs";
import { generate, readOverlay } from "./generate.mjs";
import { readSlot } from "./inputs.mjs";
import { buildRecipes } from "./recipes.mjs";
import { readVendorOAuth } from "./vendor-oauth.mjs";

function goldenOverlay() {
  // The overlay as it matched bundle 2026.10.20.0.
  const overlay = structuredClone(readOverlay());
  overlay.recipeExclusions = overlay.recipeExclusions.filter((entry) => entry.id !== "notion");
  for (const id of ["github-remote", "linear", "notion"]) overlay.servers.find((server) => server.id === id).auth = "oauth";
  return overlay;
}

// The current deny file is empty. This is test data, not a claim about Neon's current sign-in.
const SYNTHETIC_DENY = {
  id: "neon",
  rule: "dynamic-registration-only",
  reason: "Synthetic fixture: `omega mcp login` cannot complete this sign-in.",
  source: "https://mcp.neon.tech/.well-known/oauth-authorization-server",
  checked: "2026-11-16"
};

test("bundle 2026.11.16.2 has an empty deny list; a synthetic entry retains its rule, reason, source and date", () => {
  assert.deepEqual(readDeny(), []);
  const dir = mkdtempSync(path.join(tmpdir(), "om6-deny-"));
  try {
    const file = path.join(dir, "registry-deny.json");
    writeFileSync(file, JSON.stringify({ schema: DENY_SCHEMA, servers: [SYNTHETIC_DENY] }), "utf8");
    const deny = readDeny(file);
    assert.deepEqual(deny, [SYNTHETIC_DENY]);
    const emitted = new Set(readSlot("current").registry.servers.map((server) => server.id));
    for (const entry of deny) {
      assert.ok(emitted.has(entry.id), `${entry.id} is a server the emit lists (the deny list stays a subset of the emit)`);
      assert.match(entry.rule, /^(client-secret-required|dynamic-registration-only)$/, entry.id);
      assert.match(entry.reason, /`omega mcp login`/, entry.id);
      assert.match(entry.source, /^https:\/\/[a-z.]+\/\.well-known\/oauth-authorization-server$/, entry.id);
      assert.match(entry.checked, /^\d{4}-\d{2}-\d{2}$/, entry.id);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an entry the emit no longer lists fails generation and says to delete it", () => {
  const slot = readSlot("current");
  const joined = joinRegistry(slot.catalog, slot.registry);
  assert.doesNotThrow(() => checkDenySubset(readDeny(), joined, slot.version));
  assert.doesNotThrow(() => checkDenySubset([SYNTHETIC_DENY], joined, slot.version));
  const gone = [SYNTHETIC_DENY, { ...SYNTHETIC_DENY, id: "sentry-remote" }];
  assert.throws(() => checkDenySubset(gone, joined, slot.version), /registry-deny\.json: the emit of bundle 2026\.11\.16\.2 does not list sentry-remote; delete that entry/);
  assert.throws(() => generate({ deny: gone }), /delete that entry/);
  const withoutNeon = structuredClone(slot);
  withoutNeon.registry.servers = withoutNeon.registry.servers.filter((server) => server.id !== "neon");
  withoutNeon.catalog.providers.find((provider) => provider.app === "neon" && provider.id === "api-key")["x-omega"] = { oss: "exclude" };
  assert.throws(() => buildCatalog(withoutNeon, readOverlay(), { deny: [SYNTHETIC_DENY] }), /does not list neon; delete that entry/);
});

test("a synthetic deny entry is load-bearing for a bearer-key server and retains the gate reason for an unusable sign-in", () => {
  const slot = readSlot("current");
  const overlay = readOverlay();
  const open = buildCatalog(slot, overlay, { deny: [] });
  const openRecipes = buildRecipes(open, overlay);
  assert.ok(open.entries.some((entry) => entry.id === "neon"), "neon would be listed");
  assert.equal(openRecipes.recipes.find((recipe) => recipe.id === "neon")?.auth, "api_key", "neon would get a key recipe");

  // Synthetic variant: keep the server emitted, but leave it only opaque MCP OAuth records.
  const unusable = structuredClone(slot);
  const provider = unusable.catalog.providers.find((entry) => entry.app === "neon" && entry.id === "api-key");
  provider.auth = { kind: "mcp_oauth" };
  provider["x-omega"] = { publicClient: { supported: true } };
  const gated = buildCatalog(unusable, overlay, { deny: [] });
  assert.equal(gated.absent.find((entry) => entry.id === "neon")?.why, "sign-in", "the gate alone leaves it out");
  assert.equal(gated.entries.find((entry) => entry.id === "neon"), undefined);
  assert.equal(buildRecipes(gated, overlay).recipes.find((recipe) => recipe.id === "neon"), undefined);

  for (const [input, reason] of [
    [slot, /without this entry the sign-in gate would list it, through a record that takes one key in a header/],
    [unusable, /the sign-in gate alone would also leave it out: the catalog records its sign-in as mcp_oauth/]
  ]) {
    const closed = buildCatalog(input, overlay, { deny: [SYNTHETIC_DENY] });
    const closedRecipes = buildRecipes(closed, overlay);
    assert.equal(closed.entries.find((entry) => entry.id === "neon"), undefined, "neon is not listed");
    assert.equal(closedRecipes.recipes.find((recipe) => recipe.id === "neon"), undefined, "neon has no recipe");
    const absent = closed.absent.find((entry) => entry.id === "neon");
    assert.equal(absent.why, "deny");
    assert.equal(absent.detail, SYNTHETIC_DENY.reason);
    assert.match(absent.gate, reason);
  }
});

test("the sign-in gate: every listed http server that signs in has a record the CLI can complete; every server it refuses has none", () => {
  const slot = readSlot("current");
  const overlay = readOverlay();
  const endpoints = readVendorOAuth(overlay);
  const { entries, absent } = buildCatalog(slot, overlay, { deny: readDeny() });
  const rows = new Map(joinRegistry(slot.catalog, slot.registry).map((row) => [row.server.id, row]));
  const kinds = {};
  for (const entry of entries.filter((candidate) => candidate.transport === "http")) {
    const gate = signInGate(rows.get(entry.id), slot.catalog, endpoints);
    assert.equal(gate.reason, undefined, entry.id);
    kinds[entry.id] = gate.kind;
  }
  const bearerIds = [
    "apify", "assemblyai", "atlassian", "bannerbear", "baseten", "better-stack", "bland-ai", "brevo", "brex",
    "bright-data", "browserless", "buffer", "buildkite", "checkly", "circleci", "cloudflare", "cockroachdb-cloud",
    "context7-remote", "crisp", "cronitor", "diffbot", "digitalocean", "easypost", "firecrawl", "fireflies-api-key",
    "fivetran", "github-remote", "hcp-terraform", "honeycomb", "hugging-face", "incident-io", "jam-dev", "jina-ai",
    "kagi", "linear", "linkup", "mailchimp", "medusa", "meta-ads", "mistral-ai", "monday-com", "motherduck",
    "neon", "northflank", "notion", "orb", "oxylabs", "paddle", "parallel-search", "parallel-task", "perplexity",
    "planetscale", "posthog", "pulumi", "render", "resend", "retell-ai", "rootly", "sanity", "scraperapi",
    "semgrep", "serpapi", "spider-cloud", "storyblok", "stripe", "superhuman-docs", "teamwork-com", "telnyx",
    "ticktick", "tinybird", "typefully", "upstash", "uptimerobot", "vapi", "weights-and-biases", "wrike",
    "x-twitter", "xata", "you-com", "zapier"
  ];
  assert.deepEqual(kinds, { ...Object.fromEntries(bearerIds.map((id) => [id, "bearer"])), airtable: "oauth" });
  for (const entry of absent.filter((candidate) => candidate.why === "sign-in")) {
    assert.equal(signInGate(rows.get(entry.id), slot.catalog, endpoints).reason, entry.detail, entry.id);
  }

  // These records are now left out by the emit's public-client rule. Exercise the sign-in
  // gate directly on synthetic rows so its independent refusal checks do not become vacuous.
  const eligible = new Map(eligibleServers(slot.catalog).map((row) => [row.id, row]));
  const refused = {};
  for (const id of ["slack", "google-bigquery", "asana", "hubspot"]) {
    assert.equal(absent.find((entry) => entry.id === id)?.why, "left-out", id);
    const row = eligible.get(id);
    refused[id] = signInGate({ ...row, server: { id, transport: "http", auth: "oauth", url: row.provider.transport.url } }, slot.catalog, endpoints).reason;
  }
  assert.match(refused.slack, /takes scopes comma-separated/);
  assert.match(refused["google-bigquery"], /does not use PKCE, so it needs a client secret/);
  for (const id of ["asana", "hubspot"]) assert.match(refused[id], /Omega has no statement from its vendor/, id);

  // Close's multi-part key sibling now passes the gate, but does not override the emit.
  const close = eligible.get("close");
  const closeRow = { ...close, server: { id: "close", transport: "http", auth: "oauth", url: close.provider.transport.url } };
  assert.equal(absent.find((entry) => entry.id === "close")?.why, "left-out");
  assert.deepEqual(signInGate(closeRow, slot.catalog, endpoints), { kind: "bearer" });
  // Without that sibling, the OAuth-only record still refuses the CLI's loopback redirect.
  assert.match(signInGate(closeRow, { ...slot.catalog, providers: [close.provider] }, endpoints).reason, /refuse a loopback redirect URL/);
});

test("a stdio server and an http server that needs no sign-in pass the gate", () => {
  assert.deepEqual(signInGate({ server: { transport: "stdio" } }), {});
  assert.deepEqual(signInGate({ server: { transport: "http", auth: "none" } }), {});
});

test("readDeny refuses a malformed list", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "om6-deny-"));
  try {
    const file = path.join(dir, "registry-deny.json");
    const write = (servers, schema = DENY_SCHEMA) => writeFileSync(file, JSON.stringify({ schema, servers }), "utf8");
    const ok = { id: "neon", rule: "dynamic-registration-only", reason: "why", source: "https://mcp.neon.tech/.well-known/oauth-authorization-server", checked: "2026-10-22" };
    write([ok]);
    assert.deepEqual(readDeny(file), [ok]);
    write([ok], "other/v1");
    assert.throws(() => readDeny(file), /schema is other\/v1/);
    write([ok, ok]);
    assert.throws(() => readDeny(file), /listed twice/);
    write([{ ...ok, reason: " " }]);
    assert.throws(() => readDeny(file), /needs a reason/);
    write([{ ...ok, source: "http://x" }]);
    assert.throws(() => readDeny(file), /needs the https source/);
    write([{ ...ok, checked: "today" }]);
    assert.throws(() => readDeny(file), /checked must be the date/);
    write([{ ...ok, id: "Neon" }]);
    assert.throws(() => readDeny(file), /id is not/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the deny list applies to the current slot only: the golden slot generates without it", () => {
  const deny = [SYNTHETIC_DENY, { ...SYNTHETIC_DENY, id: "apify" }];
  assert.throws(() => generate({ slot: "golden", overlay: goldenOverlay(), deny }), /does not list neon, apify; delete those entries/);
  assert.doesNotThrow(() => generate({ slot: "golden", overlay: goldenOverlay() }));
});

test("leftOutDetail preserves the self-registration reader explanation", () => {
  const detail = leftOutDetail({
    rule: "oauth_client_self_registration_only",
    provider: { auth: { kind: "oauth2", oauth2: { registration: ["cimd", "dcr"] } } }
  });
  assert.match(detail, /the shared catalog/);
  assert.match(detail, /accepts only a client that registers itself with the server/);
  assert.match(detail, /`omega mcp login` signs in only with a client id you register with the vendor/);
  assert.doesNotMatch(detail, /oauth_client_self_registration_only/);
});

function assertPublicClientDetail(detail) {
  assert.match(detail, /shared catalog/);
  assert.match(detail, /does not prove|doesn't prove|has not proven|no proof/);
  assert.match(detail, /vendor/);
  assert.match(detail, /register/);
  assert.match(detail, /without (?:a )?(?:client )?secret/);
  assert.match(detail, /`omega mcp login`/);
  assert.match(detail, /sends no client secret|does not send (?:a )?client secret/);
  assert.doesNotMatch(detail, /accepts only a client that registers itself/);
  assert.doesNotMatch(detail, /oauth_public_client_not_proven/);
}

test("leftOutDetail gives the public-client rule its own reader explanation for preregistered OAuth", () => {
  const provider = { auth: { kind: "oauth2", oauth2: { registration: ["preregistered"] } } };
  const detail = leftOutDetail({ rule: "oauth_public_client_not_proven", provider });
  assertPublicClientDetail(detail);
  assert.notEqual(detail, leftOutDetail({
    rule: "oauth_client_self_registration_only",
    provider: { auth: { kind: "oauth2", oauth2: { registration: ["dcr"] } } }
  }));
});

test("leftOutDetail explains an unproven mcp_oauth client without an oauth2 block or a crash", () => {
  const entry = {
    rule: "oauth_public_client_not_proven",
    provider: { auth: { kind: "mcp_oauth" } }
  };
  let detail;
  assert.doesNotThrow(() => { detail = leftOutDetail(entry); });
  assertPublicClientDetail(detail);
});
