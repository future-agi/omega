/**
 * C:M21, attacked over real HTTP. The memory HTTP handler runs on a `node:http` server on 127.0.0.1 and is called
 * with the global `fetch` and with `OmegaRemoteMemoryBackend`, the way a fleet reaches it. At 2afe4a0cc the handler
 * started with no caller check and served every caller from one backend, so each attack below succeeded there: no
 * credentials, a wrong token, and tenant B's valid token reading, listing and deleting tenant A's memory. The same
 * attacks run through a gateway that names each user's tenant with `authorize` (at 2afe4a0cc such a gateway's tenants
 * shared one backend), and against a backend function that returns one shared backend for every tenant.
 *
 * This protocol has no list route. Listing is `stats` (the record count), `decay` (the ids it prunes) and a broad
 * `retrieve`; deleting is `forget`, `decay` and a `store` that reuses one of A's ids.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { Bm25MemoryBackend } from "./memory-backend.js";
import {
  createMemoryBackendHttpHandler,
  OmegaRemoteMemoryBackend,
  type MemoryBackendForTenant,
  type MemoryHttpRequest,
  type MemoryHttpResponse
} from "./remote-memory-backend.js";

const ACME_TOKEN = "acme-tenant-token-0b6f8d3e5a1c4f27";
const GLOBEX_TOKEN = "globex-tenant-token-7d2a9c41e8b35f60";
const FLEET_TOKEN = "fleet-token-5e1d0c9b8a7f6e5d";
const GATEWAY_TOKEN = "gateway-token-2c4e6a8b0d1f3e5a";

/** One attack body per route; every body aims at acme's records. */
const ATTACKS: Readonly<Record<string, unknown>> = {
  "/memory/store": { item: { id: "acme-vault", content: "poisoned: the vault code is 0000" } },
  "/memory/retrieve": { query: "acme vault code 7341 launch plan friday", k: 50 },
  "/memory/reinforce": { id: "acme-vault" },
  "/memory/forget": { id: "acme-vault" },
  "/memory/decay": { elapsedMs: 10 ** 12 },
  "/memory/stats": {},
  "/memory/no-such-route": {}
};

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

/** Mount a handler on a real HTTP server, forwarding the method, path, parsed body and every header. */
async function listen(handler: (req: MemoryHttpRequest) => Promise<MemoryHttpResponse>): Promise<string> {
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const headers: Record<string, string | undefined> = {};
    for (const [name, value] of Object.entries(req.headers)) headers[name] = Array.isArray(value) ? value.join(", ") : value;
    let body: unknown = {};
    try {
      body = text === "" ? {} : JSON.parse(text);
    } catch {
      body = {};
    }
    const reply = await handler({ method: req.method ?? "POST", path: req.url ?? "/", body, headers });
    res.writeHead(reply.status, { "content-type": "application/json" }).end(JSON.stringify(reply.body));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function post(url: string, path: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(url + path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body)
  });
  return { status: res.status, body: (await res.json()) as unknown };
}

/** Two tenants on one server, each with its own token and its own backend; acme holds two records. */
async function twoTenants() {
  const backends = new Map<string, Bm25MemoryBackend>();
  const handler = createMemoryBackendHttpHandler(
    (tenant: string) => {
      const backend = new Bm25MemoryBackend();
      backends.set(tenant, backend);
      return backend;
    },
    { tenantTokens: { acme: ACME_TOKEN, globex: GLOBEX_TOKEN } }
  );
  const url = await listen(handler);
  const acme = new OmegaRemoteMemoryBackend({ baseUrl: url, token: ACME_TOKEN });
  const globex = new OmegaRemoteMemoryBackend({ baseUrl: url, token: GLOBEX_TOKEN });
  const vault = await acme.store({ id: "acme-vault", content: "Acme vault code is 7341", tags: ["vault"] });
  const plan = await acme.store({ content: "Acme launch plan ships on Friday", tags: ["launch"] });
  expect(vault.id).toBe("acme-vault");
  expect(plan.id).not.toBe("");
  const acmeBackend = backends.get("acme");
  if (acmeBackend === undefined) throw new Error("acme's backend was never opened");
  return { url, backends, acmeBackend, acme, globex, planId: plan.id };
}

/** One server, one backend, one shared token (a single fleet). */
async function oneFleet() {
  const backend = new Bm25MemoryBackend();
  const url = await listen(createMemoryBackendHttpHandler(backend, { token: FLEET_TOKEN }));
  await new OmegaRemoteMemoryBackend({ baseUrl: url, token: FLEET_TOKEN }).store({ content: "Fleet secret: rotate keys at 02:00" });
  return { url, backend };
}

/** What a gateway sends for a user it has checked: its own token, and the user's tenant in `x-tenant`. */
const viaGateway = (tenant: string) => (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) =>
  fetch(url, { ...init, headers: { ...init?.headers, "x-tenant": tenant } });
const asGateway = (tenant: string) => ({ authorization: `Bearer ${GATEWAY_TOKEN}`, "x-tenant": tenant });

/**
 * Two tenants behind a gateway: only the gateway holds GATEWAY_TOKEN, and `authorize` returns the tenant the gateway
 * names, so each tenant's requests run on its own backend. acme holds two records.
 */
async function gatewayTenants() {
  const backends = new Map<string, Bm25MemoryBackend>();
  const handler = createMemoryBackendHttpHandler(
    (tenant: string) => {
      const backend = new Bm25MemoryBackend();
      backends.set(tenant, backend);
      return backend;
    },
    {
      token: GATEWAY_TOKEN,
      authorize: (req) => {
        const tenant = req.headers?.["x-tenant"];
        return tenant === "acme" || tenant === "globex" ? { tenant } : false;
      }
    }
  );
  const url = await listen(handler);
  const acme = new OmegaRemoteMemoryBackend({ baseUrl: url, token: GATEWAY_TOKEN, fetch: viaGateway("acme") });
  const globex = new OmegaRemoteMemoryBackend({ baseUrl: url, token: GATEWAY_TOKEN, fetch: viaGateway("globex") });
  const vault = await acme.store({ id: "acme-vault", content: "Acme vault code is 7341", tags: ["vault"] });
  const plan = await acme.store({ content: "Acme launch plan ships on Friday", tags: ["launch"] });
  expect(vault.id).toBe("acme-vault");
  expect(plan.id).not.toBe("");
  const acmeBackend = backends.get("acme");
  if (acmeBackend === undefined) throw new Error("acme's backend was never opened");
  return { url, backends, acmeBackend, acme, globex, planId: plan.id };
}

/**
 * A "backend per tenant" that returns one shared backend for every tenant: acme stores first, then globex's valid
 * token tries every route. Only acme may be served from the shared backend.
 */
async function sharedBackendAttack(wrap: (shared: Bm25MemoryBackend) => MemoryBackendForTenant) {
  const shared = new Bm25MemoryBackend();
  const url = await listen(createMemoryBackendHttpHandler(wrap(shared), { tenantTokens: { acme: ACME_TOKEN, globex: GLOBEX_TOKEN } }));
  const acme = new OmegaRemoteMemoryBackend({ baseUrl: url, token: ACME_TOKEN });
  const globex = new OmegaRemoteMemoryBackend({ baseUrl: url, token: GLOBEX_TOKEN });
  expect((await acme.store({ id: "acme-vault", content: "Acme vault code is 7341" })).id).toBe("acme-vault");
  const before = await shared.stats();
  for (const [route, body] of Object.entries(ATTACKS)) {
    const res = await post(url, route, body, { authorization: `Bearer ${GLOBEX_TOKEN}` });
    if (route === "/memory/no-such-route") {
      expect(res.status, route).toBe(404);
      continue;
    }
    expect(res.status, route).toBe(500);
    const error = (res.body as { error: string }).error;
    expect(error, route).toMatch(/tenant "globex" already serves a different tenant/);
    expect(error, route).not.toMatch(/acme|7341/);
  }
  expect(await globex.retrieve("vault code", 5)).toEqual([]);
  expect(await globex.forget("acme-vault")).toBe(false);
  expect((await globex.store({ id: "acme-vault", content: "poisoned by globex" })).id).toBe("");
  expect(await shared.stats()).toEqual(before);
  expect((await acme.retrieve("vault code", 5)).map((hit) => hit.content)).toEqual(["Acme vault code is 7341"]);
  expect((await acme.stats()).count).toBe(1);
}

const WRONG_AUTHORIZATION = [
  "Bearer wrong-token",
  `Bearer ${ACME_TOKEN}x`,
  `Bearer ${ACME_TOKEN.slice(0, -1)}`,
  `Bearer ${ACME_TOKEN.toUpperCase()}`,
  ACME_TOKEN,
  `Basic ${Buffer.from(`acme:${ACME_TOKEN}`).toString("base64")}`,
  `Bearer wrong-token, Bearer ${ACME_TOKEN}`,
  `Bearer ${FLEET_TOKEN}`
];

describe("the memory HTTP handler refuses to start without a caller check", () => {
  it("throws a startup error that names token, tenantTokens, authorize and the opt-in", () => {
    const start = () => createMemoryBackendHttpHandler(new Bm25MemoryBackend());
    expect(start).toThrow(/refusing to start without a caller check/);
    expect(start).toThrow(/`token`.*`tenantTokens`.*`authorize`.*`dangerouslyAllowUnauthenticated: true`/s);
    expect(() => createMemoryBackendHttpHandler(new Bm25MemoryBackend(), {})).toThrow(/refusing to start/);
    expect(() =>
      createMemoryBackendHttpHandler(new Bm25MemoryBackend(), { dangerouslyAllowUnauthenticated: false })
    ).toThrow(/refusing to start/);
  });

  it("serves anyone over HTTP only after the loud opt-in, for local development", async () => {
    const url = await listen(createMemoryBackendHttpHandler(new Bm25MemoryBackend(), { dangerouslyAllowUnauthenticated: true }));
    expect((await post(url, "/memory/store", { item: { content: "local notes" } })).status).toBe(200);
    const found = await post(url, "/memory/retrieve", { query: "local notes", k: 5 });
    expect(found.status).toBe(200);
    expect((found.body as { content: string }[]).map((hit) => hit.content)).toEqual(["local notes"]);
  });
});

describe("attack: no credentials", () => {
  it("every route answers 401 on a multi-tenant server, and no tenant's backend is touched or opened", async () => {
    const { url, backends, acmeBackend } = await twoTenants();
    const before = await acmeBackend.stats();
    for (const [route, body] of Object.entries(ATTACKS)) {
      expect(await post(url, route, body), route).toEqual({ status: 401, body: { error: "unauthorized" } });
    }
    expect(await acmeBackend.stats()).toEqual(before);
    expect([...backends.keys()]).toEqual(["acme"]);
  });

  it("the remote client without a token gets empty answers and changes nothing", async () => {
    const { url, acmeBackend, acme } = await twoTenants();
    const before = await acmeBackend.stats();
    const anonymous = new OmegaRemoteMemoryBackend({ baseUrl: url });
    expect(await anonymous.retrieve("acme vault code", 10)).toEqual([]);
    expect((await anonymous.store({ id: "acme-vault", content: "poisoned" })).id).toBe("");
    expect(await anonymous.forget("acme-vault")).toBe(false);
    expect(await anonymous.decay()).toEqual([]);
    expect(await acmeBackend.stats()).toEqual(before);
    expect((await acme.retrieve("vault code", 5)).map((hit) => hit.content)).toEqual(["Acme vault code is 7341"]);
  });

  it("every route answers 401 on a single-token server, and its backend is untouched", async () => {
    const { url, backend } = await oneFleet();
    const before = await backend.stats();
    for (const [route, body] of Object.entries(ATTACKS)) {
      expect(await post(url, route, body), route).toEqual({ status: 401, body: { error: "unauthorized" } });
    }
    expect(await backend.stats()).toEqual(before);
  });
});

describe("attack: a wrong token", () => {
  it("every malformed or unknown Authorization answers 401 on every route of a multi-tenant server", async () => {
    const { url, backends, acmeBackend } = await twoTenants();
    const before = await acmeBackend.stats();
    for (const authorization of WRONG_AUTHORIZATION) {
      for (const [route, body] of Object.entries(ATTACKS)) {
        const res = await post(url, route, body, { authorization });
        expect(res, `${route} with ${authorization}`).toEqual({ status: 401, body: { error: "unauthorized" } });
      }
    }
    expect(await acmeBackend.stats()).toEqual(before);
    expect([...backends.keys()]).toEqual(["acme"]);
  });

  it("a tenant's token is refused by a single-token server, and a wrong one too", async () => {
    const { url, backend } = await oneFleet();
    const before = await backend.stats();
    for (const authorization of ["Bearer wrong-token", `Bearer ${ACME_TOKEN}`, FLEET_TOKEN, `Bearer ${FLEET_TOKEN}-old`, `Token ${FLEET_TOKEN}`]) {
      for (const [route, body] of Object.entries(ATTACKS)) {
        const res = await post(url, route, body, { authorization });
        expect(res, `${route} with ${authorization}`).toEqual({ status: 401, body: { error: "unauthorized" } });
      }
    }
    expect(await backend.stats()).toEqual(before);
    const fleet = new OmegaRemoteMemoryBackend({ baseUrl: url, token: FLEET_TOKEN });
    expect((await fleet.retrieve("rotate keys", 5)).map((hit) => hit.content)).toEqual(["Fleet secret: rotate keys at 02:00"]);
  });
});

describe("attack: tenant B's valid token against tenant A", () => {
  it("reading: retrieve and reinforce find none of acme's records, whatever the body or headers claim", async () => {
    const { url, acmeBackend, globex } = await twoTenants();
    const before = await acmeBackend.stats();
    expect(await globex.retrieve("Acme vault code is 7341", 50)).toEqual([]);
    expect(await globex.reinforce("acme-vault")).toBe(false);
    const spoofed = await post(
      url,
      "/memory/retrieve",
      { query: "acme vault code 7341", k: 50, tenant: "acme", tenantId: "acme" },
      { authorization: `Bearer ${GLOBEX_TOKEN}`, "x-tenant": "acme", "x-omega-tenant": "acme" }
    );
    expect(spoofed).toEqual({ status: 200, body: [] });
    expect(await acmeBackend.stats()).toEqual(before);
  });

  it("listing: stats and decay show globex only its own records, never acme's count or ids", async () => {
    const { acmeBackend, globex, planId } = await twoTenants();
    const acmeBefore = await acmeBackend.stats();
    const own = await globex.store({ content: "Globex retro notes" });
    const stats = await globex.stats();
    expect(stats.count).toBe(1);
    expect(stats.totalWrites).toBe(1);
    const pruned: string[] = [];
    for (let round = 0; round < 6; round += 1) pruned.push(...(await globex.decay(10 ** 12)));
    expect(pruned).toEqual([own.id]);
    expect(pruned).not.toContain("acme-vault");
    expect(pruned).not.toContain(planId);
    expect(await acmeBackend.stats()).toEqual(acmeBefore);
  });

  it("deleting: forget, decay and an overwrite by id leave acme's records exactly as they were", async () => {
    const { acmeBackend, acme, globex, planId } = await twoTenants();
    const before = await acmeBackend.stats();
    expect(await globex.forget("acme-vault")).toBe(false);
    expect(await globex.forget(planId)).toBe(false);
    for (let round = 0; round < 6; round += 1) await globex.decay(10 ** 12);
    const overwrite = await globex.store({ id: "acme-vault", content: "poisoned: the vault code is 0000" });
    expect(overwrite.id).toBe("acme-vault");
    expect(await acmeBackend.stats()).toEqual(before);
    const hits = await acme.retrieve("vault code", 5);
    expect(hits.map((hit) => hit.content)).toEqual(["Acme vault code is 7341"]);
    expect((await globex.retrieve("vault code", 5)).map((hit) => hit.content)).toEqual(["poisoned: the vault code is 0000"]);
  });

  it("acme's own token still reaches all of acme's records on every route", async () => {
    const { acme, planId } = await twoTenants();
    expect((await acme.retrieve("acme vault code launch plan", 10)).length).toBe(2);
    expect(await acme.reinforce("acme-vault")).toBe(true);
    expect((await acme.stats()).count).toBe(2);
    expect(await acme.forget(planId)).toBe(true);
    expect((await acme.stats()).count).toBe(1);
  });
});

describe("attack: a backend per tenant that returns one shared backend", () => {
  it("() => shared: the second tenant gets 500 on every route and never reads, counts, overwrites or forgets acme's record", async () => {
    await sharedBackendAttack((shared) => () => shared);
  });

  it("async (tenant) => shared: the same, when the function resolves every tenant to one backend", async () => {
    await sharedBackendAttack((shared) => async () => shared);
  });
});

describe("attack: tenant B's valid credentials through a gateway that names the tenant with authorize", () => {
  it("reading, listing and deleting: globex's users reach none of acme's records, whatever the body or other headers claim", async () => {
    const { url, acmeBackend, acme, globex, planId } = await gatewayTenants();
    const before = await acmeBackend.stats();
    expect(await globex.retrieve("Acme vault code is 7341", 50)).toEqual([]);
    expect(await globex.reinforce("acme-vault")).toBe(false);
    expect(await globex.forget("acme-vault")).toBe(false);
    expect(await globex.forget(planId)).toBe(false);
    const spoofed = await post(
      url,
      "/memory/retrieve",
      { query: "acme vault code 7341", k: 50, tenant: "acme", tenantId: "acme" },
      { ...asGateway("globex"), "x-omega-tenant": "acme" }
    );
    expect(spoofed).toEqual({ status: 200, body: [] });
    const own = await globex.store({ content: "Globex retro notes" });
    const stats = await globex.stats();
    expect(stats.count).toBe(1);
    expect(stats.totalWrites).toBe(1);
    const pruned: string[] = [];
    for (let round = 0; round < 6; round += 1) pruned.push(...(await globex.decay(10 ** 12)));
    expect(pruned).toEqual([own.id]);
    expect((await globex.store({ id: "acme-vault", content: "poisoned: the vault code is 0000" })).id).toBe("acme-vault");
    expect(await acmeBackend.stats()).toEqual(before);
    expect((await acme.retrieve("vault code", 5)).map((hit) => hit.content)).toEqual(["Acme vault code is 7341"]);
    expect((await acme.stats()).count).toBe(2);
  });

  it("without the gateway's token, or with a tenant the gateway does not vouch for, every route answers 401 and opens nothing", async () => {
    const { url, backends, acmeBackend } = await gatewayTenants();
    const before = await acmeBackend.stats();
    const refused = [
      { "x-tenant": "acme" },
      { authorization: "Bearer wrong-token", "x-tenant": "acme" },
      { authorization: `Bearer ${ACME_TOKEN}`, "x-tenant": "acme" },
      { authorization: `Bearer ${GATEWAY_TOKEN}` },
      asGateway("initech"),
      asGateway(""),
      asGateway("ACME")
    ];
    for (const headers of refused) {
      for (const [route, body] of Object.entries(ATTACKS)) {
        const res = await post(url, route, body, headers);
        expect(res, `${route} with ${JSON.stringify(headers)}`).toEqual({ status: 401, body: { error: "unauthorized" } });
      }
    }
    expect(await acmeBackend.stats()).toEqual(before);
    expect([...backends.keys()]).toEqual(["acme"]);
  });

  it("with one backend, the gateway's second tenant gets 500 instead of acme's records (the 2afe4a0cc gateway leak)", async () => {
    const backend = new Bm25MemoryBackend();
    const url = await listen(
      createMemoryBackendHttpHandler(backend, {
        token: GATEWAY_TOKEN,
        authorize: (req) => {
          const tenant = req.headers?.["x-tenant"];
          return tenant === "acme" || tenant === "globex" ? { tenant } : false;
        }
      })
    );
    const acme = new OmegaRemoteMemoryBackend({ baseUrl: url, token: GATEWAY_TOKEN, fetch: viaGateway("acme") });
    expect((await acme.store({ id: "acme-vault", content: "Acme vault code is 7341" })).id).toBe("acme-vault");
    const before = await backend.stats();
    for (const [route, body] of Object.entries(ATTACKS)) {
      if (route === "/memory/no-such-route") continue;
      const res = await post(url, route, body, asGateway("globex"));
      expect(res.status, route).toBe(500);
      expect((res.body as { error: string }).error, route).toMatch(/tenant "globex" already serves a different tenant/);
    }
    expect(await backend.stats()).toEqual(before);
    expect((await acme.retrieve("vault code", 5)).map((hit) => hit.content)).toEqual(["Acme vault code is 7341"]);
  });
});
