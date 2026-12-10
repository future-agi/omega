/**
 * MCP_SERVER_CATALOG generation: the catalog lists only servers OSS can sign in to;
 * of the 15 ids the catalog had before the shared catalog, those it still lists keep their place and
 * behaviour and the rest are absent, never the overlay's hard-coded entry; the bundle's public subset
 * is taken field for field; the behaviour lock and the publisher policy refuse a bundle that
 * would break them.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { BEHAVIOUR_FIELDS, NO_RECORD, behaviour, buildCatalog, withRequirements } from "./catalog.mjs";
import { readDeny } from "./connectable.mjs";
import { eligibleServers, joinRegistry } from "./eligibility.mjs";
import { readOverlay } from "./generate.mjs";
import { HERE, readSlot } from "./inputs.mjs";

const LEGACY = JSON.parse(readFileSync(path.join(HERE, "testdata", "legacy-2afe4a0cc.json"), "utf8"));
const LEGACY_IDS = LEGACY.mcpServerCatalog.map((entry) => entry.id);
const clone = (value) => JSON.parse(JSON.stringify(value));

test("the record of the old catalog holds the 15 ids the plan names", () => {
  assert.deepEqual(LEGACY_IDS, [
    "filesystem", "git", "memory", "fetch", "time", "everything", "github", "brave-search", "playwright", "context7",
    "github-remote", "linear", "notion", "sentry-remote", "stripe"
  ]);
});

/** The ids the current bundle (2026.11.16.2) lets the catalog list, in catalog order. */
const CURRENT_IDS = [
  "filesystem", "git", "memory", "fetch", "time", "everything", "github", "brave-search", "playwright", "context7",
  "github-remote", "linear", "notion", "stripe", "airtable", "apify", "assemblyai", "atlassian", "aws", "bannerbear", "baseten",
  "better-stack", "bland-ai", "brevo", "brex", "bright-data", "browserless", "buffer", "buildkite", "checkly", "circleci",
  "cloudflare", "cockroachdb-cloud", "context7-remote", "crisp", "cronitor", "diffbot", "digitalocean", "easypost", "firecrawl",
  "fireflies-api-key", "fivetran", "google-analytics-local", "hcp-terraform", "honeycomb", "hugging-face", "incident-io",
  "jam-dev", "jina-ai", "kagi", "klaviyo", "linkup", "mailchimp", "medusa", "meta-ads", "microsoft-azure", "mistral-ai", "monday-com", "motherduck",
  "neon", "northflank", "orb", "oxylabs", "paddle", "parallel-search", "parallel-task", "paypal", "perplexity", "planetscale", "posthog",
  "pulumi", "render", "resend", "retell-ai", "rootly", "sanity", "scraperapi", "semgrep", "serpapi", "spider-cloud", "square-local", "storyblok",
  "superhuman-docs", "teamwork-com", "telnyx", "ticktick", "tinybird", "todoist-local", "typefully", "upstash", "uptimerobot",
  "vapi", "weights-and-biases", "wrike", "x-twitter", "xata", "you-com", "zapier"
];
/** Kept ids the current emit leaves out: absent, never the overlay's hard-coded entry. */
const LEFT_OUT_KEPT = ["sentry-remote"];
/** The 2026-11-16 token sign-ins change only auth in the historical behaviour lock. */
const TOKEN_AUTH_KEPT = ["github-remote", "linear", "notion"];

test("a bundle with no records lists the overlay's local servers only: an overlay http server is never listed in its place", () => {
  const empty = clone(readSlot("current"));
  empty.catalog.apps = [];
  empty.catalog.providers = [];
  empty.registry.servers = [];
  const { entries, absent } = buildCatalog(empty, readOverlay());
  assert.deepEqual(entries, LEGACY.mcpServerCatalog.filter((entry) => entry.transport === "stdio"));
  assert.deepEqual(
    absent.map((entry) => `${entry.id}:${entry.why}`),
    ["github-remote:sign-in", "linear:sign-in", "notion:sign-in", "sentry-remote:sign-in", "stripe:sign-in"]
  );
  for (const entry of absent) assert.equal(entry.detail, NO_RECORD, entry.id);
});

test("current bundle 2026.11.16.2: the catalog lists only servers OSS can sign in to; kept ids keep their order and behaviour except the pinned token sign-ins", () => {
  const slot = readSlot("current");
  const overlay = readOverlay();
  const { entries, sources, absent } = buildCatalog(slot, overlay, { deny: readDeny() });
  assert.deepEqual(entries.map((entry) => entry.id), CURRENT_IDS);
  for (const legacy of LEGACY.mcpServerCatalog.filter((entry) => !LEFT_OUT_KEPT.includes(entry.id))) {
    const now = entries.find((entry) => entry.id === legacy.id);
    const expected = TOKEN_AUTH_KEPT.includes(legacy.id) ? { ...legacy, auth: "api_key" } : legacy;
    if (TOKEN_AUTH_KEPT.includes(legacy.id)) assert.equal(legacy.auth, "oauth", `${legacy.id}: the only historical change is oauth to api_key`);
    assert.deepEqual(behaviour(now), behaviour(expected), `behaviour of ${legacy.id}`);
    assert.deepEqual(behaviour(now), behaviour(overlay.servers.find((entry) => entry.id === legacy.id)), `current lock of ${legacy.id}`);
  }
  const bySource = Object.fromEntries(entries.map((entry, index) => [entry.id, sources[index]]));
  for (const id of ["github", "github-remote", "linear", "notion", "stripe", "airtable"]) assert.equal(bySource[id].from, "bundle", id);
  for (const { server, provider } of joinRegistry(slot.catalog, slot.registry)) {
    const listed = entries.find((entry) => entry.id === server.id);
    if (listed !== undefined) assert.deepEqual(listed, { ...server, description: withRequirements(server, provider) }, `${server.id} is the emit's entry field for field`);
  }
  assert.ok(sources.every((source) => source.publisher !== "community" && source.publisher !== "partner"), "no community or partner publisher");
  const why = Object.fromEntries(absent.map((entry) => [entry.id, entry.why]));
  assert.deepEqual(why, {
    amplitude: "left-out", asana: "left-out", ashby: "left-out", "atlassian-rovo-mcp": "left-out", attio: "left-out",
    box: "left-out", canva: "left-out", clickhouse: "left-out", clickup: "left-out", close: "left-out", deel: "left-out",
    dropbox: "left-out", fireflies: "left-out", "google-analytics": "left-out", "google-bigquery": "left-out",
    hubspot: "left-out", "incident-io-mcp": "left-out", "neon-mcp": "left-out", netlify: "left-out", "new-relic": "left-out",
    pipedrive: "left-out", postman: "left-out", prisma: "left-out", "sentry-remote": "left-out", slack: "left-out",
    square: "left-out", supabase: "left-out", thoughtspot: "left-out", todoist: "left-out", trello: "left-out",
    vanta: "left-out", wix: "left-out", zendesk: "left-out"
  });
  const github = entries.find((entry) => entry.id === "github");
  assert.equal(
    github.description,
    "Issues, pull requests and code in your repositories. Runs in Docker, so it needs Docker; pass GITHUB_PERSONAL_ACCESS_TOKEN in env.",
    "the kept github entry still says what its docker command needs"
  );
});

test("built-in ids the emit leaves out never fall back to the overlay; relisted Linear and Notion use the bundle's token entries", () => {
  const overlay = readOverlay();
  const slot = readSlot("current");
  for (const id of LEFT_OUT_KEPT) assert.ok(overlay.servers.some((server) => server.id === id), `the overlay still locks ${id} for when it comes back`);
  const { entries, sources, absent } = buildCatalog(slot, overlay, { deny: readDeny() });
  for (const id of LEFT_OUT_KEPT) {
    assert.equal(entries.find((entry) => entry.id === id), undefined, `${id} is not listed`);
    const entry = absent.find((candidate) => candidate.id === id);
    assert.equal(entry.why, "left-out", id);
    assert.equal(entry.rule, "oauth_client_self_registration_only", id);
    assert.match(entry.detail, /^the shared catalog leaves its server out of the open-source list: the sign-in it records for open-source use accepts only a client that registers itself/, id);
    assert.doesNotMatch(entry.detail, /oauth_client_self_registration_only|\/mcp\b/, `${id}: the reader's text names no rule id or provider id`);
  }
  assert.ok(sources.every((source, index) => source.from !== "overlay" || entries[index].transport === "stdio"), "no overlay http entry is listed");
  const hosts = entries.filter((entry) => entry.url !== undefined).map((entry) => new URL(entry.url).host);
  assert.ok(!hosts.includes("mcp.sentry.dev"), "mcp.sentry.dev");
  for (const [id, provider] of [["linear", "api-key"], ["notion", "mcp-token"]]) {
    const index = entries.findIndex((entry) => entry.id === id);
    const entry = entries[index];
    assert.equal(entry.auth, "api_key", id);
    assert.deepEqual(entry, slot.registry.servers.find((server) => server.id === id), `${id}: the bundle's entry field for field`);
    assert.deepEqual(sources[index], { from: "bundle", app: id, provider, publisher: "vendor" });
    assert.notEqual(entry.name, overlay.servers.find((server) => server.id === id).name, `${id}: not the overlay's hard-coded entry`);
    assert.equal(absent.find((candidate) => candidate.id === id), undefined, `${id} is relisted`);
  }
});

test("a stdio entry's description states what its command needs; nothing else changes the emit's text", () => {
  const stdio = { transport: "stdio", command: "docker", args: [], description: "Does things." };
  assert.equal(withRequirements(stdio, { transport: { env: { B_KEY: "b", A_KEY: "a" } } }), "Does things. Runs in Docker, so it needs Docker; pass A_KEY and B_KEY in env.");
  assert.equal(withRequirements({ ...stdio, description: "No stop" }, {}), "No stop. Runs in Docker, so it needs Docker.");
  assert.equal(withRequirements({ ...stdio, command: "npx" }, { transport: { env: { K: "k" } } }), "Does things. Pass K in env.");
  assert.equal(withRequirements({ ...stdio, command: "npx" }, { transport: {} }), "Does things.");
  assert.equal(withRequirements({ transport: "http", url: "https://x", description: "Hosted." }, { transport: { env: { K: "k" } } }), "Hosted.");
});

test("golden bundle: the servers the CLI can sign in to keep their order; the rest are absent with the reason their records give", () => {
  const slot = readSlot("golden");
  const { entries, sources, absent } = buildCatalog(slot, readOverlay());
  assert.deepEqual(entries.map((entry) => entry.id), [...LEGACY_IDS.filter((id) => LEGACY.mcpServerCatalog.find((entry) => entry.id === id).transport === "stdio"), "stripe", "close"]);
  const bySource = Object.fromEntries(entries.map((entry, index) => [entry.id, sources[index].from]));
  for (const id of ["github", "stripe", "close"]) assert.equal(bySource[id], "bundle", id);
  assert.equal(bySource.filesystem, "overlay");
  assert.deepEqual(absent.map((entry) => `${entry.id}:${entry.why}`), ["github-remote:sign-in", "linear:sign-in", "slack:sign-in", "notion:sign-in", "sentry-remote:sign-in"]);
  assert.match(absent.find((entry) => entry.id === "slack").detail, /does not use PKCE/);
  assert.equal(absent.find((entry) => entry.id === "notion").detail, NO_RECORD);
});

test("golden bundle: a bundle entry is the emit's entry field for field (a stdio description gains its needs)", () => {
  const slot = readSlot("golden");
  const { entries } = buildCatalog(slot, readOverlay());
  for (const { server, provider } of joinRegistry(slot.catalog, slot.registry)) {
    const listed = entries.find((entry) => entry.id === server.id);
    if (listed !== undefined) assert.deepEqual(listed, { ...server, description: withRequirements(server, provider) }, server.id);
  }
});

test("the behaviour lock refuses a bundle that would change a kept server", () => {
  const slot = clone(readSlot("current"));
  slot.registry.servers.find((server) => server.id === "stripe").url = "https://mcp.stripe.com/v2";
  slot.catalog.providers.find((provider) => provider.app === "stripe" && provider.id === "agent-key").transport.url = "https://mcp.stripe.com/v2";
  assert.throws(() => buildCatalog(slot, readOverlay(), { deny: readDeny() }), /bundle would change kept server stripe: url: "https:\/\/mcp\.stripe\.com" -> "https:\/\/mcp\.stripe\.com\/v2"/);
  for (const field of ["transport", "command", "args", "url", "auth", "hosted", "trusted"]) assert.ok(BEHAVIOUR_FIELDS.includes(field), field);
});

test("a community-published provider in the public subset is refused", () => {
  const slot = clone(readSlot("golden"));
  slot.catalog.providers.find((provider) => provider.id === "close-mcp").publisher = "community";
  assert.throws(() => buildCatalog(slot, readOverlay()), /server close \(close\/close-mcp\): publisher community is not allowed in the open catalog/);
});

test("an overlay server must name an allowed publisher and prove it", () => {
  const overlay = clone(readOverlay());
  overlay.servers[0].publisher = "community";
  assert.throws(() => buildCatalog(readSlot("current"), overlay), /overlay server filesystem: publisher "community" is not one of/);
  const unproven = clone(readOverlay());
  delete unproven.servers[1].publisherSource;
  assert.throws(() => buildCatalog(readSlot("current"), unproven), /overlay server git: needs an https publisherSource/);
});

test("every overlay server names an allowed publisher with an https source", () => {
  for (const server of readOverlay().servers) {
    assert.ok(["vendor", "reference", "futureagi"].includes(server.publisher), server.id);
    assert.match(server.publisherSource, /^https:\/\//, server.id);
  }
});

test("the emit and the bundle must agree on the set of OSS servers", () => {
  const slot = clone(readSlot("golden"));
  slot.registry.servers = slot.registry.servers.filter((server) => server.id !== "slack");
  assert.throws(() => joinRegistry(slot.catalog, slot.registry), /oss-registry\.json lists \[.*\], but the bundle's listed OSS servers are \[.*slack.*\]/);
});

test("eligibility follows the gateway's rules: ossId, default provider first, exclusions", () => {
  const slot = readSlot("golden");
  const eligible = eligibleServers(slot.catalog).map((entry) => `${entry.id}=${entry.app.id}/${entry.provider.id}`);
  assert.deepEqual(eligible, ["close=close/close-mcp", "github-remote=github/remote", "github=github/local", "linear=linear/linear-mcp", "slack=slack/slack-mcp", "stripe=stripe/stripe-mcp"]);
  const withoutOssId = clone(slot.catalog);
  delete withoutOssId.providers.find((provider) => provider.id === "local")["x-omega"];
  assert.ok(eligibleServers(withoutOssId).some((entry) => entry.id === "github-local"));
});

test("the open-data rule holds in the generated catalog: no client id, secret or price", () => {
  const { entries } = buildCatalog(readSlot("golden"), readOverlay());
  const text = JSON.stringify(entries);
  assert.doesNotMatch(text, /client_?id|client_?secret|clientSecret|price|usd/i);
});
