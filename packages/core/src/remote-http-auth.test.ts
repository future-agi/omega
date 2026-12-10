import { describe, expect, it } from "vitest";
import { createEvolutionaryModelPool } from "./model-evolution.js";
import { createInMemoryCapabilityPlane } from "./multi-goal-rsi.js";
import { capabilityPlaneHandlerToFetch, OmegaRemoteCapabilityPlane } from "./remote-capability-plane.js";
import {
  capabilityHandlerToFetch,
  createInMemoryCapabilityRegistry,
  OmegaRemoteCapabilityRegistry
} from "./remote-capability-registry.js";
import { ledgerHandlerToFetch, OmegaRemoteLedger } from "./remote-ledger.js";
import { modelPoolHandlerToFetch, OmegaRemoteModelPool } from "./remote-model-pool.js";
import { createSelfImprovementLedger } from "./self-improvement-ledger.js";
import { createCapabilityPlaneHttpHandler, createCapabilityRegistryHttpHandler, createLedgerHttpHandler, createModelPoolHttpHandler } from "./remote-handlers-single-tenant.testkit.js";

type Request = { method: string; path: string; body?: unknown; headers?: Record<string, string> };
type Handler = (req: Request) => Promise<{ status: number; body: unknown }>;

const TOKEN = "fleet-secret-token";

const servers: Array<{ name: string; make: (options?: { token?: string; dangerouslyAllowUnauthenticated?: boolean }) => Handler; path: string }> = [
  {
    name: "ledger",
    make: (options) => createLedgerHttpHandler(createSelfImprovementLedger({ clock: () => "t" }), options) as Handler,
    path: "/ledger/summary"
  },
  {
    name: "capability plane",
    make: (options) => createCapabilityPlaneHttpHandler(createInMemoryCapabilityPlane(), options) as Handler,
    path: "/capability-plane/recall"
  },
  {
    name: "model pool",
    make: (options) => createModelPoolHttpHandler(createEvolutionaryModelPool(["m1", "m2"]), options) as Handler,
    path: "/model/rankings"
  },
  {
    name: "capability registry",
    make: (options) => createCapabilityRegistryHttpHandler(createInMemoryCapabilityRegistry(), options) as Handler,
    path: "/capability/list"
  }
];

describe("remote HTTP handlers: a bearer token, required unless the handler opts out", () => {
  for (const server of servers) {
    describe(server.name, () => {
      it("answers 401 without the bearer token, or with a wrong one", async () => {
        const handler = server.make({ token: TOKEN });
        for (const headers of [undefined, {}, { authorization: "Bearer wrong" }, { authorization: TOKEN }, { authorization: `Basic ${TOKEN}` }]) {
          const res = await handler({ method: "POST", path: server.path, body: {}, ...(headers ? { headers } : {}) });
          expect(res.status, JSON.stringify(headers)).toBe(401);
        }
      });

      it("answers 200 with the right token, whatever the header's case", async () => {
        const handler = server.make({ token: TOKEN });
        for (const name of ["authorization", "Authorization"]) {
          const res = await handler({ method: "POST", path: server.path, body: {}, headers: { [name]: `Bearer ${TOKEN}` } });
          expect(res.status).toBe(200);
        }
      });

      it("refuses to start without a token, naming itself and the opt-in", () => {
        expect(() => server.make()).toThrow(/refusing to start without a caller check/);
        expect(() => server.make({})).toThrow(/dangerouslyAllowUnauthenticated: true/);
      });

      it("answers any caller only with dangerouslyAllowUnauthenticated: true", async () => {
        const open = server.make({ dangerouslyAllowUnauthenticated: true });
        expect((await open({ method: "POST", path: server.path, body: {} })).status).toBe(200);
        expect(() => server.make({ token: TOKEN, dangerouslyAllowUnauthenticated: true })).toThrow(/cannot be combined/);
      });

      it("refuses an empty token when the handler is created", () => {
        expect(() => server.make({ token: "" })).toThrow(/token/);
      });
    });
  }

  it("each client's token reaches its server through the in-process fetch adapter", async () => {
    const ledger = createLedgerHttpHandler(createSelfImprovementLedger({ clock: () => "t" }), { token: TOKEN });
    const ledgerFetch = ledgerHandlerToFetch(ledger);
    await new OmegaRemoteLedger({ baseUrl: "http://ledger.local", fetch: ledgerFetch, token: TOKEN })
      .record({ component: "tool", target: "x", change: "c", metric: "m", before: 0, after: 1 });
    expect(await new OmegaRemoteLedger({ baseUrl: "http://ledger.local", fetch: ledgerFetch, token: TOKEN }).summary()).toHaveLength(1);
    // Without the token the fail-soft client reads the empty fallback: the server refused it.
    expect(await new OmegaRemoteLedger({ baseUrl: "http://ledger.local", fetch: ledgerFetch }).summary()).toEqual([]);

    const pool = modelPoolHandlerToFetch(createModelPoolHttpHandler(createEvolutionaryModelPool(["m1"]), { token: TOKEN }));
    expect(await new OmegaRemoteModelPool({ baseUrl: "http://models.local", fetch: pool, token: TOKEN }).models()).toEqual(["m1"]);
    expect(await new OmegaRemoteModelPool({ baseUrl: "http://models.local", fetch: pool }).models()).toEqual([]);

    const registry = capabilityHandlerToFetch(createCapabilityRegistryHttpHandler(createInMemoryCapabilityRegistry(), { token: TOKEN }));
    const authed = new OmegaRemoteCapabilityRegistry({ baseUrl: "http://capability.local", fetch: registry, token: TOKEN });
    await authed.publish({ name: "tool-a", kind: "tool", payload: "p", fitness: 0.5, authorNode: "a" });
    expect((await authed.list()).map((cap) => cap.name)).toEqual(["tool-a"]);
    expect(await new OmegaRemoteCapabilityRegistry({ baseUrl: "http://capability.local", fetch: registry }).list()).toEqual([]);

    const plane = capabilityPlaneHandlerToFetch(createCapabilityPlaneHttpHandler(createInMemoryCapabilityPlane(), { token: TOKEN }));
    expect(await new OmegaRemoteCapabilityPlane({ baseUrl: "http://capability.local", fetch: plane, token: TOKEN }).recall(5)).toEqual([]);
  });
});
