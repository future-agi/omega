/**
 * The OSS registry rules as the gateway states them: ids are computed before filtering;
 * self-registration-only OAuth is left out, then gated bundles require public-client proof.
 * The listed ids must equal the emit in set and order.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  OAUTH_SELF_REGISTRATION_ONLY,
  eligibleServers,
  joinRegistry,
  leftOutServers,
  listedServers,
  ossLeftOutReason
} from "./eligibility.mjs";
import * as eligibility from "./eligibility.mjs";
import { readSlot } from "./inputs.mjs";

const clone = (value) => JSON.parse(JSON.stringify(value));

const PUBLIC_CLIENT_RULE = "oauth_public_client_not_proven";
const REQUIRE_PUBLIC_CLIENT = { requirePublicClient: true };

/** The emit of bundle/current/oss-registry.json, 2026.11.16.2: 89 servers in emission order. */
const LISTED_16_2 = [
  "airtable", "apify", "assemblyai", "atlassian", "aws", "bannerbear", "baseten", "better-stack", "bland-ai", "brevo", "brex",
  "bright-data", "browserless", "buffer", "buildkite", "checkly", "circleci", "cloudflare", "cockroachdb-cloud",
  "context7-remote", "crisp", "cronitor", "diffbot", "digitalocean", "easypost", "firecrawl", "fireflies-api-key", "fivetran",
  "github-remote", "github", "google-analytics-local", "hcp-terraform", "honeycomb", "hugging-face", "incident-io", "jam-dev",
  "jina-ai", "kagi", "klaviyo", "linear", "linkup", "mailchimp", "medusa", "meta-ads", "microsoft-azure", "mistral-ai", "monday-com", "motherduck",
  "neon", "northflank", "notion", "orb", "oxylabs", "paddle", "parallel-search", "parallel-task", "paypal", "perplexity", "planetscale",
  "posthog", "pulumi", "render", "resend", "retell-ai", "rootly", "sanity", "scraperapi", "semgrep", "serpapi", "spider-cloud", "square-local",
  "storyblok", "stripe", "superhuman-docs", "teamwork-com", "telnyx", "ticktick", "tinybird", "todoist-local", "typefully",
  "upstash", "uptimerobot", "vapi", "weights-and-biases", "wrike", "x-twitter", "xata", "you-com", "zapier"
];

test("bundle 2026.11.16.2: the listed ids equal the emit in set and order (89 of 89)", () => {
  const slot = readSlot("current");
  assert.equal(slot.version, "2026.11.16.2");
  const listed = listedServers(slot.catalog).map((entry) => entry.id);
  const emitted = slot.registry.servers.map((server) => server.id);
  assert.deepEqual(listed, emitted);
  assert.deepEqual(listed, LISTED_16_2);
  assert.equal(joinRegistry(slot.catalog, slot.registry).length, 89);
});

test("the 33 servers left out of bundle 2026.11.16.2 keep their provider, registration and rule", () => {
  const leftOut = leftOutServers(readSlot("current").catalog).map(
    (entry) => `${entry.id}=${entry.app.id}/${entry.provider.id} [${(entry.provider.auth.oauth2?.registration ?? []).join(", ")}] ${entry.rule}`
  );
  const rule = OAUTH_SELF_REGISTRATION_ONLY;
  assert.deepEqual(leftOut, [
    `amplitude=amplitude/mcp [cimd, dcr] ${rule}`,
    `asana=asana/mcp [preregistered] ${PUBLIC_CLIENT_RULE}`,
    `ashby=ashby/mcp [dcr] ${rule}`,
    `atlassian-rovo-mcp=atlassian/rovo-mcp [cimd, dcr] ${rule}`,
    `attio=attio/mcp [dcr] ${rule}`,
    `box=box/mcp [preregistered] ${PUBLIC_CLIENT_RULE}`,
    `canva=canva/mcp [preregistered] ${PUBLIC_CLIENT_RULE}`,
    `clickhouse=clickhouse/mcp [dcr] ${rule}`,
    `clickup=clickup/mcp [dcr] ${rule}`,
    `close=close/mcp [preregistered, dcr] ${PUBLIC_CLIENT_RULE}`,
    `deel=deel/mcp [cimd, dcr] ${rule}`,
    `dropbox=dropbox/mcp [preregistered] ${PUBLIC_CLIENT_RULE}`,
    `fireflies=fireflies/mcp [cimd, dcr] ${rule}`,
    `google-analytics=google-analytics/mcp [preregistered] ${PUBLIC_CLIENT_RULE}`,
    `google-bigquery=google-bigquery/mcp [preregistered] ${PUBLIC_CLIENT_RULE}`,
    `hubspot=hubspot/mcp [preregistered] ${PUBLIC_CLIENT_RULE}`,
    `incident-io-mcp=incident-io/mcp [cimd, dcr] ${rule}`,
    `neon-mcp=neon/mcp [] ${PUBLIC_CLIENT_RULE}`,
    `netlify=netlify/mcp [dcr] ${rule}`,
    `new-relic=new-relic/mcp [dcr] ${rule}`,
    `pipedrive=pipedrive/mcp [cimd, dcr] ${rule}`,
    `postman=postman/mcp [cimd, dcr] ${rule}`,
    `prisma=prisma/mcp [dcr] ${rule}`,
    `sentry-remote=sentry/mcp [cimd, dcr] ${rule}`,
    `slack=slack/mcp [preregistered] ${PUBLIC_CLIENT_RULE}`,
    `square=square/mcp [dcr] ${rule}`,
    `supabase=supabase/mcp [preregistered, dcr] ${PUBLIC_CLIENT_RULE}`,
    `thoughtspot=thoughtspot/mcp [] ${PUBLIC_CLIENT_RULE}`,
    `todoist=todoist/mcp [cimd, dcr] ${rule}`,
    `trello=trello/mcp [cimd, dcr] ${rule}`,
    `vanta=vanta/mcp [dcr] ${rule}`,
    `wix=wix/mcp [] ${PUBLIC_CLIENT_RULE}`,
    `zendesk=zendesk/mcp [preregistered] ${PUBLIC_CLIENT_RULE}`
  ]);
  assert.equal(rule, "oauth_client_self_registration_only", "the gateway's manifest.ReasonOAuthSelfRegistrationOnly");
});

test("ids are assigned before the filter: no listed id moves, and a left-out id stays reserved", () => {
  const slot = readSlot("current");
  const eligible = eligibleServers(slot.catalog);
  const listed = listedServers(slot.catalog);
  const leftOut = leftOutServers(slot.catalog);
  const key = (entry) => `${entry.id}=${entry.app.id}/${entry.provider.id}`;
  assert.deepEqual(listed.map(key), eligible.filter((entry) => ossLeftOutReason(entry.provider, REQUIRE_PUBLIC_CLIENT) === "").map(key));
  assert.deepEqual([...listed, ...leftOut].map(key).sort(), eligible.map(key).sort());
  assert.equal(new Set([...listed, ...leftOut].map((entry) => entry.id)).size, eligible.length);

  // An app whose first OSS provider signs in only self-registering clients: the second keeps `<app>-<provider>`.
  const bundle = {
    apps: [{ id: "acme", defaultProvider: "mcp" }],
    providers: [
      { app: "acme", id: "mcp", kind: "vendor_mcp", transport: { kind: "http", url: "https://mcp.acme.example/mcp" }, auth: { kind: "oauth2", oauth2: { registration: ["dcr"] } } },
      { app: "acme", id: "pat", kind: "vendor_mcp", transport: { kind: "http", url: "https://mcp.acme.example/mcp" }, auth: { kind: "api_key" } }
    ]
  };
  assert.deepEqual(eligibleServers(bundle).map((entry) => entry.id), ["acme", "acme-pat"]);
  assert.deepEqual(listedServers(bundle).map((entry) => entry.id), ["acme-pat"]);
  assert.deepEqual(leftOutServers(bundle).map((entry) => entry.id), ["acme"]);
});

test("ossLeftOutReason, record by record, as eligibility.go states it", () => {
  const oauth2 = (registration) => ({ auth: { kind: "oauth2", oauth2: registration === undefined ? {} : { registration } } });
  assert.equal(ossLeftOutReason(oauth2(["dcr"])), OAUTH_SELF_REGISTRATION_ONLY);
  assert.equal(ossLeftOutReason(oauth2(["cimd"])), OAUTH_SELF_REGISTRATION_ONLY);
  assert.equal(ossLeftOutReason(oauth2(["cimd", "dcr"])), OAUTH_SELF_REGISTRATION_ONLY);
  assert.equal(ossLeftOutReason(oauth2(["preregistered", "dcr"])), "", "a pre-registered client is named");
  assert.equal(ossLeftOutReason(oauth2(["preregistered"])), "");
  assert.equal(ossLeftOutReason(oauth2([])), "", "an empty registration is not a self-registration-only record");
  assert.equal(ossLeftOutReason(oauth2(undefined)), "", "no registration declared");
  assert.equal(ossLeftOutReason({ auth: { kind: "oauth2" } }), "", "no oauth2 block");
  assert.equal(ossLeftOutReason({ auth: { kind: "mcp_oauth", oauth2: { registration: ["dcr"] } } }), "", "only auth.kind oauth2 counts");
  assert.equal(ossLeftOutReason({ auth: { kind: "api_key" } }), "");
});

test("the emit must list exactly the listed servers: a left-out server in the emit is refused", () => {
  const slot = clone(readSlot("current"));
  assert.ok(leftOutServers(slot.catalog).some((entry) => entry.id === "sentry-remote"));
  const sentry = registryForIds(slot.catalog, ["sentry-remote"]).servers[0];
  slot.registry.servers.splice(slot.registry.servers.findIndex((server) => server.id === "stripe"), 0, sentry);
  const emitted = [...LISTED_16_2];
  emitted.splice(emitted.indexOf("stripe"), 0, "sentry-remote");
  assert.throws(() => joinRegistry(slot.catalog, slot.registry), {
    message: `oss-registry.json lists [${emitted.join(", ")}], but the bundle's listed OSS servers are [${LISTED_16_2.join(", ")}]`
  });
});
const LEGACY_SYNTHETIC_IDS = ["acme", "acme-proven", "acme-unsupported", "acme-mcp-oauth", "acme-pat", "acme-local"];
const GATED_SYNTHETIC_IDS = ["acme-proven", "acme-pat", "acme-local"];

function publicClientBundle(version) {
  const oauth2 = () => ({ kind: "oauth2", oauth2: { registration: ["preregistered"] } });
  const http = (id, auth, extra = {}) => ({
    app: "acme", id, kind: "vendor_mcp", transport: { kind: "http", url: `https://mcp.acme.example/${id}` },
    trusted: false, hosted: true, auth, ...extra
  });
  return {
    version,
    apps: [{ id: "acme", defaultProvider: "mcp" }],
    providers: [
      http("mcp", oauth2()),
      http("proven", oauth2(), { "x-omega": { publicClient: { supported: true } } }),
      http("unsupported", oauth2(), { "x-omega": { publicClient: { supported: false } } }),
      http("mcp-oauth", { kind: "mcp_oauth" }),
      http("pat", { kind: "api_key" }),
      { ...http("local", { kind: "none" }), kind: "vendor_local", transport: { kind: "stdio", command: "acme-mcp", args: [] }, hosted: false },
      http("self-registration", { kind: "oauth2", oauth2: { registration: ["cimd", "dcr"] } })
    ]
  };
}

// Build emits from fixed expected ids, never from listedServers (the behavior under test).
function registryForIds(bundle, ids) {
  const entries = new Map(eligibleServers(bundle).map((entry) => [entry.id, entry]));
  return {
    servers: ids.map((id) => {
      const { provider } = entries.get(id);
      const transport = provider.transport;
      return {
        id, name: id, description: "synthetic provider", transport: transport.kind,
        ...(transport.kind === "http"
          ? { url: transport.url, auth: provider.auth.kind === "api_key" ? "api_key" : "oauth" }
          : { command: transport.command, args: transport.args }),
        trusted: provider.trusted, hosted: provider.hosted, tags: []
      };
    })
  };
}

test("without the rules the rule-free join disagrees with the emit: a synthetic fixture preserves the old diagnostic", () => {
  const bundle = publicClientBundle("2026.10.22.2");
  const registry = registryForIds(bundle, GATED_SYNTHETIC_IDS);
  const eligible = eligibleServers(bundle).map((entry) => entry.id);
  assert.deepEqual(eligible, [...LEGACY_SYNTHETIC_IDS, "acme-self-registration"]);
  // The old join compared the emit with every eligible server, before applying either rule.
  const old = `oss-registry.json lists [${registry.servers.map((server) => server.id).join(", ")}], but the bundle's OSS servers are [${eligible.join(", ")}]`;
  assert.equal(
    old,
    "oss-registry.json lists [acme-proven, acme-pat, acme-local], " +
      "but the bundle's OSS servers are [acme, acme-proven, acme-unsupported, acme-mcp-oauth, acme-pat, acme-local, acme-self-registration]"
  );
  assert.throws(() => joinRegistry(bundle, registryForIds(bundle, eligible)), {
    message: "oss-registry.json lists [acme, acme-proven, acme-unsupported, acme-mcp-oauth, acme-pat, acme-local, acme-self-registration], " +
      "but the bundle's listed OSS servers are [acme-proven, acme-pat, acme-local]"
  });
});

test("the public-client rule exports the first bundle generation that emits under it", () => {
  // A namespace import lets the frozen implementation load so its other tests still run.
  assert.equal(eligibility.PUBLIC_CLIENT_RULE_SINCE, "2026.10.22.2");
});

test("bundle 2026.10.22.2: OAuth needs public-client proof, while api_key and vendor_local stdio stay listed", () => {
  const bundle = publicClientBundle("2026.10.22.2");
  assert.deepEqual(listedServers(bundle).map((entry) => entry.id), GATED_SYNTHETIC_IDS);
  assert.deepEqual(leftOutServers(bundle).map((entry) => [entry.id, entry.rule]), [
    ["acme", PUBLIC_CLIENT_RULE],
    ["acme-unsupported", PUBLIC_CLIENT_RULE],
    ["acme-mcp-oauth", PUBLIC_CLIENT_RULE],
    ["acme-self-registration", OAUTH_SELF_REGISTRATION_ONLY]
  ]);
});

test("the public-client filter reserves the first id and preserves every eligible app/provider association", () => {
  const bundle = publicClientBundle("2026.10.22.2");
  const eligible = eligibleServers(bundle);
  const listed = listedServers(bundle);
  const leftOut = leftOutServers(bundle);
  assert.equal(leftOut.find((entry) => entry.id === "acme")?.provider.id, "mcp");
  assert.equal(listed.find((entry) => entry.provider.id === "proven")?.id, "acme-proven");
  assert.equal(new Set([...listed, ...leftOut].map((entry) => entry.id)).size, eligible.length);
  const key = (entry) => `${entry.id}=${entry.app.id}/${entry.provider.id}`;
  assert.deepEqual([...listed, ...leftOut].map(key).sort(), eligible.map(key).sort());
  for (const entry of [...listed, ...leftOut]) {
    const original = eligible.find((candidate) => candidate.id === entry.id);
    assert.equal(entry.app, original.app);
    assert.equal(entry.provider, original.provider);
  }
});

test("the same synthetic providers at 2026.10.22.1 follow only the self-registration rule", () => {
  const bundle = publicClientBundle("2026.10.22.1");
  assert.deepEqual(listedServers(bundle).map((entry) => entry.id), LEGACY_SYNTHETIC_IDS);
  assert.deepEqual(leftOutServers(bundle).map((entry) => [entry.id, entry.rule]), [
    ["acme-self-registration", OAUTH_SELF_REGISTRATION_ONLY]
  ]);
});

test("direct ossLeftOutReason calls retain rule 1 unless the public-client option is enabled", () => {
  for (const provider of publicClientBundle("2026.10.22.2").providers) {
    const expected = provider.id === "self-registration" ? OAUTH_SELF_REGISTRATION_ONLY : "";
    assert.equal(ossLeftOutReason(provider), expected, provider.id);
    assert.equal(ossLeftOutReason(provider, {}), expected, provider.id);
    assert.equal(ossLeftOutReason(provider, { requirePublicClient: false }), expected, provider.id);
  }
});

test("the explicit public-client option accepts exactly supported true for both OAuth kinds", () => {
  const proofs = [undefined, null, {}, { supported: false }, { supported: "true" }, { supported: 1 }, { supported: null }, { supported: true }];
  for (const kind of ["oauth2", "mcp_oauth"]) {
    for (const publicClient of proofs) {
      const provider = {
        auth: { kind, ...(kind === "oauth2" ? { oauth2: { registration: ["preregistered"] } } : {}) },
        ...(publicClient === undefined ? {} : { "x-omega": { publicClient } })
      };
      assert.equal(
        ossLeftOutReason(provider, REQUIRE_PUBLIC_CLIENT),
        publicClient?.supported === true ? "" : PUBLIC_CLIENT_RULE,
        `${kind}: ${JSON.stringify(publicClient)}`
      );
    }
  }
});

test("OAuth records with absent or empty registration still need public-client proof when enabled", () => {
  for (const oauth2 of [undefined, {}, { registration: [] }]) {
    const provider = { auth: { kind: "oauth2", ...(oauth2 === undefined ? {} : { oauth2 }) } };
    assert.equal(ossLeftOutReason(provider, REQUIRE_PUBLIC_CLIENT), PUBLIC_CLIENT_RULE);
  }
});

test("self-registration takes precedence over public-client proof at the gated generation", () => {
  for (const supported of [undefined, false, true]) {
    const bundle = publicClientBundle("2026.10.22.2");
    const provider = bundle.providers.find((candidate) => candidate.id === "self-registration");
    if (supported !== undefined) provider["x-omega"] = { publicClient: { supported } };
    assert.equal(ossLeftOutReason(provider, REQUIRE_PUBLIC_CLIENT), OAUTH_SELF_REGISTRATION_ONLY);
    assert.equal(leftOutServers(bundle).find((entry) => entry.provider === provider)?.rule, OAUTH_SELF_REGISTRATION_ONLY);
  }
});

test("inherited public-client fields do not prove a public client", () => {
  const auth = { kind: "oauth2", oauth2: { registration: ["preregistered"] } };
  const providers = [
    Object.assign(Object.create({ "x-omega": { publicClient: { supported: true } } }), { auth }),
    { auth, "x-omega": Object.create({ publicClient: { supported: true } }) },
    { auth, "x-omega": { publicClient: Object.create({ supported: true }) } }
  ];
  for (const provider of providers) assert.equal(ossLeftOutReason(provider, REQUIRE_PUBLIC_CLIENT), PUBLIC_CLIENT_RULE);
});

test("bundle versions are compared numerically by year, month, day and generation", () => {
  const cases = [
    ["2025.12.31.999", false], ["2026.09.30.999", false], ["2026.10.21.999", false],
    ["2026.10.22.0", false], ["2026.10.22.1", false], ["2026.10.22.2", true],
    ["2026.10.22.10", true], ["2026.10.22.100", true], ["2026.10.23.0", true],
    ["2026.11.01.0", true], ["2027.01.01.0", true]
  ];
  for (const [version, gated] of cases) {
    const bundle = publicClientBundle(version);
    assert.deepEqual(listedServers(bundle).map((entry) => entry.id), gated ? GATED_SYNTHETIC_IDS : LEGACY_SYNTHETIC_IDS, version);
    assert.equal(leftOutServers(bundle).filter((entry) => entry.rule === PUBLIC_CLIENT_RULE).length, gated ? 3 : 0, version);
  }
});

test("joinRegistry accepts an emit equal to the gated list in set and order", () => {
  const bundle = publicClientBundle("2026.10.22.2");
  const registry = registryForIds(bundle, GATED_SYNTHETIC_IDS);
  const joined = joinRegistry(bundle, registry);
  assert.deepEqual(joined.map((row) => row.server), registry.servers);
  assert.deepEqual(joined.map((row) => row.provider.id), ["proven", "pat", "local"]);
});

test("joinRegistry refuses a pre-gate emit for a gated bundle", () => {
  const bundle = publicClientBundle("2026.10.22.2");
  assert.throws(() => joinRegistry(bundle, registryForIds(bundle, LEGACY_SYNTHETIC_IDS)), /bundle's listed OSS servers/);
});

test("joinRegistry keeps the old emit before the gate and refuses a prematurely filtered emit", () => {
  const bundle = publicClientBundle("2026.10.22.1");
  const registry = registryForIds(bundle, LEGACY_SYNTHETIC_IDS);
  assert.deepEqual(joinRegistry(bundle, registry).map((row) => row.server), registry.servers);
  assert.throws(() => joinRegistry(bundle, registryForIds(bundle, GATED_SYNTHETIC_IDS)), /bundle's listed OSS servers/);
});

test("joinRegistry refuses missing, added or reordered ids in either generation", () => {
  for (const [version, ids] of [["2026.10.22.1", LEGACY_SYNTHETIC_IDS], ["2026.10.22.2", GATED_SYNTHETIC_IDS]]) {
    const bundle = publicClientBundle(version);
    for (const changed of [ids.slice(1), [...ids, "acme-self-registration"], [...ids].reverse()]) {
      assert.throws(() => joinRegistry(bundle, registryForIds(bundle, changed)), /bundle's listed OSS servers/, version);
    }
  }
});

for (const caller of [listedServers, leftOutServers, joinRegistry]) {
  test(`${caller.name} rejects malformed supplied bundle versions, even with no eligible servers`, () => {
    const malformed = [
      "", "2026.10.22", "2026.10.22.2.1", "2026.10.22.x", "2026-10-22-2", "v2026.10.22.2",
      "2026.10.22.-1", "2026.10.22.2beta", " 2026.10.22.2", "2026.10.22.2\n", null, false, 202610222, {}, []
    ];
    for (const version of malformed) {
      for (const bundle of [publicClientBundle(version), { version, apps: [], providers: [] }]) {
        assert.throws(() => caller(bundle, { servers: [] }), /version/i, `${caller.name}: ${JSON.stringify(version)}`);
      }
    }
  });
}

test("the pinned current slot joins exactly under both rules, gated (2026.11.16.2)", () => {
  const slot = readSlot("current");
  assert.equal(slot.version, "2026.11.16.2");
  assert.equal(slot.catalog.version, "2026.11.16.2");
  const eligible = eligibleServers(slot.catalog);
  const gated = eligible.filter((entry) => ossLeftOutReason(entry.provider, REQUIRE_PUBLIC_CLIENT) === "");
  assert.deepEqual(listedServers(slot.catalog), gated);
  assert.deepEqual(gated.map((entry) => entry.id), slot.registry.servers.map((server) => server.id));
  assert.deepEqual(joinRegistry(slot.catalog, slot.registry).map((row) => row.server), slot.registry.servers);
  assert.notDeepEqual(gated, eligible.filter((entry) => ossLeftOutReason(entry.provider) === ""), "rule 1 alone must not admit the current emit");
  assert.deepEqual(new Set(leftOutServers(slot.catalog).map((entry) => entry.rule)), new Set([OAUTH_SELF_REGISTRATION_ONLY, PUBLIC_CLIENT_RULE]));
});

for (const [name, version] of [["golden", "2026.10.20.0"]]) {
  test(`the pinned ${name} slot still joins exactly under rule 1 (${version})`, () => {
    const slot = readSlot(name);
    assert.equal(slot.version, version);
    assert.equal(slot.catalog.version, version);
    const legacy = eligibleServers(slot.catalog).filter((entry) => ossLeftOutReason(entry.provider) === "");
    assert.deepEqual(listedServers(slot.catalog), legacy);
    assert.deepEqual(legacy.map((entry) => entry.id), slot.registry.servers.map((server) => server.id));
    assert.deepEqual(joinRegistry(slot.catalog, slot.registry).map((row) => row.server), slot.registry.servers);
    assert.ok(leftOutServers(slot.catalog).every((entry) => entry.rule === OAUTH_SELF_REGISTRATION_ONLY));
  });
}
