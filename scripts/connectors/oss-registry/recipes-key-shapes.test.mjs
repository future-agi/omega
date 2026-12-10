import assert from "node:assert/strict";
import { test } from "node:test";
import { signInGate, withheldServers } from "./connectable.mjs";
import { buildRecipes, bundleRecipe } from "./recipes.mjs";
import { chooseSignIn, recordUse } from "./server-records.mjs";
import { renderRecipesModule } from "./render.mjs";

// Entirely synthetic records: no current bundle, overlay, credential store or network reads.
const URL_MCP = "https://mcp.key-shapes.example/mcp";
const ENV_NAME = "KEY_SHAPES_API_KEY";
const EMPTY_OVERLAY = { recipes: [], withdrawn: [], recipeExclusions: [], oauthEndpoints: [] };
const ENDPOINTS = new Map();
const part = (extra = {}) => ({ in: "header", name: "x-api-key", secret: true, label: "API key", help: "A synthetic API key.", ...extra });

function fixture(parts) {
  const app = { id: "key-shapes", name: "Key shapes", defaultProvider: "mcp" };
  const provider = {
    app: app.id, id: "mcp", kind: "vendor_mcp", publisher: "vendor",
    transport: { kind: "http", url: URL_MCP }, hosted: true, trusted: false,
    lifecycle: { status: "active" }, auth: { kind: "api_key", credentialParts: structuredClone(parts) }
  };
  const server = {
    id: app.id, name: app.name, description: "Synthetic key-shape connector.",
    transport: "http", url: URL_MCP, trusted: false, auth: "api_key", hosted: true, tags: ["developer"]
  };
  return { row: { app, provider, server }, bundle: { apps: [app], providers: [provider] } };
}

function catalogFor({ row, bundle }, gated = false) {
  const absent = gated ? [...withheldServers([row], bundle, ENDPOINTS).values()] : [];
  return {
    entries: absent.length === 0 ? [row.server] : [],
    sources: absent.length === 0 ? [{ publisher: "vendor" }] : [],
    joined: [row], bundle, absent
  };
}

function expectedRecipe(extra = {}) {
  return {
    id: "key-shapes", label: "Key shapes", category: "dev", summary: "Synthetic key-shape connector.",
    auth: "api_key", requiresEnv: [ENV_NAME], setupNote: "a synthetic API key.",
    server: { url: URL_MCP, authTokenEnv: ENV_NAME, ...extra }, publisher: "vendor"
  };
}

const SHAPES = [
  { label: "raw alternate header", credential: part(), server: { authHeader: "x-api-key" } },
  { label: "explicit empty prefix", credential: part({ name: "X-Api-Key", prefix: "" }), server: { authHeader: "X-Api-Key" } },
  { label: "mixed-case header", credential: part({ name: "X-Goog-Api-Key" }), server: { authHeader: "X-Goog-Api-Key" } },
  { label: "private token header", credential: part({ name: "PRIVATE-TOKEN" }), server: { authHeader: "PRIVATE-TOKEN" } },
  { label: "composite value in one declared header", credential: part({ name: "cloudinary-url" }), server: { authHeader: "cloudinary-url" } },
  { label: "arbitrary prefixed header", credential: part({ name: "X-Workspace-Access", prefix: "Key " }), server: { authHeader: "X-Workspace-Access", authPrefix: "Key " } },
  { label: "raw Authorization", credential: part({ name: "Authorization" }), server: { authHeader: "Authorization" } },
  ...["Key ", "Apikey ", "Basic "].map((prefix) => ({
    label: `Authorization ${prefix.trim()}`, credential: part({ name: "Authorization", prefix }),
    server: { authHeader: "Authorization", authPrefix: prefix }
  }))
];

for (const shape of SHAPES) {
  test(`single header: ${shape.label} derives the exact recipe metadata`, () => {
    const f = fixture([shape.credential]);
    assert.deepEqual(bundleRecipe(f.row, f.bundle, ENDPOINTS), expectedRecipe(shape.server));
    assert.deepEqual(buildRecipes(catalogFor(f), EMPTY_OVERLAY), {
      recipes: [expectedRecipe(shape.server)], skipped: [], withdrawn: []
    });
    // Omitted and empty input prefixes both stay absent in generated output.
    if (!shape.credential.prefix) {
      assert.equal(Object.hasOwn(bundleRecipe(f.row, f.bundle, ENDPOINTS).server, "authPrefix"), false);
    }
  });

  test(`single header: ${shape.label} passes the record and catalog sign-in gates`, () => {
    const f = fixture([shape.credential]);
    const use = recordUse(f.row.server.id, URL_MCP, f.row.provider, ENDPOINTS);
    assert.equal(use.reason, undefined);
    assert.ok(use.kind, "the record is usable without requiring an internal kind rename");
    const chosen = chooseSignIn(f.row.server.id, URL_MCP, [f.row.provider], undefined, ENDPOINTS);
    assert.equal(chosen.reason, undefined);
    assert.equal(chosen.provider, f.row.provider);
    assert.deepEqual(signInGate(f.row, f.bundle, ENDPOINTS), { kind: use.kind });
    assert.equal(withheldServers([f.row], f.bundle, ENDPOINTS).size, 0);
    assert.deepEqual(buildRecipes(catalogFor(f, true), EMPTY_OVERLAY).recipes, [expectedRecipe(shape.server)]);
  });
}

test("Authorization plus Bearer preserves the entire legacy recipe byte for byte", () => {
  const f = fixture([part({ name: "Authorization", prefix: "Bearer " })]);
  // Independent legacy object, including property order and the absence of the new fields.
  const legacy = {
    id: "key-shapes",
    label: "Key shapes",
    category: "dev",
    summary: "Synthetic key-shape connector.",
    auth: "api_key",
    requiresEnv: ["KEY_SHAPES_API_KEY"],
    setupNote: "a synthetic API key.",
    server: { url: "https://mcp.key-shapes.example/mcp", authTokenEnv: "KEY_SHAPES_API_KEY" },
    publisher: "vendor"
  };
  const recipe = bundleRecipe(f.row, f.bundle, ENDPOINTS);
  assert.equal(JSON.stringify(recipe, null, 2) + "\n", JSON.stringify(legacy, null, 2) + "\n");
  assert.deepEqual(buildRecipes(catalogFor(f, true), EMPTY_OVERLAY).recipes, [legacy]);
  assert.equal(Object.hasOwn(recipe.server, "authHeader"), false);
  assert.equal(Object.hasOwn(recipe.server, "authPrefix"), false);
});

test("an overlay recipe retains its chosen environment name with a named-header record", () => {
  const f = fixture([part({ name: "Authorization", prefix: "Basic " })]);
  const overlay = {
    ...EMPTY_OVERLAY,
    recipes: [{
      from: "key-shapes", id: "shape-tools", label: "Shape tools", category: "dev",
      summary: "Synthetic tools.", auth: "api_key", authTokenEnv: "SYNTHETIC_PREENCODED_CREDENTIAL"
    }]
  };
  assert.deepEqual(buildRecipes(catalogFor(f, true), overlay), {
    recipes: [{
      id: "shape-tools", label: "Shape tools", category: "dev", summary: "Synthetic tools.",
      auth: "api_key", requiresEnv: ["SYNTHETIC_PREENCODED_CREDENTIAL"], setupNote: "a synthetic API key.",
      server: { url: URL_MCP, authTokenEnv: "SYNTHETIC_PREENCODED_CREDENTIAL", authHeader: "Authorization", authPrefix: "Basic " },
      publisher: "vendor"
    }],
    skipped: [], withdrawn: []
  });
});

test("a usable same-URL named-header sibling can satisfy the sign-in gate", () => {
  const f = fixture([part({ in: "path", name: "apiKey" })]);
  f.bundle.providers.push({
    ...f.row.provider, id: "header-key", "x-omega": { oss: "exclude" },
    auth: { kind: "api_key", credentialParts: [part({ name: "X-Workspace-Access", prefix: "Key " })] }
  });
  assert.equal(signInGate(f.row, f.bundle, ENDPOINTS).reason, undefined);
  assert.deepEqual(bundleRecipe(f.row, f.bundle, ENDPOINTS), expectedRecipe({ authHeader: "X-Workspace-Access", authPrefix: "Key " }));
});

const MULTIPART = [
  { parts: [part({ name: "X-SF-TOKEN" }), part({ name: "X-SF-REALM", secret: false, value: "us1" })], server: { authHeader: "X-SF-TOKEN", headers: { "X-SF-REALM": "us1" }, nonSecretHeaders: ["X-SF-REALM"] } },
  { parts: [part({ name: "Close-API-Key" }), part({ name: "Close-Scope", secret: false, value: "mcp.read" })], server: { authHeader: "Close-API-Key", headers: { "Close-Scope": "mcp.read" }, nonSecretHeaders: ["Close-Scope"] } },
  ...["x-axiom-org-id", "x-workspace-slug"].map((name) => ({
    parts: [part({ name: "Authorization", prefix: "Bearer " }), part({ name, secret: false, label: "Workspace", help: "Routing setting." })],
    server: {}, settingsHeaders: [{ name, label: "Workspace", help: "Routing setting." }]
  })),
  {
    parts: [part({ name: "X-Org", secret: false, label: "Organization", prefix: "Org " }), part(), part({ name: "X-Realm", secret: false, label: "Realm" })],
    server: { authHeader: "x-api-key" },
    settingsHeaders: [
      { name: "X-Org", label: "Organization", help: "A synthetic API key.", prefix: "Org " },
      { name: "X-Realm", label: "Realm", help: "A synthetic API key." }
    ]
  }
];
for (const shape of MULTIPART) {
  test(`one secret plus setting headers: ${shape.parts.map((p) => p.name).join(", ")}`, () => {
    const f = fixture(shape.parts);
    const expected = { ...expectedRecipe(shape.server), ...(shape.settingsHeaders ? { settingsHeaders: shape.settingsHeaders } : {}) };
    assert.deepEqual(bundleRecipe(f.row, f.bundle, ENDPOINTS), expected);
    assert.equal(signInGate(f.row, f.bundle, ENDPOINTS).reason, undefined);
    assert.deepEqual(buildRecipes(catalogFor(f, true), EMPTY_OVERLAY), { recipes: [expected], skipped: [], withdrawn: [] });
    assert.deepEqual(expected.requiresEnv, [ENV_NAME]);
  });
}
for (const name of ["browserbaseApiKey", "tavilyApiKey"]) {
  test(`query ${name} generates only placement metadata and an env reference`, () => {
    const f = fixture([part({ in: "query", name, value: "synthetic-query-value-never-generated" })]);
    const expected = expectedRecipe({ authQueryParam: name });
    assert.deepEqual(bundleRecipe(f.row, f.bundle, ENDPOINTS), expected);
    assert.deepEqual(buildRecipes(catalogFor(f, true), EMPTY_OVERLAY), { recipes: [expected], skipped: [], withdrawn: [] });
    assert.equal(JSON.stringify(expected).includes("synthetic-query-value-never-generated"), false);
  });
}

test("the TypeScript renderer preserves header, query and settings metadata", () => {
  const recipes = [
    ...SHAPES.map((shape) => expectedRecipe(shape.server)),
    ...MULTIPART.map((shape) => ({ ...expectedRecipe(shape.server), ...(shape.settingsHeaders ? { settingsHeaders: shape.settingsHeaders } : {}) })),
    expectedRecipe({ authQueryParam: "browserbaseApiKey" })
  ];
  for (const recipe of recipes) {
    const rendered = renderRecipesModule({ version: "synthetic", sha256: "0".repeat(64) }, [recipe], [], []);
    for (const field of ["authHeader", "authPrefix", "authQueryParam"]) {
      if (recipe.server[field] !== undefined) assert.ok(rendered.includes(`${field}: ${JSON.stringify(recipe.server[field])}`), `preserves ${field}`);
    }
    if (recipe.settingsHeaders) {
      assert.ok(rendered.includes("settingsHeaders:"));
      for (const setting of recipe.settingsHeaders) assert.ok(rendered.includes(`name: ${JSON.stringify(setting.name)}`));
    }
    if (recipe.server.nonSecretHeaders) {
      assert.ok(rendered.includes("nonSecretHeaders:"));
      for (const name of recipe.server.nonSecretHeaders) assert.ok(rendered.includes(JSON.stringify(name)));
    }
    if (recipe.server.headers) {
      assert.ok(rendered.includes("headers:"));
      for (const value of Object.values(recipe.server.headers)) assert.ok(rendered.includes(JSON.stringify(value)));
    }
  }
});

const REFUSED = [
  { label: "two secret header parts", parts: [part(), part({ name: "X-Second-Key" })], placements: ["header x-api-key", "header X-Second-Key"] },
  { label: "three setting headers", parts: [part(), ...["X-A", "X-B", "X-C"].map((name) => part({ name, secret: false }))], placements: ["header X-C"] },
  { label: "case-insensitive header collision", parts: [part(), part({ name: "X-API-KEY", secret: false })], placements: ["header X-API-KEY"] },
  { label: "setting Authorization header", parts: [part(), part({ name: "Authorization", secret: false })], placements: ["header Authorization"] },
  { label: "setting transport header", parts: [part(), part({ name: "Host", secret: false })], placements: ["header Host"] },
  { label: "setting query parameter", parts: [part(), part({ in: "query", name: "workspace", secret: false })], placements: ["query workspace"] },
  { label: "invalid setting constant", parts: [part(), part({ name: "X-Scope", secret: false, value: "read\r\nwrite" })], placements: ["header X-Scope"] },
  { label: "query prefix", parts: [part({ in: "query", name: "apiKey", prefix: "Key " })], placements: ["query apiKey"] },
  { label: "invalid query name", parts: [part({ in: "query", name: "key&other" })], placements: ["query key&other"] },
  { label: "URL-variable key", parts: [part({ in: "path", name: "apiKey" })], placements: ["path apiKey"] },
  { label: "non-secret header", parts: [part({ secret: false })], placements: ["header x-api-key"] },
  { label: "transport-owned Accept header", parts: [part({ name: "Accept" })], placements: ["header Accept"] },
  { label: "transport-owned Content-Type header", parts: [part({ name: "Content-Type" })], placements: ["header Content-Type"] },
  { label: "no credential parts", parts: [], placements: ["no credential part"] }
];

for (const shape of REFUSED) {
  test(`${shape.label} remains refused with its credential-placement reason`, () => {
    const f = fixture(shape.parts);
    const use = recordUse(f.row.server.id, URL_MCP, f.row.provider, ENDPOINTS);
    assert.equal(use.kind, undefined);
    assert.equal(typeof use.reason, "string");
    assert.match(use.reason, /its API-key sign-in takes its credential as/);
    for (const placement of shape.placements) assert.ok(use.reason.includes(placement), `reason names ${placement}`);
    assert.deepEqual(signInGate(f.row, f.bundle, ENDPOINTS), { reason: use.reason });
    assert.deepEqual(bundleRecipe(f.row, f.bundle, ENDPOINTS), { skip: use.reason });
    assert.deepEqual(buildRecipes(catalogFor(f), EMPTY_OVERLAY), {
      recipes: [], skipped: [{ id: "key-shapes", reason: use.reason }], withdrawn: []
    });
    const catalog = catalogFor(f, true);
    assert.equal(catalog.entries.length, 0);
    assert.equal(catalog.absent[0].why, "sign-in");
    assert.equal(catalog.absent[0].detail, use.reason);
    const overlay = {
      ...EMPTY_OVERLAY,
      recipes: [{ from: "key-shapes", id: "shape-tools", label: "Shape tools", category: "dev", summary: "Synthetic tools.", auth: "api_key" }]
    };
    assert.deepEqual(buildRecipes(catalog, overlay), {
      recipes: [], skipped: [], withdrawn: [{ id: "shape-tools", label: "Shape tools", reason: "sign-in", detail: use.reason }]
    });
  });
}

test("the deny-list explanation describes one key in a header, not only a bearer key", () => {
  for (const credential of [part(), part({ name: "Authorization", prefix: "Bearer " })]) {
    const f = fixture([credential]);
    const deny = [{ id: "key-shapes", rule: "synthetic_deny", reason: "synthetic policy reason" }];
    const withheld = withheldServers([f.row], f.bundle, ENDPOINTS, deny).get("key-shapes");
    assert.equal(withheld.why, "deny");
    assert.equal(withheld.detail, "synthetic policy reason");
    assert.equal(withheld.gate, "without this entry the sign-in gate would list it, through a record that takes one key in a header or query parameter, with optional setting headers");
  }
});

test("the builder never places a supplied synthetic credential value in a recipe or receipt", () => {
  const value = "synthetic-credential-not-for-generated-output";
  const f = fixture([part({ value })]);
  const built = buildRecipes(catalogFor(f), EMPTY_OVERLAY);
  assert.equal(JSON.stringify(built).includes(value), false);
  assert.equal(built.recipes.length, 1);
  assert.deepEqual(built.recipes[0], expectedRecipe({ authHeader: "x-api-key" }));
});
