import { describe, expect, it } from "vitest";
import { createEvolutionaryModelPool } from "./model-evolution.js";
import { createInMemoryCapabilityPlane } from "./multi-goal-rsi.js";
import { capabilityHandlerToFetch, createCapabilityRegistryHttpHandler, createInMemoryCapabilityRegistry, OmegaRemoteCapabilityRegistry } from "./remote-capability-registry.js";
import { capabilityPlaneHandlerToFetch, createCapabilityPlaneHttpHandler, OmegaRemoteCapabilityPlane } from "./remote-capability-plane.js";
import { createLedgerHttpHandler, ledgerHandlerToFetch, OmegaRemoteLedger } from "./remote-ledger.js";
import { createModelPoolHttpHandler, modelPoolHandlerToFetch, OmegaRemoteModelPool } from "./remote-model-pool.js";
import { createSelfImprovementLedger } from "./self-improvement-ledger.js";

// Synthetic credentials only. Each bearer token names one tenant; the handlers must scope everything to it.
const TOKENS: Readonly<Record<string, string>> = { "tok-a": "tenant-a", "tok-b": "tenant-b" };
const authorize = (req: { headers?: Readonly<Record<string, string | undefined>> }) => {
  const header = Object.entries(req.headers ?? {}).find(([k]) => k.toLowerCase() === "authorization")?.[1];
  const tenantId = header === undefined ? undefined : TOKENS[header.replace(/^Bearer\s+/i, "")];
  return tenantId === undefined ? null : { tenantId };
};
const asA = { authorization: "Bearer tok-a" };
const asB = { authorization: "Bearer tok-b" };

interface Rig {
  readonly name: string;
  /** A handler serving one object per tenant; `of(tenant)` is that tenant's object. */
  readonly perTenant: () => { handler: (req: never) => Promise<{ status: number; body: unknown }>; size: (tenant: string) => number };
  /** A handler serving one plain object for `tenantId: "tenant-a"`. */
  readonly single: () => { handler: (req: never) => Promise<{ status: number; body: unknown }>; size: () => number };
  readonly write: (headers?: Record<string, string>) => { method: string; path: string; body: unknown; headers?: Record<string, string> };
  readonly read: (headers?: Record<string, string>) => { method: string; path: string; body: unknown; headers?: Record<string, string> };
}

const RIGS: Rig[] = [
  {
    name: "model pool",
    perTenant: () => {
      const pools = new Map<string, ReturnType<typeof createEvolutionaryModelPool>>();
      const handler = createModelPoolHttpHandler(
        ((tenant: string) => { const p = createEvolutionaryModelPool(["m1"], { learningRate: 0.5 }); pools.set(tenant, p); return p; }) as never,
        { authorize } as never
      );
      return { handler: handler as never, size: (t) => (pools.get(t)?.rankings().find((r) => r.id === "m1")?.trials ?? 0) };
    },
    single: () => {
      const pool = createEvolutionaryModelPool(["m1"], { learningRate: 0.5 });
      return { handler: createModelPoolHttpHandler(pool, { authorize, tenantId: "tenant-a" } as never) as never, size: () => pool.rankings().find((r) => r.id === "m1")?.trials ?? 0 };
    },
    write: (headers) => ({ method: "POST", path: "/model/record", body: { id: "m1", score: 1 }, ...(headers ? { headers } : {}) }),
    read: (headers) => ({ method: "POST", path: "/model/rankings", body: {}, ...(headers ? { headers } : {}) }),
  },
  {
    name: "ledger",
    perTenant: () => {
      const ledgers = new Map<string, ReturnType<typeof createSelfImprovementLedger>>();
      const handler = createLedgerHttpHandler(
        ((tenant: string) => { const l = createSelfImprovementLedger(); ledgers.set(tenant, l); return l; }) as never,
        { authorize } as never
      );
      return { handler: handler as never, size: (t) => ledgers.get(t)?.summary().reduce((n, s) => n + s.improvements, 0) ?? 0 };
    },
    single: () => {
      const ledger = createSelfImprovementLedger();
      return { handler: createLedgerHttpHandler(ledger, { authorize, tenantId: "tenant-a" } as never) as never, size: () => ledger.summary().reduce((n, s) => n + s.improvements, 0) };
    },
    write: (headers) => ({ method: "POST", path: "/ledger/record", body: { component: "tool", target: "x", change: "c", metric: "m", before: 0, after: 1 }, ...(headers ? { headers } : {}) }),
    read: (headers) => ({ method: "POST", path: "/ledger/summary", body: {}, ...(headers ? { headers } : {}) }),
  },
  {
    name: "capability plane",
    perTenant: () => {
      const planes = new Map<string, ReturnType<typeof createInMemoryCapabilityPlane>>();
      const handler = createCapabilityPlaneHttpHandler(
        ((tenant: string) => { const p = createInMemoryCapabilityPlane(); planes.set(tenant, p); return p; }) as never,
        { authorize } as never
      );
      return { handler: handler as never, size: (t) => planes.get(t)?.all().length ?? 0 };
    },
    single: () => {
      const plane = createInMemoryCapabilityPlane();
      return { handler: createCapabilityPlaneHttpHandler(plane, { authorize, tenantId: "tenant-a" } as never) as never, size: () => plane.all().length };
    },
    write: (headers) => ({ method: "POST", path: "/capability-plane/publish", body: { capability: { id: "c1", goalId: "g", name: "n", payload: "p", fitness: 0.5 } }, ...(headers ? { headers } : {}) }),
    read: (headers) => ({ method: "POST", path: "/capability-plane/recall", body: { limit: 10 }, ...(headers ? { headers } : {}) }),
  },
  {
    name: "capability registry",
    perTenant: () => {
      const regs = new Map<string, ReturnType<typeof createInMemoryCapabilityRegistry>>();
      const handler = createCapabilityRegistryHttpHandler(
        ((tenant: string) => { const r = createInMemoryCapabilityRegistry(); regs.set(tenant, r); return r; }) as never,
        { authorize } as never
      );
      return { handler: handler as never, size: (t) => regs.get(t)?.size() ?? 0 };
    },
    single: () => {
      const reg = createInMemoryCapabilityRegistry();
      return { handler: createCapabilityRegistryHttpHandler(reg, { authorize, tenantId: "tenant-a" } as never) as never, size: () => reg.size() };
    },
    write: (headers) => ({ method: "POST", path: "/capability/publish", body: { name: "n", kind: "tool", payload: "p", fitness: 0.5 }, ...(headers ? { headers } : {}) }),
    read: (headers) => ({ method: "POST", path: "/capability/list", body: {}, ...(headers ? { headers } : {}) }),
  },
];

describe.each(RIGS)("fleet handler tenancy: $name", (rig) => {
  it("a request without a valid caller is refused 401 and touches nothing", async () => {
    const { handler, size } = rig.single();
    for (const headers of [undefined, { authorization: "Bearer nope" }]) {
      const res = await handler(rig.write(headers) as never);
      expect(res.status).toBe(401);
      expect(JSON.stringify(res.body)).not.toContain("tenant-a");
    }
    expect(size()).toBe(0);
    const { handler: h2, size: size2 } = rig.perTenant();
    expect((await h2(rig.write() as never)).status).toBe(401);
    expect(size2("tenant-a")).toBe(0);
  });

  it("a caller of tenant A cannot read or write tenant B's entries (403, nothing changed)", async () => {
    const { handler, size } = rig.single(); // serves tenant-a only
    const write = await handler(rig.write(asB) as never);
    const read = await handler(rig.read(asB) as never);
    expect(write.status).toBe(403);
    expect(read.status).toBe(403);
    expect(size()).toBe(0);
    // Per-tenant objects: what A writes, B never sees.
    const rigged = rig.perTenant();
    expect((await rigged.handler(rig.write(asA) as never)).status).toBe(200);
    expect(rigged.size("tenant-a")).toBe(1);
    const readB = await rigged.handler(rig.read(asB) as never);
    expect(readB.status).toBe(200);
    expect(rigged.size("tenant-b")).toBe(0);
    expect(JSON.stringify(readB.body)).not.toMatch(/"(n|x|c1|m1)"[^]*trials":[1-9]/);
  });

  it("the same tenant still works", async () => {
    const { handler, size } = rig.single();
    expect((await handler(rig.write(asA) as never)).status).toBe(200);
    expect((await handler(rig.read(asA) as never)).status).toBe(200);
    expect(size()).toBeGreaterThan(0);
  });

  it("the error bodies are value-free", async () => {
    const { handler } = rig.single();
    const bodies = JSON.stringify([
      (await handler(rig.write() as never)).body,
      (await handler(rig.write({ authorization: "Bearer tok-zzz" }) as never)).body,
      (await handler(rig.write(asB) as never)).body,
    ]);
    for (const secret of ["tok-a", "tok-b", "tok-zzz", "tenant-a", "tenant-b"]) expect(bodies).not.toContain(secret);
  });
});

describe("clients send the credential and no other secret", () => {
  it("every client call carries authorization: Bearer <token> and content-type only", async () => {
    const seen: Array<Record<string, string> | undefined> = [];
    const spy = async (_url: string, init?: { headers?: Record<string, string> }) => {
      seen.push(init?.headers);
      return { ok: true, status: 200, json: async () => ({}), text: async () => "{}" };
    };
    const base = { baseUrl: "http://x.local", fetch: spy as never, token: "tok-a" };
    await new OmegaRemoteModelPool(base).select();
    await new OmegaRemoteLedger(base).summary();
    await new OmegaRemoteCapabilityPlane(base).recall(1);
    await new OmegaRemoteCapabilityRegistry(base).list();
    expect(seen.length).toBeGreaterThanOrEqual(4);
    for (const headers of seen) {
      expect(Object.keys(headers ?? {}).map((k) => k.toLowerCase()).sort()).toEqual(["authorization", "content-type"]);
      expect(headers?.["authorization"]).toBe("Bearer tok-a");
    }
  });
});

describe("startup refusals", () => {
  const pool = () => createEvolutionaryModelPool(["m1"]);
  it("a token alone no longer starts a handler: authorize is required", () => {
    expect(() => createModelPoolHttpHandler(pool(), { token: "tok-a", tenantId: "tenant-a" } as never)).toThrow(/authorize/);
    expect(() => createLedgerHttpHandler(createSelfImprovementLedger(), { token: "tok-a", tenantId: "tenant-a" } as never)).toThrow(/authorize/);
    expect(() => createCapabilityPlaneHttpHandler(createInMemoryCapabilityPlane(), { token: "tok-a", tenantId: "tenant-a" } as never)).toThrow(/authorize/);
    expect(() => createCapabilityRegistryHttpHandler(createInMemoryCapabilityRegistry(), { token: "tok-a", tenantId: "tenant-a" } as never)).toThrow(/authorize/);
  });
  it("a plain object with authorize but no tenantId is refused at start", () => {
    expect(() => createModelPoolHttpHandler(pool(), { authorize } as never)).toThrow(/tenantId/);
  });
  it("one object returned for two tenants is refused, nothing written", async () => {
    const shared = pool();
    const handler = createModelPoolHttpHandler((() => shared) as never, { authorize } as never);
    const first = await handler({ method: "POST", path: "/model/record", body: { id: "m1", score: 1 }, headers: asA });
    const second = await handler({ method: "POST", path: "/model/record", body: { id: "m1", score: 1 }, headers: asB });
    expect(first.status).toBe(200);
    expect(second.status).not.toBe(200);
    expect(shared.rankings().find((r) => r.id === "m1")?.trials).toBe(1);
  });
  it("two concurrent first requests for one tenant open its object once (fi-security P3)", async () => {
    let opens = 0;
    const handler = createModelPoolHttpHandler(
      (async () => { opens += 1; await new Promise((r) => setTimeout(r, 5)); return pool(); }) as never, { authorize } as never);
    const [x, y] = await Promise.all([
      handler({ method: "POST", path: "/model/record", body: { id: "m1", score: 1 }, headers: asA }),
      handler({ method: "POST", path: "/model/record", body: { id: "m1", score: 1 }, headers: asA }),
    ]);
    expect([x.status, y.status]).toEqual([200, 200]);
    expect(opens).toBe(1);
    const rankings = await handler({ method: "POST", path: "/model/rankings", body: {}, headers: asA });
    expect((rankings.body as Array<{ id: string; trials: number }>).find((r) => r.id === "m1")?.trials).toBe(2);
  });
  it("end to end through the adapters, two tenants stay apart", async () => {
    const pools = new Map<string, ReturnType<typeof createEvolutionaryModelPool>>();
    const handler = createModelPoolHttpHandler(
      ((t: string) => { if (!pools.has(t)) pools.set(t, pool()); return pools.get(t)!; }) as never, { authorize } as never);
    const fetchImpl = modelPoolHandlerToFetch(handler);
    const a = new OmegaRemoteModelPool({ baseUrl: "http://models.local", fetch: fetchImpl, token: "tok-a" });
    const b = new OmegaRemoteModelPool({ baseUrl: "http://models.local", fetch: fetchImpl, token: "tok-b" });
    await a.recordOutcome("m1", 1);
    expect(pools.get("tenant-a")?.rankings()[0]?.trials).toBe(1);
    expect((await b.rankings())[0]?.trials).toBe(0);
    void capabilityHandlerToFetch; void capabilityPlaneHandlerToFetch; void ledgerHandlerToFetch;
  });
});
