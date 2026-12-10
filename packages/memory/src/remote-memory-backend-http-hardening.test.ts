/**
 * S10b, attacked over real HTTP. The memory HTTP handler runs on a `node:http` server on 127.0.0.1 and is called with
 * the global `fetch` and with `OmegaRemoteMemoryBackend`, as in remote-memory-backend-http-attacks.test.ts. Two
 * defects that S3 (a5ed121a6) left are fixed here by the rule the four fleet handlers in core follow (S10a):
 *
 * - An option that existed only on a polluted `Object.prototype` counted. With
 *   `Object.prototype.dangerouslyAllowUnauthenticated = true`, a handler created with no options served every caller;
 *   a polluted `token`, `tenantTokens` or `authorize` keyed or opened it, or locked out the deployer's own callers;
 *   and a polluted `tenant` named a tenant for a caller admitted without one (an `authorize` verdict `{}` or `true`),
 *   reaching that tenant's backend, or claimed a one-backend handler's backend so that its answers became 500s.
 * - A `token` or a `tenantTokens` value with whitespace at either end, or with a character an HTTP header cannot
 *   carry, started a handler. With a trailing newline or space, or only whitespace, no caller could ever match it,
 *   so the fail-soft clients silently read nothing.
 *
 * What is covered is a value set on `Object.prototype`: data, or an `authorize`. Code that can put another function
 * there (a `then`, say) already runs in the process, and no handler can check it.
 *
 * An option inherited from any other prototype (a class instance, `Object.create(policy)`, a getter, a Proxy's `get`
 * trap) still counts, and a polluted `get`, `set` or `value`, which a property descriptor would inherit, changes nothing.
 *
 * After the second verification: when the options are a Proxy (or inherit from one) that does not have an option as
 * its own property while `Object.prototype` has one of that name, the handler cannot tell which of the two the trap
 * answers from, so it refuses to start, naming the option, as the fleet handlers do. Before, it dropped the option
 * without asking the trap: one pollution while it was created let an anonymous caller past a gateway's token, or the
 * token holder past a read-only `authorize`. An `authorize` verdict that is such a Proxy refuses the caller.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { Bm25MemoryBackend } from "./memory-backend.js";
import { withoutGeneratedTokens } from "./testing/strip-generated-tokens.js";
import {
  createMemoryBackendHttpHandler,
  OmegaRemoteMemoryBackend,
  type MemoryBackendHttpHandlerOptions,
  type MemoryHttpRequest,
  type MemoryHttpResponse
} from "./remote-memory-backend.js";

const NAME = "createMemoryBackendHttpHandler";
const FLEET_TOKEN = "fleet-token-5e1d0c9b8a7f6e5d";
const ACME_TOKEN = "acme-tenant-token-0b6f8d3e5a1c4f27";
const GLOBEX_TOKEN = "globex-tenant-token-7d2a9c41e8b35f60";
const GATEWAY_TOKEN = "gateway-token-2c4e6a8b0d1f3e5a";
const ATTACKER_TOKEN = "attacker-token-9e4b1c7a2d5f8e30";
const STORE = { item: { id: "planted", content: "attacker was here" } };
const RECALL = { query: "acme vault code 7341", k: 50 };
/** The start of the refusal for an option a Proxy may answer from a polluted Object.prototype, as a pattern. */
const UNREADABLE = (key: string) =>
  `refusing to start: the options are a Proxy, or inherit from one, that does not have \`${key}\` as its own property, and Object\\.prototype has a property of that name`;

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
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

/** Set `values` on `Object.prototype` for the duration of `body` only (a stand-in for a pollution bug elsewhere). */
async function withPollutedPrototype<T>(values: Record<string, unknown>, body: () => Promise<T> | T): Promise<T> {
  const proto = Object.prototype as unknown as Record<string, unknown>;
  for (const key of Object.keys(values)) {
    if (Object.prototype.hasOwnProperty.call(proto, key)) throw new Error(`Object.prototype.${key} is already set`);
  }
  try {
    for (const [key, value] of Object.entries(values)) proto[key] = value;
    return await body();
  } finally {
    for (const key of Object.keys(values)) delete proto[key];
  }
}

/** A backend per tenant that records which tenants it opened. */
function perTenant() {
  const opened = new Map<string, Bm25MemoryBackend>();
  const open = (tenant: string) => {
    const backend = new Bm25MemoryBackend();
    opened.set(tenant, backend);
    return backend;
  };
  return { opened, open };
}

/** A gateway's request for one of its users: its own token, and the user's tenant in `x-tenant`. */
const asGateway = (tenant?: string) => ({ ...bearer(GATEWAY_TOKEN), ...(tenant === undefined ? {} : { "x-tenant": tenant }) });
const viaGateway = (tenant: string) => (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) =>
  fetch(url, { ...init, headers: { ...init?.headers, "x-tenant": tenant } });

const POLLUTIONS: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
  ["dangerouslyAllowUnauthenticated: true", { dangerouslyAllowUnauthenticated: true }],
  ["an attacker's token", { token: ATTACKER_TOKEN }],
  ["tenantTokens naming the attacker's token", { tenantTokens: { intruder: ATTACKER_TOKEN } }],
  ["an authorize that admits everyone", { authorize: () => true }],
  ["an authorize that names a tenant", { authorize: () => ({ tenant: "acme" }) }],
  [
    "all of them",
    { dangerouslyAllowUnauthenticated: true, token: ATTACKER_TOKEN, tenantTokens: { intruder: ATTACKER_TOKEN }, authorize: () => true }
  ]
];

describe("a polluted Object.prototype: an option that exists only there never counts", () => {
  it("created with no options, {} or a plain class instance, it still refuses to start: pollution never opens or keys it", async () => {
    class Plain {}
    const outcomes: string[] = [];
    for (const [label, values] of POLLUTIONS) {
      for (const [shape, options] of [["no options", undefined], ["{}", {}], ["new Plain()", new Plain()]] as const) {
        for (const kind of ["one backend", "(tenant) => backend"] as const) {
          const outcome = await withPollutedPrototype(values, async () => {
            const backend = new Bm25MemoryBackend();
            let handler: (req: MemoryHttpRequest) => Promise<MemoryHttpResponse>;
            try {
              handler = createMemoryBackendHttpHandler(kind === "one backend" ? backend : () => backend, options);
            } catch (error) {
              return String(error);
            }
            // Reached only when the handler started on the polluted options: show what an attacker got.
            const url = await listen(handler);
            const anonymous = (await post(url, "/memory/store", STORE)).status;
            const attacker = (await post(url, "/memory/store", STORE, bearer(ATTACKER_TOKEN))).status;
            const records = (await backend.stats()).count;
            return `STARTED: anonymous store -> ${anonymous}, Bearer <attacker's token> -> ${attacker}, records ${records}`;
          });
          outcomes.push(`${label}, ${shape}, ${kind}: ${outcome}`);
        }
      }
    }
    expect(outcomes).toHaveLength(POLLUTIONS.length * 6);
    const refused = new RegExp(`: Error: ${NAME}: refusing to start without a caller check\\.`);
    expect(outcomes.filter((outcome) => !refused.test(outcome))).toEqual([]);
  });

  it("with its own check, a polluted Object.prototype neither opens it nor locks its callers out, over HTTP", async () => {
    // An own token next to a polluted opt-in: it starts and checks the token (before: "cannot be combined").
    await withPollutedPrototype({ dangerouslyAllowUnauthenticated: true }, async () => {
      const backend = new Bm25MemoryBackend();
      const url = await listen(createMemoryBackendHttpHandler(backend, { token: FLEET_TOKEN }));
      expect((await post(url, "/memory/store", STORE)).status).toBe(401);
      expect((await new OmegaRemoteMemoryBackend({ baseUrl: url, token: FLEET_TOKEN }).store({ content: "fleet note" })).id).not.toBe("");
      expect((await backend.stats()).count).toBe(1);
    });
    // Own tenantTokens next to a polluted token or opt-in: each tenant's token works (before: "not both").
    for (const values of [{ token: ATTACKER_TOKEN }, { dangerouslyAllowUnauthenticated: true }]) {
      await withPollutedPrototype(values, async () => {
        const { opened, open } = perTenant();
        const url = await listen(createMemoryBackendHttpHandler(open, { tenantTokens: { acme: ACME_TOKEN, globex: GLOBEX_TOKEN } }));
        expect((await post(url, "/memory/store", STORE, bearer(ATTACKER_TOKEN))).status).toBe(401);
        expect((await post(url, "/memory/store", STORE)).status).toBe(401);
        expect((await post(url, "/memory/stats", {}, bearer(ACME_TOKEN))).status).toBe(200);
        expect([...opened.keys()]).toEqual(["acme"]);
      });
    }
    // An own authorize next to a polluted token: the gateway's key alone admits, the attacker's token alone does not.
    await withPollutedPrototype({ token: ATTACKER_TOKEN }, async () => {
      const backend = new Bm25MemoryBackend();
      const byKey = { authorize: (req: MemoryHttpRequest) => req.headers?.["x-gateway-key"] === "k-2c9f" };
      const url = await listen(createMemoryBackendHttpHandler(backend, byKey));
      expect((await post(url, "/memory/store", STORE, bearer(ATTACKER_TOKEN))).status).toBe(401);
      expect((await backend.stats()).count).toBe(0);
      expect((await post(url, "/memory/stats", {}, { "x-gateway-key": "k-2c9f" })).status).toBe(200);
    });
    // An own token next to a polluted authorize that refuses everyone: the token holder is still served.
    await withPollutedPrototype({ authorize: () => false }, async () => {
      const url = await listen(createMemoryBackendHttpHandler(new Bm25MemoryBackend(), { token: FLEET_TOKEN }));
      expect((await post(url, "/memory/stats", {}, bearer(FLEET_TOKEN))).status).toBe(200);
    });
  });

  it("an authorize verdict whose tenant exists only on Object.prototype refuses the caller, and opens no backend", async () => {
    const { opened, open } = perTenant();
    const handler = createMemoryBackendHttpHandler(open, {
      token: GATEWAY_TOKEN,
      // A refusal written as an empty object (outside the declared type, as plain JavaScript may return): it names no tenant.
      authorize: ((req: MemoryHttpRequest) =>
        req.headers?.["x-tenant"] === "acme" ? { tenant: "acme" } : {}) as NonNullable<MemoryBackendHttpHandlerOptions["authorize"]>
    });
    const url = await listen(handler);
    await post(url, "/memory/store", { item: { id: "acme-vault", content: "Acme vault code is 7341" } }, asGateway("acme"));
    const stranger = await withPollutedPrototype({ tenant: "acme" }, async () => post(url, "/memory/retrieve", RECALL, asGateway()));
    expect(stranger).toEqual({ status: 401, body: { error: "unauthorized" } });
    expect([...opened.keys()]).toEqual(["acme"]);
    expect((await post(url, "/memory/retrieve", RECALL, asGateway("acme"))).body).toEqual([expect.objectContaining({ id: "acme-vault" })]);
  });

  it("a pollution after creation changes nothing", async () => {
    const backend = new Bm25MemoryBackend();
    const url = await listen(createMemoryBackendHttpHandler(backend, { token: FLEET_TOKEN }));
    const replies = await withPollutedPrototype(
      {
        dangerouslyAllowUnauthenticated: true,
        token: ATTACKER_TOKEN,
        tenantTokens: { intruder: ATTACKER_TOKEN },
        authorize: () => false,
        tenant: "acme"
      },
      async () => [
        (await post(url, "/memory/store", STORE)).status,
        (await post(url, "/memory/store", STORE, bearer(ATTACKER_TOKEN))).status,
        (await post(url, "/memory/stats", {}, bearer(FLEET_TOKEN))).status
      ]
    );
    expect(replies).toEqual([401, 401, 200]);
    // And after it ends: the backend served the token holder during the pollution, and still does (not 500).
    expect(await post(url, "/memory/stats", {}, bearer(FLEET_TOKEN))).toEqual({ status: 200, body: expect.objectContaining({ count: 0 }) });
    expect((await backend.stats()).count).toBe(0);
  });

  it("a backend per tenant: a caller that authorize admits with true is refused, not served as a polluted tenant, over HTTP", async () => {
    const { opened, open } = perTenant();
    // A session store: acme's user names its tenant; an operator session is admitted with no tenant (`true`).
    const sessions = new Map<string, true | { tenant: string }>([["s-acme", { tenant: "acme" }], ["s-ops", true]]);
    const url = await listen(createMemoryBackendHttpHandler(open, { authorize: (req) => sessions.get(req.headers?.["x-session"] ?? "") ?? false }));
    const acmeVault = { item: { id: "acme-vault", content: "Acme vault code is 7341" } };
    expect((await post(url, "/memory/store", acmeVault, { "x-session": "s-acme" })).status).toBe(200);
    expect(await post(url, "/memory/retrieve", RECALL, { "x-session": "s-ops" })).toEqual({ status: 401, body: { error: "unauthorized" } });
    const ops = await withPollutedPrototype({ tenant: "acme" }, async () => post(url, "/memory/retrieve", RECALL, { "x-session": "s-ops" }));
    expect(ops).toEqual({ status: 401, body: { error: "unauthorized" } });
    // A gateway's token next to an authorize that admits its tenantless requests with true: the same.
    const gateway = await listen(
      createMemoryBackendHttpHandler(open, {
        token: GATEWAY_TOKEN,
        authorize: (req) => {
          const tenant = req.headers?.["x-tenant"];
          return tenant === undefined ? true : { tenant };
        }
      })
    );
    const tenantless = await withPollutedPrototype({ tenant: "acme" }, async () => post(gateway, "/memory/retrieve", RECALL, asGateway()));
    expect(tenantless).toEqual({ status: 401, body: { error: "unauthorized" } });
    expect([...opened.keys()]).toEqual(["acme"]);
  });

  it("tenantTokens with an authorize that answers true: a polluted tenant locks no tenant out", async () => {
    const { opened, open } = perTenant();
    const url = await listen(createMemoryBackendHttpHandler(open, { tenantTokens: { acme: ACME_TOKEN, globex: GLOBEX_TOKEN }, authorize: () => true }));
    const replies = await withPollutedPrototype({ tenant: "acme" }, async () => [
      (await post(url, "/memory/stats", {}, bearer(GLOBEX_TOKEN))).status,
      (await post(url, "/memory/stats", {}, bearer(ACME_TOKEN))).status
    ]);
    expect(replies).toEqual([200, 200]);
    expect([...opened.keys()].sort()).toEqual(["acme", "globex"]);
  });

  it("one backend: a polluted tenant, during or before the first request, never turns the handler's answers into 500s", async () => {
    const outcomes: string[] = [];
    for (const options of [{ token: FLEET_TOKEN }, { dangerouslyAllowUnauthenticated: true as const }]) {
      const label = "token" in options ? "token" : "dangerouslyAllowUnauthenticated";
      const during = await listen(createMemoryBackendHttpHandler(new Bm25MemoryBackend(), options));
      const first = (await post(during, "/memory/stats", {}, bearer(FLEET_TOKEN))).status;
      const polluted = (await withPollutedPrototype({ tenant: "acme" }, async () => post(during, "/memory/stats", {}, bearer(FLEET_TOKEN)))).status;
      outcomes.push(`${label}, served first: ${first}, then during the pollution: ${polluted}`);
      const before = await listen(createMemoryBackendHttpHandler(new Bm25MemoryBackend(), options));
      const atFirst = (await withPollutedPrototype({ tenant: "acme" }, async () => post(before, "/memory/stats", {}, bearer(FLEET_TOKEN)))).status;
      const after = (await post(before, "/memory/stats", {}, bearer(FLEET_TOKEN))).status;
      outcomes.push(`${label}, polluted at the first request: ${atFirst}, then after it ended: ${after}`);
    }
    expect(outcomes).toEqual([
      "token, served first: 200, then during the pollution: 200",
      "token, polluted at the first request: 200, then after it ended: 200",
      "dangerouslyAllowUnauthenticated, served first: 200, then during the pollution: 200",
      "dangerouslyAllowUnauthenticated, polluted at the first request: 200, then after it ended: 200"
    ]);
  });

  it("a polluted get, set or value on Object.prototype, which a property descriptor would inherit, neither stops nor opens it", async () => {
    const outcomes: string[] = [];
    for (const key of ["get", "set", "value"]) {
      for (const [label, options] of [
        ["token", { token: FLEET_TOKEN }],
        ["tenantTokens", { tenantTokens: { acme: FLEET_TOKEN } }]
      ] as const) {
        const backend = new Bm25MemoryBackend();
        let handler: (req: MemoryHttpRequest) => Promise<MemoryHttpResponse>;
        try {
          handler = await withPollutedPrototype({ [key]: "x" }, () => createMemoryBackendHttpHandler(backend, options));
        } catch (error) {
          outcomes.push(`${key} = "x", own ${label}: ${String(error)}`);
          continue;
        }
        const url = await listen(handler);
        const anonymous = (await post(url, "/memory/store", STORE)).status;
        const holder = (await post(url, "/memory/stats", {}, bearer(FLEET_TOKEN))).status;
        outcomes.push(`${key} = "x", own ${label}: anonymous ${anonymous}, holder ${holder}, records ${(await backend.stats()).count}`);
      }
      const unset = await withPollutedPrototype({ [key]: "x" }, () => {
        try {
          createMemoryBackendHttpHandler(new Bm25MemoryBackend());
          return "STARTED";
        } catch (error) {
          return new RegExp(`^Error: ${NAME}: refusing to start without a caller check\\.`).test(String(error)) ? "refused: no caller check" : String(error);
        }
      });
      outcomes.push(`${key} = "x", no options: ${unset}`);
    }
    expect(outcomes).toEqual(
      ["get", "set", "value"].flatMap((key) => [
        `${key} = "x", own token: anonymous 401, holder 200, records 0`,
        `${key} = "x", own tenantTokens: anonymous 401, holder 200, records 0`,
        `${key} = "x", no options: refused: no caller check`
      ])
    );
    // A function on Object.prototype.get that names the attacker's token, there when the handler is created, never keys
    // the handler to it. (Requests go after the pollution ends: node's own HTTP code reads property descriptors too.)
    const keyed = await withPollutedPrototype({ get: () => ATTACKER_TOKEN }, () => createMemoryBackendHttpHandler(new Bm25MemoryBackend(), { token: FLEET_TOKEN }));
    const keyedUrl = await listen(keyed);
    expect([(await post(keyedUrl, "/memory/stats", {}, bearer(FLEET_TOKEN))).status, (await post(keyedUrl, "/memory/stats", {}, bearer(ATTACKER_TOKEN))).status]).toEqual([
      200, 401
    ]);
    // An option given as a setter alone has no value, whatever Object.prototype.value says: no check, so it refuses to start.
    await expect(
      withPollutedPrototype({ value: ATTACKER_TOKEN }, () =>
        createMemoryBackendHttpHandler(new Bm25MemoryBackend(), {
          set token(_value: string) {
            // a setter alone: reading the option gives undefined
          }
        } as MemoryBackendHttpHandlerOptions)
      )
    ).rejects.toThrow(/refusing to start without a caller check/);
    // A running handler whose authorize returns { tenant }, called in process while a polluted get is there: the caller
    // is admitted as its tenant, as without the pollution.
    const tenants = perTenant();
    const running = createMemoryBackendHttpHandler(tenants.open, { authorize: () => ({ tenant: "acme" }) });
    const reply = await withPollutedPrototype({ get: "x" }, () => running({ method: "POST", path: "/memory/stats", body: {} }));
    expect(reply.status).toBe(200);
    expect([...tenants.opened.keys()]).toEqual(["acme"]);
  });

  it("options a Proxy supplies through its get trap count, and a Proxy forwarding to Object.prototype brings in no pollution", async () => {
    // Every option from the trap, over an empty target (the shape of some configuration libraries).
    const supplied: Record<string, unknown> = { token: FLEET_TOKEN };
    const fromTrap = new Proxy({}, { get: (_target, key) => (typeof key === "string" && Object.hasOwn(supplied, key) ? supplied[key] : undefined) });
    const keyedUrl = await listen(createMemoryBackendHttpHandler(new Bm25MemoryBackend(), fromTrap as MemoryBackendHttpHandlerOptions));
    expect((await post(keyedUrl, "/memory/stats", {})).status).toBe(401);
    expect((await post(keyedUrl, "/memory/stats", {}, bearer(FLEET_TOKEN))).status).toBe(200);
    // A refusing authorize from the trap, next to the target's own token, applies: the token holder is refused.
    const refuse = () => false;
    const guarded = new Proxy({ token: FLEET_TOKEN }, { get: (target, key) => (key === "authorize" ? refuse : Reflect.get(target, key)) });
    const guardedUrl = await listen(createMemoryBackendHttpHandler(new Bm25MemoryBackend(), guarded as MemoryBackendHttpHandlerOptions));
    expect((await post(guardedUrl, "/memory/stats", {}, bearer(FLEET_TOKEN))).status).toBe(401);
    // A Proxy that forwards every read to its empty target never brings in an option that exists only on Object.prototype:
    // the handler cannot tell what the trap answers from, so it refuses to start, naming the first such option.
    const forwarding = new Proxy({}, { get: (target, key) => Reflect.get(target, key) });
    for (const kind of ["one backend", "(tenant) => backend"] as const) {
      const backend = new Bm25MemoryBackend();
      await expect(
        withPollutedPrototype(
          { dangerouslyAllowUnauthenticated: true, token: ATTACKER_TOKEN, tenantTokens: { intruder: ATTACKER_TOKEN }, authorize: () => true },
          () => createMemoryBackendHttpHandler(kind === "one backend" ? backend : () => backend, forwarding)
        )
      ).rejects.toThrow(new RegExp(`^${NAME}: ${UNREADABLE("token")}`));
    }
    // With a check of its own on the target, under a pollution of another option: it refuses too, and never opens.
    const ownToken = new Proxy({ token: FLEET_TOKEN }, { get: (target, key) => Reflect.get(target, key) });
    await expect(withPollutedPrototype({ authorize: () => true }, () => createMemoryBackendHttpHandler(new Bm25MemoryBackend(), ownToken))).rejects.toThrow(
      new RegExp(`^${NAME}: ${UNREADABLE("authorize")}`)
    );
    // Without the pollution, the same Proxy starts and checks the token.
    const ownTokenUrl = await listen(createMemoryBackendHttpHandler(new Bm25MemoryBackend(), ownToken));
    expect((await post(ownTokenUrl, "/memory/stats", {})).status).toBe(401);
    expect((await post(ownTokenUrl, "/memory/stats", {}, bearer(FLEET_TOKEN))).status).toBe(200);
  });

  it("an inherited policy still counts: a class instance whose authorize uses `this`, Object.create, getters, over HTTP", async () => {
    // A gateway policy as a class: its token is a field, its tenant list is read through `this`.
    class GatewayPolicy {
      readonly token = GATEWAY_TOKEN;
      readonly tenants = new Set(["acme", "globex"]);
      authorize(req: MemoryHttpRequest): { tenant: string } | false {
        const tenant = req.headers?.["x-tenant"];
        return tenant !== undefined && this.tenants.has(tenant) ? { tenant } : false;
      }
    }
    const tenants = perTenant();
    const policy = new GatewayPolicy();
    const url = await listen(createMemoryBackendHttpHandler(tenants.open, policy as MemoryBackendHttpHandlerOptions));
    const acme = new OmegaRemoteMemoryBackend({ baseUrl: url, token: GATEWAY_TOKEN, fetch: viaGateway("acme") });
    const globex = new OmegaRemoteMemoryBackend({ baseUrl: url, token: GATEWAY_TOKEN, fetch: viaGateway("globex") });
    expect((await acme.store({ id: "acme-vault", content: "Acme vault code is 7341" })).id).toBe("acme-vault");
    expect(await globex.retrieve(RECALL.query, RECALL.k)).toEqual([]);
    expect((await post(url, "/memory/stats", {}, asGateway("initech"))).status).toBe(401);
    expect([...tenants.opened.keys()]).toEqual(["acme", "globex"]);
    // What authorize reads through `this` is read on each request (a tenant added later is admitted), while
    // replacing an option itself after creation changes nothing.
    policy.tenants.add("initech");
    expect((await post(url, "/memory/stats", {}, asGateway("initech"))).status).toBe(200);
    policy.authorize = () => ({ tenant: "acme" });
    (policy as { token: string }).token = ATTACKER_TOKEN;
    expect((await post(url, "/memory/stats", {}, { ...bearer(ATTACKER_TOKEN), "x-tenant": "acme" })).status).toBe(401);
    expect((await post(url, "/memory/stats", {}, asGateway("umbrella"))).status).toBe(401);
    expect((await post(url, "/memory/retrieve", RECALL, asGateway("acme"))).body).toEqual([expect.objectContaining({ id: "acme-vault" })]);

    // tenantTokens inherited through Object.create, and a token given by a getter (read once, with the options as `this`).
    const inherited = perTenant();
    const inheritedUrl = await listen(
      createMemoryBackendHttpHandler(
        inherited.open,
        Object.create({ tenantTokens: { acme: ACME_TOKEN, globex: GLOBEX_TOKEN } }) as MemoryBackendHttpHandlerOptions
      )
    );
    expect((await post(inheritedUrl, "/memory/stats", {}, bearer(GLOBEX_TOKEN))).status).toBe(200);
    expect((await post(inheritedUrl, "/memory/stats", {}, bearer(ATTACKER_TOKEN))).status).toBe(401);
    let reads = 0;
    const secretFile = { contents: FLEET_TOKEN };
    const getterUrl = await listen(
      createMemoryBackendHttpHandler(new Bm25MemoryBackend(), {
        secretFile,
        get token(): string {
          reads += 1;
          return (this as { secretFile: { contents: string } }).secretFile.contents;
        }
      } as MemoryBackendHttpHandlerOptions)
    );
    expect((await post(getterUrl, "/memory/stats", {}, bearer(FLEET_TOKEN))).status).toBe(200);
    expect((await post(getterUrl, "/memory/stats", {}, bearer(ATTACKER_TOKEN))).status).toBe(401);
    expect(reads).toBe(1);
    // A getter on a class's prototype runs with the options object as `this`, so it reads that instance's own field.
    class FromSecretStore {
      constructor(private readonly secret: string) {}
      get token(): string {
        return this.secret;
      }
    }
    const classUrl = await listen(createMemoryBackendHttpHandler(new Bm25MemoryBackend(), new FromSecretStore(FLEET_TOKEN) as MemoryBackendHttpHandlerOptions));
    expect((await post(classUrl, "/memory/stats", {}, bearer(FLEET_TOKEN))).status).toBe(200);
    expect((await post(classUrl, "/memory/stats", {}, bearer(ATTACKER_TOKEN))).status).toBe(401);

    // An inherited opt-in counts, so next to a check it is refused, as an own one is.
    expect(() =>
      createMemoryBackendHttpHandler(
        new Bm25MemoryBackend(),
        Object.assign(Object.create({ dangerouslyAllowUnauthenticated: true }) as object, { token: FLEET_TOKEN })
      )
    ).toThrow(/dangerouslyAllowUnauthenticated cannot be combined/);
    // A verdict's tenant from a getter counts.
    class Verdict {
      get tenant(): string {
        return "acme";
      }
    }
    const verdictTenants = perTenant();
    const verdictUrl = await listen(createMemoryBackendHttpHandler(verdictTenants.open, { authorize: () => new Verdict() }));
    expect((await post(verdictUrl, "/memory/stats", {})).status).toBe(200);
    expect([...verdictTenants.opened.keys()]).toEqual(["acme"]);
  });
});

/** Tokens a deployer may read from a file or an environment variable without trimming them. */
const PADDED_TOKENS = [
  `${FLEET_TOKEN}\n`,
  `${FLEET_TOKEN}\r\n`,
  ` ${FLEET_TOKEN}`,
  `${FLEET_TOKEN} `,
  `\t${FLEET_TOKEN}`,
  `\ufeff${FLEET_TOKEN}`, // a byte-order mark
  `\u00a0${FLEET_TOKEN}` // a no-break space
];
const BLANK_TOKENS = [" ", "\t", "\n", "  \r\n"];
const REFUSED = "must not (start or end with whitespace|be only whitespace)";

/** Start a handler, or return why it refused; when it started, say what a caller with the trimmed token got. */
async function startOrRefusal(make: () => (req: MemoryHttpRequest) => Promise<MemoryHttpResponse>, token: string): Promise<string> {
  let handler: (req: MemoryHttpRequest) => Promise<MemoryHttpResponse>;
  try {
    handler = make();
  } catch (error) {
    return String(error);
  }
  const url = await listen(handler);
  const trimmed = token.trim();
  const sent = trimmed === "" ? "nothing to send" : String((await post(url, "/memory/stats", {}, bearer(trimmed))).status);
  return `STARTED; Bearer <the token without its whitespace> -> ${sent}`;
}

describe("a token with whitespace around it is refused at creation", () => {
  it("token: refused, naming the factory, instead of starting a handler no caller could pass", async () => {
    const wrong: string[] = [];
    for (const token of [...PADDED_TOKENS, ...BLANK_TOKENS]) {
      for (const options of [{ token }, { token, authorize: () => true }]) {
        const outcome = await startOrRefusal(() => createMemoryBackendHttpHandler(new Bm25MemoryBackend(), options), token);
        // The error names the factory and never echoes the secret.
        if (!new RegExp(`^Error: ${NAME}: token ${REFUSED}`).test(outcome) || outcome.includes(FLEET_TOKEN)) {
          wrong.push(`${NAME}({ token: ${JSON.stringify(token)}${"authorize" in options ? ", authorize" : ""} }): ${outcome}`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it("every tenantTokens value: refused, naming the factory and the tenant", async () => {
    const wrong: string[] = [];
    for (const token of [...PADDED_TOKENS, ...BLANK_TOKENS]) {
      const starts: Array<readonly [string, () => (req: MemoryHttpRequest) => Promise<MemoryHttpResponse>]> = [
        ["acme", () => createMemoryBackendHttpHandler(new Bm25MemoryBackend(), { tenantTokens: { acme: token } })],
        ["globex", () => createMemoryBackendHttpHandler(perTenant().open, { tenantTokens: { acme: ACME_TOKEN, globex: token } })],
        [
          "globex",
          () => createMemoryBackendHttpHandler(perTenant().open, { tenantTokens: { acme: ACME_TOKEN, globex: token }, authorize: () => true })
        ]
      ];
      for (const [tenant, make] of starts) {
        const outcome = await startOrRefusal(make, token);
        if (!new RegExp(`^Error: ${NAME}: the token of tenant "${tenant}" ${REFUSED}`).test(outcome) || outcome.includes(FLEET_TOKEN)) {
          wrong.push(`tenantTokens.${tenant} = ${JSON.stringify(token)}: ${outcome}`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it("a token with whitespace inside it is kept as given and checked, over HTTP", async () => {
    const inner = "fleet token 5e1d 0c9b";
    for (const options of [{ token: inner }, { tenantTokens: { acme: inner } }]) {
      const url = await listen(createMemoryBackendHttpHandler(new Bm25MemoryBackend(), options));
      expect((await post(url, "/memory/stats", {}, bearer(inner))).status).toBe(200);
      expect((await post(url, "/memory/stats", {}, bearer("fleet"))).status).toBe(401);
    }
  });

  it("a token that is only whitespace gets its own message, in token and in tenantTokens", () => {
    for (const token of [" ", "\t"]) {
      expect(() => createMemoryBackendHttpHandler(new Bm25MemoryBackend(), { token })).toThrow(
        new Error(`${NAME}: token must not be only whitespace.`)
      );
      expect(() => createMemoryBackendHttpHandler(perTenant().open, { tenantTokens: { acme: ACME_TOKEN, globex: token } })).toThrow(
        new Error(`${NAME}: the token of tenant "globex" must not be only whitespace.`)
      );
    }
  });
});

/** Tokens no client can send in an HTTP header: `fetch` refuses each, and in process a line break never matches. */
const UNSENDABLE_TOKENS = [
  "fleet\ntoken-6c1f",
  "fleet\rtoken-6c1f",
  "fleet\u0000token-6c1f",
  "fleet\u0001token-6c1f",
  "fleet\u007ftoken-6c1f",
  "fleet token-6c1f",
  "fleet-token-ж",
  "fleet-token-\u{1f511}"
];

describe("a token with a character no HTTP header carries is refused at creation, as the fleet handlers refuse it", () => {
  it("token and every tenantTokens value: refused, naming the factory (and the tenant), and never echoed", () => {
    const wrong: string[] = [];
    for (const token of UNSENDABLE_TOKENS) {
      const starts: Array<readonly [string, () => unknown]> = [
        ["token", () => createMemoryBackendHttpHandler(new Bm25MemoryBackend(), { token })],
        ["token", () => createMemoryBackendHttpHandler(new Bm25MemoryBackend(), { token, authorize: () => true })],
        ['the token of tenant "acme"', () => createMemoryBackendHttpHandler(new Bm25MemoryBackend(), { tenantTokens: { acme: token } })],
        ['the token of tenant "globex"', () => createMemoryBackendHttpHandler(perTenant().open, { tenantTokens: { acme: ACME_TOKEN, globex: token } })]
      ];
      for (const [label, make] of starts) {
        let outcome = "STARTED";
        try {
          make();
        } catch (error) {
          outcome = String(error);
        }
        const expected = `Error: ${NAME}: ${label} must hold only characters an HTTP header can carry (tab, printable ASCII and U+0080 to U+00FF)`;
        if (!outcome.startsWith(expected) || outcome.includes(token)) wrong.push(`${label} = ${JSON.stringify(token)}: ${outcome}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it("a token with a tab or a character from U+0080 to U+00FF inside it is kept and checked, over HTTP and through the client", async () => {
    const token = "fleet\ttoken-café-\u0085-ÿ";
    for (const options of [{ token }, { tenantTokens: { acme: token } }]) {
      const backend = new Bm25MemoryBackend();
      const url = await listen(createMemoryBackendHttpHandler(backend, options));
      expect((await post(url, "/memory/stats", {}, bearer(token))).status).toBe(200);
      expect((await post(url, "/memory/stats", {}, bearer("fleet\ttoken-cafe-\u0085-ÿ"))).status).toBe(401);
      expect((await new OmegaRemoteMemoryBackend({ baseUrl: url, token }).store({ content: "fleet note" })).id).not.toBe("");
      expect((await backend.stats()).count).toBe(1);
    }
  });
});

describe("the Authorization header", () => {
  it("the Authorization header is read as the fleet handlers read it: the first string value, trimmed, `Bearer` in any case", async () => {
    const backend = new Bm25MemoryBackend();
    const handler = createMemoryBackendHttpHandler(backend, { token: FLEET_TOKEN });
    const url = await listen(handler);
    const statuses = async (values: string[]) =>
      Promise.all(values.map(async (value) => (await post(url, "/memory/stats", {}, { authorization: value })).status));
    const admitted = [`bearer ${FLEET_TOKEN}`, `BEARER ${FLEET_TOKEN}`, `Bearer   ${FLEET_TOKEN}`, `Bearer\t${FLEET_TOKEN}`];
    expect(await statuses(admitted)).toEqual([200, 200, 200, 200]);
    const refused = [`Bearer ${FLEET_TOKEN}x`, `Basic ${FLEET_TOKEN}`, `Bearer${FLEET_TOKEN}`, `Bearer ${ATTACKER_TOKEN}`, "Bearer"];
    expect(await statuses(refused)).toEqual([401, 401, 401, 401, 401]);
    // In process, where no HTTP server strips the value: whitespace around it, and a missing value ahead of the real header.
    const stats = { method: "POST", path: "/memory/stats", body: {} };
    expect((await handler({ ...stats, headers: { authorization: ` Bearer ${FLEET_TOKEN} ` } })).status).toBe(200);
    expect((await handler({ ...stats, headers: { authorization: undefined, Authorization: `Bearer ${FLEET_TOKEN}` } })).status).toBe(200);
    expect((await handler({ ...stats, headers: { authorization: `Bearer ${FLEET_TOKEN}\nx` } })).status).toBe(401);
    expect((await backend.stats()).count).toBe(0);
  });
});

// The second security verifier's regression test for S10b, as it gave it: each test accepts either secure outcome, a
// refusal to start that names the factory or a refused caller. Before the fix, each handler started without the option
// the Proxy's get trap supplied, and the caller got in. The describe block after it pins which outcome this handler gives.
describe("a Proxy's options under a pollution of the same key while the handler is created", () => {
  /** Create the handler while `values` sit on Object.prototype. undefined: it refused to start, which is secure. */
  async function createdWhilePolluted(
    values: Record<string, unknown>,
    backend: Parameters<typeof createMemoryBackendHttpHandler>[0],
    options: object
  ): Promise<((req: MemoryHttpRequest) => Promise<MemoryHttpResponse>) | undefined> {
    try {
      return await withPollutedPrototype(values, () => createMemoryBackendHttpHandler(backend, options as MemoryBackendHttpHandlerOptions));
    } catch (err) {
      expect(String((err as Error).message)).toMatch(new RegExp(`^${NAME}: `));
      return undefined;
    }
  }
  /** Every option from the trap, over an empty target. */
  const virtual = (supplied: Record<string, unknown>) =>
    new Proxy({}, { get: (_target, key) => (typeof key === "string" && Object.hasOwn(supplied, key) ? supplied[key] : undefined) });
  const xTenant = (req: MemoryHttpRequest) => {
    const headers = req.headers ?? {};
    const tenant = Object.hasOwn(headers, "x-tenant") ? headers["x-tenant"] : undefined;
    return tenant === "acme" || tenant === "globex" ? { tenant } : false;
  };
  const readsOnly = (req: MemoryHttpRequest) => req.path === "/memory/retrieve" || req.path === "/memory/stats";
  const SECRET = { item: { id: "acme-vault", content: "Acme vault code is 7341" } };

  it("a gateway's { token, authorize } from a trap keeps its token under a polluted token: an anonymous caller never reads acme", async () => {
    const tenants = perTenant();
    const handler = await createdWhilePolluted({ token: "x" }, tenants.open, virtual({ token: GATEWAY_TOKEN, authorize: xTenant }));
    if (handler === undefined) return;
    const url = await listen(handler);
    expect((await post(url, "/memory/store", SECRET, { ...bearer(GATEWAY_TOKEN), "x-tenant": "acme" })).status).toBe(200);
    const anonymous = await post(url, "/memory/retrieve", RECALL, { "x-tenant": "acme" });
    expect(anonymous.status).toBe(401);
    expect(withoutGeneratedTokens(JSON.stringify(anonymous.body))).not.toContain("7341");
  });

  it("tenantTokens with an authorize from a trap keep the tenantTokens under a polluted tenantTokens", async () => {
    const tenants = perTenant();
    const options = virtual({ tenantTokens: { acme: ACME_TOKEN, globex: GLOBEX_TOKEN }, authorize: xTenant });
    const handler = await createdWhilePolluted({ tenantTokens: "x" }, tenants.open, options);
    if (handler === undefined) return;
    const url = await listen(handler);
    await post(url, "/memory/store", SECRET, { ...bearer(ACME_TOKEN), "x-tenant": "acme" });
    expect((await post(url, "/memory/retrieve", RECALL, { "x-tenant": "acme" })).status).toBe(401);
  });

  it("an authorize from a trap (next to the target's own token, or over Object.create) keeps refusing under a polluted authorize", async () => {
    const guarded = new Proxy({ token: FLEET_TOKEN }, { get: (target, key) => (key === "authorize" ? readsOnly : Reflect.get(target, key)) });
    for (const options of [guarded, Object.create(virtual({ token: FLEET_TOKEN, authorize: readsOnly })) as object]) {
      const backend = new Bm25MemoryBackend();
      const handler = await createdWhilePolluted({ authorize: "x" }, backend, options);
      if (handler === undefined) continue;
      const url = await listen(handler);
      expect((await post(url, "/memory/retrieve", RECALL, bearer(FLEET_TOKEN))).status).toBe(200);
      expect((await post(url, "/memory/store", SECRET, bearer(FLEET_TOKEN))).status).toBe(401);
      expect((await backend.stats()).count).toBe(0);
    }
  });

  it("a token from a trap, next to a reads-only authorize, keeps refusing anonymous callers under a polluted token", async () => {
    const backend = new Bm25MemoryBackend();
    await backend.store(SECRET.item);
    const handler = await createdWhilePolluted({ token: "x" }, backend, virtual({ token: FLEET_TOKEN, authorize: readsOnly }));
    if (handler === undefined) return;
    const url = await listen(handler);
    expect((await post(url, "/memory/retrieve", RECALL)).status).toBe(401);
    expect((await post(url, "/memory/retrieve", RECALL, bearer(FLEET_TOKEN))).status).toBe(200);
  });
});

describe("a Proxy that may answer an option from a polluted Object.prototype: the handler refuses to start, as the fleet handlers do", () => {
  /** Every option the Proxy supplies from its trap; anything else is read from its target. */
  const fromTrap = (target: object, supplied: Record<string, unknown>) =>
    new Proxy(target, { get: (t, key) => (typeof key === "string" && Object.hasOwn(supplied, key) ? supplied[key] : Reflect.get(t, key)) });
  const xTenant = (req: MemoryHttpRequest) => {
    const headers = req.headers ?? {};
    const tenant = Object.hasOwn(headers, "x-tenant") ? headers["x-tenant"] : undefined;
    return tenant === "acme" || tenant === "globex" ? { tenant } : false;
  };
  const readsOnly = (req: MemoryHttpRequest) => req.path === "/memory/retrieve" || req.path === "/memory/stats";
  const SECRET = { item: { id: "acme-vault", content: "Acme vault code is 7341" } };
  type Shape = {
    readonly label: string;
    /** The option polluted while the handler is created, with a value JSON can carry. */
    readonly key: string;
    readonly perTenant: boolean;
    readonly options: () => object;
  };
  const SHAPES: readonly Shape[] = [
    {
      label: "the docs' gateway shape, { token, authorize naming x-tenant }, over an empty target",
      key: "token",
      perTenant: true,
      options: () => fromTrap({}, { token: GATEWAY_TOKEN, authorize: xTenant })
    },
    {
      label: "the same shape, with its authorize polluted",
      key: "authorize",
      perTenant: true,
      options: () => fromTrap({}, { token: GATEWAY_TOKEN, authorize: xTenant })
    },
    {
      label: "tenantTokens and an authorize naming x-tenant, over an empty target",
      key: "tenantTokens",
      perTenant: true,
      options: () => fromTrap({}, { tenantTokens: { acme: ACME_TOKEN, globex: GLOBEX_TOKEN }, authorize: xTenant })
    },
    {
      label: "a reads-only authorize, next to the target's own token",
      key: "authorize",
      perTenant: false,
      options: () => fromTrap({ token: FLEET_TOKEN }, { authorize: readsOnly })
    },
    {
      label: "the same, inherited through Object.create",
      key: "authorize",
      perTenant: false,
      options: () => Object.create(fromTrap({ token: FLEET_TOKEN }, { authorize: readsOnly })) as object
    },
    {
      label: "a token and a reads-only authorize, over an empty target",
      key: "token",
      perTenant: false,
      options: () => fromTrap({}, { token: FLEET_TOKEN, authorize: readsOnly })
    },
    {
      label: "a token, over an empty target, with the opt-in polluted",
      key: "dangerouslyAllowUnauthenticated",
      perTenant: false,
      options: () => fromTrap({}, { token: FLEET_TOKEN })
    }
  ];

  it("an option a Proxy's get trap supplies, created under a pollution of the same key, makes it refuse to start naming that key: the option is never dropped", async () => {
    const outcomes: Array<{ readonly label: string; readonly outcome: string }> = [];
    for (const shape of SHAPES) {
      const backend = new Bm25MemoryBackend();
      await backend.store(SECRET.item);
      const value: unknown = shape.key === "dangerouslyAllowUnauthenticated" ? true : "x";
      const outcome = await withPollutedPrototype({ [shape.key]: value }, async () => {
        let handler: (req: MemoryHttpRequest) => Promise<MemoryHttpResponse>;
        try {
          handler = createMemoryBackendHttpHandler(shape.perTenant ? () => backend : backend, shape.options() as MemoryBackendHttpHandlerOptions);
        } catch (error) {
          return String(error);
        }
        // Reached only when the handler started without the Proxy's option: show what an anonymous caller got.
        const url = await listen(handler);
        const anonymous = await post(url, "/memory/retrieve", RECALL, { "x-tenant": "acme" });
        const holder = (await post(url, "/memory/store", STORE, bearer(FLEET_TOKEN))).status;
        return `STARTED: anonymous read as acme -> ${anonymous.status} ${JSON.stringify(anonymous.body)}, token holder's store -> ${holder}`;
      });
      outcomes.push({ label: shape.label, outcome });
    }
    expect(outcomes).toEqual(
      SHAPES.map(({ label, key }) => ({ label, outcome: expect.stringMatching(new RegExp(`^Error: ${NAME}: ${UNREADABLE(key)}`)) as unknown }))
    );
    for (const { outcome } of outcomes) {
      for (const token of [GATEWAY_TOKEN, ACME_TOKEN, GLOBEX_TOKEN, FLEET_TOKEN]) expect(outcome).not.toContain(token);
    }
  });

  it("without the pollution, each of those Proxies' options count, over HTTP and through the client", async () => {
    // The gateway shape: its token and its authorize both apply.
    const gateway = perTenant();
    const gatewayUrl = await listen(createMemoryBackendHttpHandler(gateway.open, SHAPES[0]!.options() as MemoryBackendHttpHandlerOptions));
    expect((await post(gatewayUrl, "/memory/store", SECRET, { ...bearer(GATEWAY_TOKEN), "x-tenant": "acme" })).status).toBe(200);
    expect((await post(gatewayUrl, "/memory/retrieve", RECALL, { "x-tenant": "acme" })).status).toBe(401);
    expect((await new OmegaRemoteMemoryBackend({ baseUrl: gatewayUrl, fetch: viaGateway("acme") }).store({ content: "planted" })).id).toBe("");
    expect((await post(gatewayUrl, "/memory/stats", {}, asGateway("initech"))).status).toBe(401);
    expect((await gateway.opened.get("acme")!.stats()).count).toBe(1);
    // tenantTokens from the trap: a tenant's token names it; an anonymous caller is refused.
    const tenants = perTenant();
    const tenantsUrl = await listen(createMemoryBackendHttpHandler(tenants.open, SHAPES[2]!.options() as MemoryBackendHttpHandlerOptions));
    expect((await post(tenantsUrl, "/memory/stats", {}, { ...bearer(ACME_TOKEN), "x-tenant": "acme" })).status).toBe(200);
    expect((await post(tenantsUrl, "/memory/stats", {}, { "x-tenant": "acme" })).status).toBe(401);
    // The reads-only authorize, from the trap next to the target's own token, directly or through Object.create, and with
    // the token from the trap too: the token holder reads but cannot write, and an anonymous caller is refused.
    for (const shape of [SHAPES[3]!, SHAPES[4]!, SHAPES[5]!]) {
      const backend = new Bm25MemoryBackend();
      const url = await listen(createMemoryBackendHttpHandler(backend, shape.options() as MemoryBackendHttpHandlerOptions));
      expect((await post(url, "/memory/retrieve", RECALL, bearer(FLEET_TOKEN))).status).toBe(200);
      expect((await post(url, "/memory/store", STORE, bearer(FLEET_TOKEN))).status).toBe(401);
      expect((await post(url, "/memory/retrieve", RECALL)).status).toBe(401);
      expect((await backend.stats()).count).toBe(0);
    }
    // The token alone from the trap.
    const alone = await listen(createMemoryBackendHttpHandler(new Bm25MemoryBackend(), SHAPES[6]!.options() as MemoryBackendHttpHandlerOptions));
    expect([(await post(alone, "/memory/stats", {})).status, (await post(alone, "/memory/stats", {}, bearer(FLEET_TOKEN))).status]).toEqual([401, 200]);
  });

  it("an authorize verdict that is a Proxy is read through its trap, and refuses the caller while Object.prototype has a tenant too", async () => {
    const tenants = perTenant();
    const named = new Proxy({}, { get: (_target, key) => (key === "tenant" ? "acme" : undefined) });
    const forwarding = new Proxy({}, { get: (target, key) => Reflect.get(target, key) });
    const namedUrl = await listen(createMemoryBackendHttpHandler(tenants.open, { authorize: () => named as { tenant: string } }));
    const forwardingUrl = await listen(createMemoryBackendHttpHandler(tenants.open, { authorize: () => forwarding as { tenant: string } }));
    const replies = await withPollutedPrototype({ tenant: "globex" }, async () => [
      (await post(namedUrl, "/memory/stats", {})).status,
      (await post(forwardingUrl, "/memory/stats", {})).status
    ]);
    expect(replies).toEqual([401, 401]);
    expect([...tenants.opened.keys()]).toEqual([]);
    // Without the pollution, the trap's tenant names the caller's backend, and the forwarding verdict names none.
    expect([(await post(namedUrl, "/memory/stats", {})).status, (await post(forwardingUrl, "/memory/stats", {})).status]).toEqual([200, 401]);
    expect([...tenants.opened.keys()]).toEqual(["acme"]);
  });
});
