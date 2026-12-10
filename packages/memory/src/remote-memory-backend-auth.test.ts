/**
 * The memory HTTP handler checks every caller before it touches a backend, refuses to start without a check, and
 * serves each tenant, named by `tenantTokens` or by `authorize`, from its own backend; one backend never serves two
 * tenants. The same attacks over real HTTP are in remote-memory-backend-http-attacks.test.ts.
 */
import { describe, expect, it } from "vitest";
import { Bm25MemoryBackend, type OmegaMemoryBackend } from "./memory-backend.js";
import {
  createMemoryBackendHttpHandler,
  memoryHandlerToFetch,
  OmegaRemoteMemoryBackend,
  type MemoryBackendHttpHandlerOptions
} from "./remote-memory-backend.js";

const STORE = { method: "POST", path: "/memory/store", body: { item: { content: "the deploy key rotates every 24h" } } };
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const perTenant = () => new Bm25MemoryBackend();

describe("createMemoryBackendHttpHandler authentication", () => {
  it("with a token, refuses a missing or wrong bearer token with 401 and does not touch the backend", async () => {
    const backend = new Bm25MemoryBackend();
    const handler = createMemoryBackendHttpHandler(backend, { token: "s3cret-token" });
    expect((await handler(STORE)).status).toBe(401);
    expect((await handler({ ...STORE, headers: { authorization: "Bearer wrong" } })).status).toBe(401);
    expect((await handler({ ...STORE, headers: { authorization: "s3cret-token" } })).status).toBe(401);
    expect((await backend.stats()).count).toBe(0);
    const ok = await handler({ ...STORE, headers: { Authorization: "Bearer s3cret-token" } });
    expect(ok.status).toBe(200);
    expect((await backend.stats()).count).toBe(1);
  });

  it("the remote client's token reaches the handler through memoryHandlerToFetch", async () => {
    const handler = createMemoryBackendHttpHandler(new Bm25MemoryBackend(), { token: "s3cret-token" });
    const fetchImpl = memoryHandlerToFetch(handler);
    const authed = new OmegaRemoteMemoryBackend({ baseUrl: "http://memory.local", fetch: fetchImpl, token: "s3cret-token" });
    const anonymous = new OmegaRemoteMemoryBackend({ baseUrl: "http://memory.local", fetch: fetchImpl });
    await authed.store({ content: "shared learning: validate inputs up front" });
    expect((await authed.retrieve("validate inputs", 5)).length).toBe(1);
    // The client is fail-soft: a refused write returns an empty record instead of throwing.
    expect((await anonymous.store({ content: "validate inputs, should not land" })).id).toBe("");
    expect((await authed.retrieve("validate inputs", 5)).length).toBe(1);
  });

  it("an authorize callback decides per request", async () => {
    const handler = createMemoryBackendHttpHandler(new Bm25MemoryBackend(), {
      authorize: (req) => req.headers?.["x-tenant"] === "acme"
    });
    expect((await handler({ ...STORE, headers: { "x-tenant": "globex" } })).status).toBe(401);
    expect((await handler({ ...STORE, headers: { "x-tenant": "acme" } })).status).toBe(200);
  });

  it("authorize runs after the bearer check, and only true admits", async () => {
    const seen: string[] = [];
    const handler = createMemoryBackendHttpHandler(new Bm25MemoryBackend(), {
      token: "gateway-secret",
      authorize: (req) => {
        seen.push(req.path);
        return (req.headers?.["x-allow"] === "yes") as boolean;
      }
    });
    expect((await handler({ ...STORE, headers: { "x-allow": "yes" } })).status).toBe(401);
    expect(seen).toEqual([]);
    expect((await handler({ ...STORE, headers: { ...bearer("gateway-secret"), "x-allow": "no" } })).status).toBe(401);
    expect((await handler({ ...STORE, headers: { ...bearer("gateway-secret"), "x-allow": "yes" } })).status).toBe(200);
    const truthy = createMemoryBackendHttpHandler(new Bm25MemoryBackend(), {
      authorize: () => "yes" as unknown as boolean
    });
    expect((await truthy(STORE)).status).toBe(401);
  });

  it("an authorize that throws or rejects answers 401, and its error never reaches the caller", async () => {
    const failures = [
      () => {
        throw new Error("user directory unreachable at 10.0.0.5:5432 (password auth failed for svc_memory)");
      },
      async () => {
        throw new Error("user directory unreachable at 10.0.0.5:5432 (password auth failed for svc_memory)");
      }
    ];
    for (const authorize of failures) {
      const backend = new Bm25MemoryBackend();
      const handler = createMemoryBackendHttpHandler(backend, { authorize });
      expect(await handler(STORE)).toEqual({ status: 401, body: { error: "unauthorized" } });
      expect((await backend.stats()).count).toBe(0);
    }
  });

  it("an authorize that is not a function is refused at startup", () => {
    for (const authorize of [null, "yes", true, { tenant: "acme" }]) {
      const options = { authorize } as unknown as MemoryBackendHttpHandlerOptions;
      expect(() => createMemoryBackendHttpHandler(new Bm25MemoryBackend(), options), String(authorize)).toThrow(
        /authorize must be a function/
      );
    }
  });

  it("every 401 is a new object, so changing one answer changes no later one", async () => {
    const handler = createMemoryBackendHttpHandler(new Bm25MemoryBackend(), { token: "t0k3n" });
    const first = await handler(STORE);
    (first.body as { error: string }).error = "unauthorized; request-id=req-111 user=alice@acme";
    expect(await handler(STORE)).toEqual({ status: 401, body: { error: "unauthorized" } });
    const other = createMemoryBackendHttpHandler(new Bm25MemoryBackend(), { token: "other" });
    expect(await other(STORE)).toEqual({ status: 401, body: { error: "unauthorized" } });
  });
});

describe("createMemoryBackendHttpHandler refuses to start without a caller check", () => {
  it("throws with no options, with {} and with dangerouslyAllowUnauthenticated: false", () => {
    const message = /refusing to start without a caller check/;
    expect(() => createMemoryBackendHttpHandler(new Bm25MemoryBackend())).toThrow(message);
    expect(() => createMemoryBackendHttpHandler(new Bm25MemoryBackend(), {})).toThrow(message);
    expect(() => createMemoryBackendHttpHandler(new Bm25MemoryBackend(), { dangerouslyAllowUnauthenticated: false })).toThrow(message);
  });

  it("dangerouslyAllowUnauthenticated: true answers any caller from the one backend", async () => {
    const handler = createMemoryBackendHttpHandler(new Bm25MemoryBackend(), { dangerouslyAllowUnauthenticated: true });
    expect((await handler(STORE)).status).toBe(200);
    expect((await handler({ ...STORE, headers: { authorization: "Bearer anything" } })).status).toBe(200);
  });

  it("the opt-in cannot be combined with a check or with a backend per tenant", () => {
    const backend = new Bm25MemoryBackend();
    for (const options of [{ token: "t" }, { tenantTokens: { acme: "t" } }, { authorize: () => true }]) {
      expect(() => createMemoryBackendHttpHandler(backend, { ...options, dangerouslyAllowUnauthenticated: true })).toThrow(
        /dangerouslyAllowUnauthenticated cannot be combined/
      );
    }
    expect(() => createMemoryBackendHttpHandler(perTenant, { dangerouslyAllowUnauthenticated: true })).toThrow(/no tenant/);
  });

  it("refuses ambiguous or empty credentials", () => {
    const backend = new Bm25MemoryBackend();
    const start = (options: MemoryBackendHttpHandlerOptions, target: OmegaMemoryBackend | typeof perTenant = backend) =>
      () => createMemoryBackendHttpHandler(target, options);
    expect(start({ token: "" })).toThrow(/token must not be empty/);
    expect(start({ token: "a", tenantTokens: { acme: "b" } })).toThrow(/token or tenantTokens, not both/);
    expect(start({ tenantTokens: {} })).toThrow(/names no tenant/);
    expect(start({ tenantTokens: { "": "t" } })).toThrow(/tenant id .* is empty/);
    expect(start({ tenantTokens: { acme: "" } })).toThrow(/token of tenant "acme" is empty/);
    expect(start({ tenantTokens: { acme: "same", globex: "same" } }, perTenant)).toThrow(/"globex" shares its token/);
  });

  it("refuses to let two tenants share one backend, and a backend per tenant that no option can name a tenant for", () => {
    const backend = new Bm25MemoryBackend();
    expect(() => createMemoryBackendHttpHandler(backend, { tenantTokens: { acme: "a", globex: "g" } })).toThrow(
      /names 2 tenants, but one backend was given/
    );
    expect(() => createMemoryBackendHttpHandler(perTenant, { token: "t" })).toThrow(/needs tenantTokens, or an authorize/);
    expect(() => createMemoryBackendHttpHandler(perTenant, { authorize: () => ({ tenant: "acme" }) })).not.toThrow();
    expect(() =>
      createMemoryBackendHttpHandler(perTenant, { token: "t", authorize: () => ({ tenant: "acme" }) })
    ).not.toThrow();
  });

  it("refuses a backend that lacks any of the six methods", () => {
    const partial = {
      backend: "partial",
      store: async () => ({ id: "p1", content: "x", createdAt: "2026-01-01T00:00:00Z" }),
      retrieve: async () => []
    };
    expect(() => createMemoryBackendHttpHandler({} as OmegaMemoryBackend, { token: "t" })).toThrow(/must be an OmegaMemoryBackend/);
    expect(() => createMemoryBackendHttpHandler(partial as unknown as OmegaMemoryBackend, { token: "t" })).toThrow(
      /must be an OmegaMemoryBackend/
    );
  });

  it("one tenant in tenantTokens may use a single backend", async () => {
    const backend = new Bm25MemoryBackend();
    const handler = createMemoryBackendHttpHandler(backend, { tenantTokens: { acme: "acme-token" } });
    expect((await handler(STORE)).status).toBe(401);
    expect((await handler({ ...STORE, headers: bearer("acme-token") })).status).toBe(200);
    expect((await backend.stats()).count).toBe(1);
  });
});

describe("tenantTokens with a backend per tenant", () => {
  it("opens each tenant's backend once, on its first authenticated request, and routes by the token alone", async () => {
    const opened: string[] = [];
    const backends = new Map<string, Bm25MemoryBackend>();
    const handler = createMemoryBackendHttpHandler(
      async (tenant) => {
        opened.push(tenant);
        const backend = new Bm25MemoryBackend();
        backends.set(tenant, backend);
        return backend;
      },
      { tenantTokens: { acme: "acme-token", globex: "globex-token" } }
    );
    expect(opened).toEqual([]);
    await Promise.all([1, 2, 3].map(() => handler({ ...STORE, headers: bearer("acme-token") })));
    expect(opened).toEqual(["acme"]);
    const wrongTenantInBody = await handler({
      method: "POST",
      path: "/memory/retrieve",
      body: { query: "deploy key", k: 5, tenant: "acme" },
      headers: { ...bearer("globex-token"), "x-tenant": "acme" }
    });
    expect(wrongTenantInBody).toEqual({ status: 200, body: [] });
    expect(opened).toEqual(["acme", "globex"]);
    expect((await backends.get("acme")!.stats()).count).toBe(3);
    expect((await backends.get("globex")!.stats()).count).toBe(0);
  });

  it("authorize can still refuse a caller whose tenant token is valid", async () => {
    const handler = createMemoryBackendHttpHandler(perTenant, {
      tenantTokens: { acme: "acme-token" },
      authorize: (req) => req.headers?.["x-source"] === "gateway"
    });
    expect((await handler({ ...STORE, headers: bearer("acme-token") })).status).toBe(401);
    expect((await handler({ ...STORE, headers: { ...bearer("acme-token"), "x-source": "gateway" } })).status).toBe(200);
  });

  it("a backend that fails to open answers 500, touches nothing, and is tried again on the next request", async () => {
    let attempts = 0;
    const backend = new Bm25MemoryBackend();
    const handler = createMemoryBackendHttpHandler(
      () => {
        attempts += 1;
        if (attempts === 1) throw new Error("tenant database is locked");
        if (attempts === 2) return { store: "not a backend" } as unknown as OmegaMemoryBackend;
        return backend;
      },
      { tenantTokens: { acme: "acme-token" } }
    );
    const request = { ...STORE, headers: bearer("acme-token") };
    expect(await handler(request)).toEqual({ status: 500, body: { error: "internal_error" } });
    expect((await handler(request)).status).toBe(500);
    expect((await handler(request)).status).toBe(200);
    expect((await handler(request)).status).toBe(200);
    expect(attempts).toBe(3);
    expect((await backend.stats()).count).toBe(2);
  });

  it("an unknown route answers 404 to an authenticated caller without opening its backend", async () => {
    const opened: string[] = [];
    const handler = createMemoryBackendHttpHandler(
      (tenant) => {
        opened.push(tenant);
        return new Bm25MemoryBackend();
      },
      { tenantTokens: { acme: "acme-token" } }
    );
    expect((await handler({ method: "POST", path: "/memory/nope", headers: bearer("acme-token") })).status).toBe(404);
    expect((await handler({ method: "POST", path: "/memory/nope" })).status).toBe(401);
    expect(opened).toEqual([]);
  });

  it("a backend already serving another tenant is refused and not kept; the function is asked again", async () => {
    const shared = new Bm25MemoryBackend();
    const own = new Bm25MemoryBackend();
    const calls: string[] = [];
    const handler = createMemoryBackendHttpHandler(
      (tenant) => {
        calls.push(tenant);
        return tenant === "globex" && calls.filter((name) => name === "globex").length > 1 ? own : shared;
      },
      { tenantTokens: { acme: "acme-token", globex: "globex-token" } }
    );
    expect((await handler({ ...STORE, headers: bearer("acme-token") })).status).toBe(200);
    const refused = await handler({ ...STORE, headers: bearer("globex-token") });
    expect(refused.status).toBe(500);
    expect((refused.body as { error: string }).error).toMatch(/tenant "globex" already serves a different tenant/);
    expect((refused.body as { error: string }).error).not.toContain("acme");
    expect((await handler({ ...STORE, headers: bearer("globex-token") })).status).toBe(200);
    expect(calls).toEqual(["acme", "globex", "globex"]);
    expect((await shared.stats()).count).toBe(1);
    expect((await own.stats()).count).toBe(1);
  });

  it("interleaved first requests of two tenants on one shared backend: one tenant is served, the other refused", async () => {
    const shared = new Bm25MemoryBackend();
    const handler = createMemoryBackendHttpHandler(
      async (tenant) => {
        await new Promise((resolve) => setTimeout(resolve, tenant === "acme" ? 20 : 1));
        return shared;
      },
      { tenantTokens: { acme: "acme-token", globex: "globex-token" } }
    );
    const replies = await Promise.all(
      Array.from({ length: 10 }, (_, i) => handler({ ...STORE, headers: bearer(i % 2 === 0 ? "acme-token" : "globex-token") }))
    );
    const served = replies.filter((reply) => reply.status === 200).length;
    expect(served).toBe(5);
    expect(replies.filter((reply) => reply.status === 500).length).toBe(5);
    expect((await shared.stats()).count).toBe(5);
  });
});

describe("authorize naming the caller's tenant", () => {
  it("{ tenant } runs the request on that tenant's backend; anything but a non-empty tenant answers 401 with a backend per tenant", async () => {
    const backends = new Map<string, Bm25MemoryBackend>();
    let verdict: unknown = { tenant: "acme" };
    const handler = createMemoryBackendHttpHandler(
      (tenant) => {
        const backend = new Bm25MemoryBackend();
        backends.set(tenant, backend);
        return backend;
      },
      { authorize: () => verdict as boolean }
    );
    expect((await handler(STORE)).status).toBe(200);
    verdict = { tenant: "globex" };
    const search = { method: "POST", path: "/memory/retrieve", body: { query: "deploy key", k: 5, tenant: "acme" } };
    expect(await handler(search)).toEqual({ status: 200, body: [] });
    for (const refused of [true, false, { tenant: "" }, { tenant: 7 }, { tenant: ["acme"] }, {}, null, "acme", 1]) {
      verdict = refused;
      expect((await handler(STORE)).status, JSON.stringify(refused)).toBe(401);
    }
    expect([...backends.keys()]).toEqual(["acme", "globex"]);
    expect((await backends.get("acme")!.stats()).count).toBe(1);
    expect((await backends.get("globex")!.stats()).count).toBe(0);
  });

  it("with tenantTokens the token names the tenant: authorize may confirm it or answer true, and naming another answers 401", async () => {
    const backends = new Map<string, Bm25MemoryBackend>();
    let verdict: unknown = true;
    const handler = createMemoryBackendHttpHandler(
      (tenant) => {
        const backend = new Bm25MemoryBackend();
        backends.set(tenant, backend);
        return backend;
      },
      { tenantTokens: { acme: "acme-token", globex: "globex-token" }, authorize: () => verdict as boolean }
    );
    expect((await handler({ ...STORE, headers: bearer("acme-token") })).status).toBe(200);
    verdict = { tenant: "acme" };
    expect((await handler({ ...STORE, headers: bearer("acme-token") })).status).toBe(200);
    verdict = { tenant: "globex" };
    expect(await handler({ ...STORE, headers: bearer("acme-token") })).toEqual({ status: 401, body: { error: "unauthorized" } });
    expect([...backends.keys()]).toEqual(["acme"]);
    expect((await backends.get("acme")!.stats()).count).toBe(2);
  });

  it("one backend serves one tenant, or callers without a tenant, never both", async () => {
    const backend = new Bm25MemoryBackend();
    const handler = createMemoryBackendHttpHandler(backend, {
      token: "gateway-token",
      authorize: (req) => {
        const tenant = req.headers?.["x-tenant"];
        return tenant === undefined ? true : { tenant };
      }
    });
    const as = (tenant?: string) => ({ ...bearer("gateway-token"), ...(tenant === undefined ? {} : { "x-tenant": tenant }) });
    expect((await handler({ ...STORE, headers: as("acme") })).status).toBe(200);
    const search = { method: "POST", path: "/memory/retrieve", body: { query: "deploy key", k: 5 } };
    const globex = await handler({ ...search, headers: as("globex") });
    expect(globex.status).toBe(500);
    expect((globex.body as { error: string }).error).toMatch(/tenant "globex" already serves a different tenant/);
    const anonymous = await handler({ ...search, headers: as() });
    expect(anonymous.status).toBe(500);
    expect((anonymous.body as { error: string }).error).toMatch(/callers without a tenant already serves a different tenant/);
    expect((await handler({ ...search, headers: as("acme") })).status).toBe(200);
    expect((await backend.stats()).count).toBe(1);

    const fleet = new Bm25MemoryBackend();
    const mixed = createMemoryBackendHttpHandler(fleet, {
      token: "gateway-token",
      authorize: (req) => {
        const tenant = req.headers?.["x-tenant"];
        return tenant === undefined ? true : { tenant };
      }
    });
    expect((await mixed({ ...STORE, headers: as() })).status).toBe(200);
    const named = await mixed({ ...search, headers: as("acme") });
    expect(named.status).toBe(500);
    expect((named.body as { error: string }).error).toMatch(/tenant "acme" already serves a different tenant/);
    expect((await fleet.stats()).count).toBe(1);
  });
});
