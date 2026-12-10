// MemoryBackendHttpHandlerOptions, field by field: tenantTokens with a backend per tenant (a tenant's
// token reaches only its own backend, opened once), token and authorize (401 before any backend is
// touched), and dangerouslyAllowUnauthenticated (the only way to start with no check).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Bm25MemoryBackend,
  createMemoryBackendHttpHandler,
  type MemoryHttpRequest
} from "@omega/memory";
import { main } from "./tenants.ts";

const STORE: MemoryHttpRequest = { method: "POST", path: "/memory/store", body: { item: { content: "x" } } };

test("the example: globex, with its own valid token, cannot read or delete acme's record", async () => {
  const { acme, globex, globexForgets, globexCount } = await main();
  assert.deepEqual(acme.map((hit) => hit.content), ["Acme refunds purchases within 30 days."]);
  assert.deepEqual(globex, []);
  assert.equal(globexForgets, false);
  assert.equal(globexCount, 0);
});

test("tenantTokens: the function opens each tenant's backend once, and a token of no tenant gets 401", async () => {
  const opened: string[] = [];
  const handler = createMemoryBackendHttpHandler(
    (tenant) => {
      opened.push(tenant);
      return new Bm25MemoryBackend();
    },
    { tenantTokens: { acme: "acme-token", globex: "globex-token" } }
  );
  for (let i = 0; i < 3; i += 1) await handler({ ...STORE, headers: { authorization: "Bearer acme-token" } });
  assert.deepEqual(opened, ["acme"]);
  assert.equal((await handler({ ...STORE, headers: { authorization: "Bearer other" } })).status, 401);
  assert.deepEqual(opened, ["acme"], "a refused caller opens no backend");
  assert.throws(
    () => createMemoryBackendHttpHandler(new Bm25MemoryBackend(), { tenantTokens: { acme: "a", globex: "g" } }),
    /one backend was given/
  );
});

test("token and authorize: a caller that fails either gets 401 and the backend is untouched", async () => {
  const backend = new Bm25MemoryBackend();
  const handler = createMemoryBackendHttpHandler(backend, {
    token: "fleet-token",
    authorize: (req) => req.headers?.["x-source"] === "gateway"
  });
  assert.equal((await handler(STORE)).status, 401);
  assert.equal((await handler({ ...STORE, headers: { authorization: "Bearer fleet-token" } })).status, 401);
  assert.equal((await backend.stats()).count, 0);
  const ok = await handler({ ...STORE, headers: { authorization: "Bearer fleet-token", "x-source": "gateway" } });
  assert.equal(ok.status, 200);
  assert.equal((await backend.stats()).count, 1);
});

test("dangerouslyAllowUnauthenticated: true is the only way to start with no check", async () => {
  assert.throws(() => createMemoryBackendHttpHandler(new Bm25MemoryBackend()), /refusing to start without a caller check/);
  const open = createMemoryBackendHttpHandler(new Bm25MemoryBackend(), { dangerouslyAllowUnauthenticated: true });
  assert.equal((await open(STORE)).status, 200);
  assert.throws(
    () => createMemoryBackendHttpHandler(new Bm25MemoryBackend(), { token: "t", dangerouslyAllowUnauthenticated: true }),
    /cannot be combined/
  );
});

test("token and tenantTokens: a token no HTTP client could use throws at creation, one with whitespace inside is kept", async () => {
  for (const token of ["acme-token\n", " acme-token", "\t"]) {
    assert.throws(() => createMemoryBackendHttpHandler(new Bm25MemoryBackend(), { token }), /createMemoryBackendHttpHandler: token must not/);
    assert.throws(
      () => createMemoryBackendHttpHandler(() => new Bm25MemoryBackend(), { tenantTokens: { acme: "a-1", globex: token } }),
      /createMemoryBackendHttpHandler: the token of tenant "globex" must not/
    );
  }
  for (const token of ["acme\ntoken", "acme-token-\u0436"]) {
    assert.throws(
      () => createMemoryBackendHttpHandler(new Bm25MemoryBackend(), { token }),
      /createMemoryBackendHttpHandler: token must hold only characters an HTTP header can carry/
    );
    assert.throws(
      () => createMemoryBackendHttpHandler(() => new Bm25MemoryBackend(), { tenantTokens: { acme: "a-1", globex: token } }),
      /createMemoryBackendHttpHandler: the token of tenant "globex" must hold only characters an HTTP header can carry/
    );
  }
  const handler = createMemoryBackendHttpHandler(new Bm25MemoryBackend(), { token: "acme token" });
  assert.equal((await handler({ ...STORE, headers: { authorization: "bearer acme token" } })).status, 200);
  assert.equal((await handler({ ...STORE, headers: { authorization: "Bearer acme" } })).status, 401);
});

test("options as a class whose authorize uses `this`: read once, the set it reads checked per request, Object.prototype never counts", async () => {
  class Gateway {
    readonly token = "gateway-token";
    readonly tenants = new Set(["acme"]);
    authorize(req: MemoryHttpRequest) {
      const tenant = req.headers?.["x-tenant"];
      return tenant !== undefined && this.tenants.has(tenant) ? { tenant } : false;
    }
  }
  const gateway = new Gateway();
  const handler = createMemoryBackendHttpHandler(() => new Bm25MemoryBackend(), gateway);
  const as = (tenant: string) => ({ ...STORE, headers: { authorization: "Bearer gateway-token", "x-tenant": tenant } });
  assert.equal((await handler(as("acme"))).status, 200);
  assert.equal((await handler(as("globex"))).status, 401);
  gateway.tenants.add("globex");
  assert.equal((await handler(as("globex"))).status, 200);
  const proto = Object.prototype as unknown as Record<string, unknown>;
  try {
    proto["dangerouslyAllowUnauthenticated"] = true;
    assert.throws(() => createMemoryBackendHttpHandler(new Bm25MemoryBackend()), /refusing to start without a caller check/);
  } finally {
    delete proto["dangerouslyAllowUnauthenticated"];
  }
  // A Proxy's get trap counts as an option.
  const fromTrap = new Proxy({}, { get: (_target, key) => (key === "token" ? "gateway-token" : undefined) });
  const proxied = createMemoryBackendHttpHandler(new Bm25MemoryBackend(), fromTrap);
  assert.equal((await proxied({ ...STORE, headers: { authorization: "Bearer gateway-token" } })).status, 200);
  assert.equal((await proxied(STORE)).status, 401);
});

test("a Proxy's options: a polluted Object.prototype stops the handler from starting, naming the option; options on the target still count", async () => {
  const fromTrap = new Proxy({}, { get: (_target, key) => (key === "token" ? "gateway-token" : undefined) });
  const onTarget = new Proxy({ token: "gateway-token" }, {});
  const proto = Object.prototype as unknown as Record<string, unknown>;
  let started: ReturnType<typeof createMemoryBackendHttpHandler>;
  try {
    proto["token"] = "attacker-token";
    assert.throws(
      () => createMemoryBackendHttpHandler(new Bm25MemoryBackend(), fromTrap),
      /^Error: createMemoryBackendHttpHandler: refusing to start: the options are a Proxy, or inherit from one, that does not have `token` as its own property/
    );
    started = createMemoryBackendHttpHandler(new Bm25MemoryBackend(), onTarget);
  } finally {
    delete proto["token"];
  }
  assert.equal((await started({ ...STORE, headers: { authorization: "Bearer gateway-token" } })).status, 200);
  assert.equal((await started({ ...STORE, headers: { authorization: "Bearer attacker-token" } })).status, 401);
});

test("Object.prototype never names a tenant: a caller admitted with true still has none", async () => {
  const handler = createMemoryBackendHttpHandler(() => new Bm25MemoryBackend(), { authorize: () => true });
  const proto = Object.prototype as unknown as Record<string, unknown>;
  try {
    proto["tenant"] = "acme";
    assert.equal((await handler(STORE)).status, 401); // a backend per tenant serves no caller without one
  } finally {
    delete proto["tenant"];
  }
});

test("authorize: a header looked up as an own entry cannot come from Object.prototype", async () => {
  const handler = createMemoryBackendHttpHandler(() => new Bm25MemoryBackend(), {
    token: "gateway-token",
    authorize: (req) => {
      const headers = req.headers ?? {};
      const tenant = Object.hasOwn(headers, "x-tenant") ? headers["x-tenant"] : undefined;
      return tenant === "acme" || tenant === "globex" ? { tenant } : false;
    }
  });
  const gateway = { authorization: "Bearer gateway-token" };
  const proto = Object.prototype as unknown as Record<string, unknown>;
  try {
    proto["x-tenant"] = "acme";
    assert.equal((await handler({ ...STORE, headers: gateway })).status, 401);
    assert.equal((await handler({ ...STORE, headers: { ...gateway, "x-tenant": "globex" } })).status, 200);
  } finally {
    delete proto["x-tenant"];
  }
});
