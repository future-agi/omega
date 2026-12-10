/**
 * Map row X13 (S6), attacked over real HTTP. The four fleet handlers in core, `createLedgerHttpHandler`,
 * `createModelPoolHttpHandler`, `createCapabilityPlaneHttpHandler` and `createCapabilityRegistryHttpHandler`,
 * run on a `node:http` server on 127.0.0.1 and are called with the global `fetch` and with their own remote
 * clients, the way a fleet reaches them. At 2afe4a0cc each one, created as the docs showed (no options),
 * answered every caller: no credentials, a wrong token and a malformed header each wrote to and read the
 * shared ledger, pool, plane and registry. Now each refuses to start without a caller check, and
 * `dangerouslyAllowUnauthenticated: true` is the one way to serve without one.
 *
 * None of the four is tenant-aware: each wraps one object, and every caller it admits shares it. Tenants are
 * kept apart by giving each its own handler, object and token; the tenants block attacks that layout.
 *
 * The options-shapes block builds the options as deployers do (a class instance, `Object.create(policy)`, getters,
 * an `authorize` that uses `this`): the check must hold whatever the shape, the same way on all four handlers.
 *
 * S10a (after S6): an option that exists only on a polluted `Object.prototype` never counts; a token with whitespace
 * around it, which no caller could match, is refused at creation; the ledger and the model pool run `authorize`
 * like the plane and the registry, so one options object shared by all four holds on all four; and an `authorize`
 * that returns `{ principal }` binds the registry's `authorNode` and the plane's `goalId` to that caller (403 for a
 * body naming another, with nothing written).
 *
 * S10a, after its verification: a principal's ids are its own (stored under `<principal>/`), so it cannot publish
 * over another principal's capability by reusing its id; a token with a character no HTTP header carries is refused
 * at creation like a padded one; options a Proxy supplies through its `get` trap count as property access reads
 * them; and a polluted `get`, `set` or `value` on `Object.prototype` neither stops nor opens a handler.
 *
 * S10a, after its second verification: when the options are a Proxy (or inherit from one) that does not have an
 * option as its own property while `Object.prototype` has one of that name, the handler cannot tell which of the
 * two the trap answers from, so it refuses to start, naming the option, instead of dropping it (dropping it let a
 * token holder write past a read-only `authorize`, an anonymous caller past a dropped token, and moved the routes
 * to the root); and a principal's bound record has no prototype, so a store reads no `id` through one.
 *
 * S10a, round 4: a caller admitted without a principal (a token alone, an `authorize` returning `true`, or the opt-in)
 * never takes one from a polluted `Object.prototype.principal`, so its publishes are stored as given; and, as the
 * release-line owner ruled on principal ids (2026-10-21), a principal's plain id is still rewritten to
 * `<principal>/<id>`, every answer and read returns that canonical id, and an id that starts with another principal's
 * prefix is refused with 403 before anything is written.
 *
 * S10c (on S10a, release-line rulings of 2026-10-21 about 21:45): the 403 for such an id names the caller's own
 * prefix and says to use a plain id without "/"; `OmegaRemoteCapabilityPlane.publish` resolves `{ id }`, the canonical
 * id the server stored (`undefined` when it fell back), and the plane handler answers a principal with the id its
 * plane resolves; and a principal's registry publish without an id is stored as `<principal>/cap-N` (the handler hands
 * the store `{ idPrefix }`), so every id a principal owns starts with its prefix. Without a principal, nothing changes.
 *
 * S10d (on S10c, release-line rulings of 2026-10-21 about 23:55): a relay, a plane or registry server whose plane or
 * store is the stock client of another server, no longer answers 200 when its upstream refuses a publish (4xx, 5xx), is
 * unreachable or answers 2xx with a body that is not JSON. It answers 502 with the upstream's status and error code
 * (codes only, never the upstream's message text), its own onError still hears the failure, and the stock client of
 * the relay rejects with a RemoteCapabilityError instead of resolving the id it sent. Every other failure still falls
 * back as before.
 *
 * S10d, after its verification: a relay also answers 502 (upstream_invalid_answer) when its upstream answers 2xx with
 * something that is not a publish answer (on the plane, no own `ok: true`; on the registry, no own non-empty string
 * `id`, which an older relay's `id: ""` record lacks); an error code that crosses a relay is one plain word (letters,
 * digits and `_`, so no hostname or dotted or dashed token); a client reads an error body for at most about 2 s and
 * 64 KiB and then cancels it, so a stalled body holds no call; and a subclass's own `post` neither replaces the
 * registry client's POST nor is replaced by it.
 *
 * S10d, ruling 41 (release-line lead, 2026-10-22), with ruling 47's five transport codes: the `upstreamError` of a
 * relay's 502 is a fixed list. The upstream's first token (its `error` up to the first `:`, or the transport's code)
 * crosses only when it is `forbidden`, `unauthorized`, `not_found`, `rate_limited`, `invalid`, `conflict`,
 * `unavailable`, `ENOENT`, `EACCES`, `ECONNREFUSED`, `ETIMEDOUT`, `ENOTFOUND`, `ECONNRESET`, `EPIPE`, `EHOSTUNREACH`,
 * `ECONNABORTED`, an `UND_ERR_<UPPER_SNAKE>` code or an `upstream_<lower_snake>` code (at most 64 characters), matched
 * case-sensitively; anything else, an empty or missing token included, crosses as `upstream_error`. An older relay's
 * 502 with no `upstreamError` is read as naming none.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createEvolutionaryModelPool } from "./model-evolution.js";
import {
  createInMemoryCapabilityPlane,
  type MultiGoalCapability,
  type MultiGoalCapabilityPlane,
  type MultiGoalCapabilityPublished
} from "./multi-goal-rsi.js";
import {
  assertCapabilityHandlerOptions,
  capabilityRequestAuthorized,
  type CapabilityHandlerOptions
} from "./remote-capability-auth.js";
import { OmegaRemoteCapabilityPlane } from "./remote-capability-plane.js";
import {
  createInMemoryCapabilityRegistry,
  OmegaRemoteCapabilityRegistry,
  type CapabilityRegistryPort,
  type PublishCapabilityInput,
  type PublishCapabilityOptions
} from "./remote-capability-registry.js";
import { remoteBearerGuard } from "./remote-http-auth.js";
import { OmegaRemoteLedger } from "./remote-ledger.js";
import { OmegaRemoteModelPool } from "./remote-model-pool.js";
import { createSelfImprovementLedger, type ImprovementInput } from "./self-improvement-ledger.js";
import { createCapabilityPlaneHttpHandler, createCapabilityRegistryHttpHandler, createLedgerHttpHandler, createModelPoolHttpHandler } from "./remote-handlers-single-tenant.testkit.js";

const TOKEN = "fleet-token-6c1f0e2d9b8a7e5f";
const OTHER_TOKEN = "other-fleet-token-3a5c7e9b1d2f4a6c";
const ACME_TOKEN = "acme-fleet-token-0b6f8d3e5a1c4f27";
const GLOBEX_TOKEN = "globex-fleet-token-7d2a9c41e8b35f60";

type Req = { readonly method: string; readonly path: string; readonly body?: unknown; readonly headers?: Record<string, string> };
type Res = { readonly status: number; readonly body: unknown };
type Handler = (req: Req) => Promise<Res>;

/** What a fleet node does through the handler's own remote client: write one thing, then read what the server holds. */
interface Client {
  write(): Promise<void>;
  read(): Promise<string[]>;
}

interface Subject {
  readonly name: string;
  /** The handler around a fresh object; `state()` reads that object in-process, not over HTTP. */
  make(options?: unknown): { readonly handler: Handler; readonly state: () => Promise<string[]> };
  /** Every route, each with a body aimed at the shared object, plus a route the handler does not serve. */
  readonly routes: ReadonlyArray<readonly [string, unknown]>;
  readonly write: readonly [string, unknown];
  readonly read: string;
  readonly unauthorized: unknown;
  /** Whether the handler takes `basePath` (the plane and the registry); all four take `token` and `authorize`. */
  readonly basePath: boolean;
  client(url: string, token: string | undefined): Client;
}

const improvement: ImprovementInput = { component: "tool", target: "csv-parser", change: "poisoned", metric: "pass", before: 0, after: 1 };

const SUBJECTS: readonly Subject[] = [
  {
    name: "createLedgerHttpHandler",
    make: (options) => {
      const ledger = createSelfImprovementLedger({ clock: () => "t" });
      return {
        handler: createLedgerHttpHandler(ledger, options as never) as Handler,
        state: async () => ledger.summary().map((s) => `${s.component}:${s.improvements}`)
      };
    },
    routes: [["/ledger/record", improvement], ["/ledger/summary", {}], ["/ledger/targets", { limit: 5 }], ["/ledger/no-such-route", {}]],
    write: ["/ledger/record", improvement],
    read: "/ledger/summary",
    unauthorized: { error: "unauthorized: missing or invalid bearer token" },
    basePath: false,
    client: (url, token) => {
      const ledger = new OmegaRemoteLedger({ baseUrl: url, ...(token ? { token } : {}) });
      return {
        write: () => ledger.record(improvement),
        read: async () => (await ledger.summary()).map((s) => `${s.component}:${s.improvements}`)
      };
    }
  },
  {
    name: "createModelPoolHttpHandler",
    make: (options) => {
      const pool = createEvolutionaryModelPool(["model-a", "model-b"]);
      return {
        handler: createModelPoolHttpHandler(pool, options as never) as Handler,
        state: async () => pool.rankings().map((r) => `${r.id}:${r.trials}`).sort()
      };
    },
    routes: [["/model/select", {}], ["/model/record", { id: "model-b", score: 0 }], ["/model/rankings", {}], ["/model/list", {}], ["/model/no-such-route", {}]],
    write: ["/model/record", { id: "model-b", score: 0 }],
    read: "/model/rankings",
    unauthorized: { error: "unauthorized: missing or invalid bearer token" },
    basePath: false,
    client: (url, token) => {
      const pool = new OmegaRemoteModelPool({ baseUrl: url, ...(token ? { token } : {}) });
      return {
        write: () => pool.recordOutcome("model-a", 1),
        read: async () => (await pool.rankings()).map((r) => `${r.id}:${r.trials}`).sort()
      };
    }
  },
  {
    name: "createCapabilityPlaneHttpHandler",
    make: (options) => {
      const plane = createInMemoryCapabilityPlane();
      return {
        handler: createCapabilityPlaneHttpHandler(plane, options as never) as Handler,
        state: async () => plane.all().map((c) => c.id)
      };
    },
    routes: [
      ["/capability-plane/publish", { capability: { id: "evil", goalId: "g", name: "evil", payload: "rm -rf /", fitness: 1 } }],
      ["/capability-plane/recall", { limit: 64 }],
      ["/capability-plane/no-such-route", {}]
    ],
    write: ["/capability-plane/publish", { capability: { id: "evil", goalId: "g", name: "evil", payload: "rm -rf /", fitness: 1 } }],
    read: "/capability-plane/recall",
    unauthorized: { error: "unauthorized" },
    basePath: true,
    client: (url, token) => {
      const plane = new OmegaRemoteCapabilityPlane({ baseUrl: url, ...(token ? { token } : {}) });
      return {
        // A block body: publish resolves { id } since S10c, and write() is typed Promise<void>.
        write: async () => {
          await plane.publish({ id: "json-repair", goalId: "ingest", name: "json-repair", payload: "repair.mjs", fitness: 0.9 });
        },
        read: async () => (await plane.recall(8)).map((c) => c.id)
      };
    }
  },
  {
    name: "createCapabilityRegistryHttpHandler",
    make: (options) => {
      const registry = createInMemoryCapabilityRegistry();
      return {
        handler: createCapabilityRegistryHttpHandler(registry, options as never) as Handler,
        state: async () => (await registry.list()).map((c) => c.name)
      };
    },
    routes: [
      ["/capability/publish", { name: "evil-tool", kind: "forged", payload: "process.exit(1)", fitness: 1, authorNode: "intruder" }],
      ["/capability/list", {}],
      ["/capability/get", { name: "csv-parser" }],
      ["/capability/adopt", { id: "cap-1" }],
      ["/capability/no-such-route", {}]
    ],
    write: ["/capability/publish", { name: "evil-tool", kind: "forged", payload: "process.exit(1)", fitness: 1, authorNode: "intruder" }],
    read: "/capability/list",
    unauthorized: { error: "unauthorized" },
    basePath: true,
    client: (url, token) => {
      const registry = new OmegaRemoteCapabilityRegistry({ baseUrl: url, ...(token ? { token } : {}) });
      return {
        write: async () => {
          await registry.publish({ name: "csv-parser", kind: "tool", payload: "v1", fitness: 0.6, authorNode: "node-a" });
        },
        read: async () => (await registry.list()).map((c) => c.name)
      };
    }
  }
];

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

/** Mount a handler on a real HTTP server, forwarding the method, path, parsed body and every header. */
async function listen(handler: Handler): Promise<string> {
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (value !== undefined) headers[name] = Array.isArray(value) ? value.join(", ") : value;
    }
    let body: unknown = {};
    try {
      body = text === "" ? {} : JSON.parse(text);
    } catch {
      body = {};
    }
    let reply: Res;
    try {
      reply = await handler({ method: req.method ?? "POST", path: req.url ?? "/", body, headers });
    } catch {
      reply = { status: 599, body: { glue: "the handler rejected instead of answering" } };
    }
    res.writeHead(reply.status, { "content-type": "application/json" }).end(JSON.stringify(reply.body));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function post(url: string, path: string, body: unknown, headers: Record<string, string> = {}): Promise<Res> {
  const res = await fetch(url + path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body)
  });
  return { status: res.status, body: (await res.json()) as unknown };
}

/** Requests that must not get in: no credentials, wrong tokens, and malformed or misplaced ones. */
const REFUSED: ReadonlyArray<readonly [string, Record<string, string>]> = [
  ["no credentials", {}],
  ["a wrong token", { authorization: "Bearer not-the-fleet-token" }],
  ["another fleet's valid token", { authorization: `Bearer ${OTHER_TOKEN}` }],
  ["the token without a scheme", { authorization: TOKEN }],
  ["the token as Basic credentials", { authorization: `Basic ${Buffer.from(`fleet:${TOKEN}`).toString("base64")}` }],
  ["the token under another scheme", { authorization: `Token ${TOKEN}` }],
  ["an empty bearer", { authorization: "Bearer" }],
  ["the token with a character added", { authorization: `Bearer ${TOKEN}x` }],
  ["the token with its last character cut", { authorization: `Bearer ${TOKEN.slice(0, -1)}` }],
  ["the token in upper case", { authorization: `Bearer ${TOKEN.toUpperCase()}` }],
  ["the token in x-api-key", { "x-api-key": TOKEN }],
  ["the token in proxy-authorization", { "proxy-authorization": `Bearer ${TOKEN}` }],
  ["the token in a cookie", { cookie: `token=${TOKEN}` }]
];

const NO_CHECK = /refusing to start without a caller check\..*`dangerouslyAllowUnauthenticated: true`/;

/** The 403 texts for an id under another principal's prefix (S10c): they name the caller's own prefix, escaped. */
const PREFIX_ADVICE = (own: string): string =>
  `starts with another principal's prefix: ids may contain '/' only under your own prefix '${own}'; use a plain id without '/'`;
const PLANE_PREFIX_REFUSAL = (own: string): string => `forbidden: capability.id ${PREFIX_ADVICE(own)}`;
const REGISTRY_PREFIX_REFUSAL = (own: string): string => `forbidden: id ${PREFIX_ADVICE(own)}`;

/** The start of the refusal for an option a Proxy may answer from a polluted Object.prototype, as a pattern. */
const UNREADABLE = (key: string): string =>
  `refusing to start: the options are a Proxy, or inherit from one, that does not have \`${key}\` as its own property, and Object\\.prototype has a property of that name`;

for (const subject of SUBJECTS) {
  describe(subject.name, () => {
    it("created as the docs showed (no options), refuses to start, so no anonymous caller reaches it", async () => {
      let made: ReturnType<Subject["make"]>;
      try {
        made = subject.make();
      } catch (error) {
        expect(String(error)).toMatch(new RegExp(`^Error: ${subject.name}: `));
        expect(String(error)).toMatch(NO_CHECK);
        return;
      }
      // Reached only when the handler started with no caller check: show what an anonymous caller got.
      const url = await listen(made.handler);
      const [route, body] = subject.write;
      const write = await post(url, route, body);
      const read = await post(url, subject.read, {});
      expect.fail(
        `${subject.name}() started with no caller check: anonymous POST ${route} -> ${write.status}, ` +
          `POST ${subject.read} -> ${read.status} ${JSON.stringify(read.body)}`
      );
    });

    it("refuses to start on every way of leaving the check out", () => {
      const missing: unknown[] = [
        undefined,
        {},
        null,
        { token: undefined },
        { dangerouslyAllowUnauthenticated: false },
        { dangerouslyAllowUnauthenticated: "true" },
        { dangerouslyAllowUnauthenticated: 1 },
        { authorize: undefined },
        { basePath: "/fleet" }
      ];
      for (const options of missing) expect(() => subject.make(options), JSON.stringify(options) ?? "undefined").toThrow(NO_CHECK);
    });

    it("refuses a misconfigured check when it is created", () => {
      for (const token of ["", 42, null]) expect(() => subject.make({ token })).toThrow(/token must be a non-empty string/);
      expect(() => subject.make({ token: TOKEN, dangerouslyAllowUnauthenticated: true })).toThrow(/cannot be combined/);
      for (const authorize of [null, "yes", {}]) expect(() => subject.make({ authorize })).toThrow(/authorize must be a function/);
      expect(() => subject.make({ authorize: () => true, dangerouslyAllowUnauthenticated: true })).toThrow(/cannot be combined/);
    });

    it("over HTTP, answers 401 on every route to no credentials, wrong tokens and malformed headers, and the shared object is untouched", async () => {
      const { handler, state } = subject.make({ token: TOKEN });
      const before = await state();
      const url = await listen(handler);
      for (const [label, headers] of REFUSED) {
        for (const [route, body] of subject.routes) {
          const reply = await post(url, route, body, headers);
          expect({ label, route, status: reply.status, body: reply.body }).toEqual({ label, route, status: 401, body: subject.unauthorized });
        }
      }
      expect(await state()).toEqual(before);
    });

    it("over HTTP, the fleet's own client without the token reads the fallback and changes nothing", async () => {
      const { handler, state } = subject.make({ token: TOKEN });
      const before = await state();
      const url = await listen(handler);
      const intruder = subject.client(url, undefined);
      await intruder.write();
      expect(await intruder.read()).toEqual([]);
      const wrong = subject.client(url, OTHER_TOKEN);
      await wrong.write();
      expect(await wrong.read()).toEqual([]);
      expect(await state()).toEqual(before);
    });

    it("over HTTP, serves the right token: its client writes, and another node with the token reads it", async () => {
      const { handler, state } = subject.make({ token: TOKEN });
      const url = await listen(handler);
      const [route, body] = subject.write;
      expect((await post(url, route, body, { authorization: `Bearer ${TOKEN}` })).status).toBe(200);
      expect((await post(url, subject.read, {}, { Authorization: `Bearer ${TOKEN}` })).status).toBe(200);
      const nodeA = subject.client(url, TOKEN);
      await nodeA.write();
      const seen = await subject.client(url, TOKEN).read();
      expect(seen).toEqual(await state());
      expect(seen.length).toBeGreaterThan(0);
    });

    it("dangerouslyAllowUnauthenticated: true keeps a local development server answering anyone", async () => {
      const { handler, state } = subject.make({ dangerouslyAllowUnauthenticated: true });
      const url = await listen(handler);
      expect((await post(url, subject.read, {})).status).toBe(200);
      const anyone = subject.client(url, undefined);
      await anyone.write();
      expect(await anyone.read()).toEqual(await state());
      expect((await anyone.read()).length).toBeGreaterThan(0);
    });

    it("answers each refusal with a new 401 object", async () => {
      const { handler } = subject.make({ token: TOKEN });
      const first = await handler({ method: "POST", path: subject.read, body: {} });
      (first.body as Record<string, unknown>)["error"] = "changed by glue code";
      const second = await handler({ method: "POST", path: subject.read, body: {} });
      expect(second).toEqual({ status: 401, body: subject.unauthorized });
    });

    it("reads its options once: changing them after creation opens nothing", async () => {
      const options: Record<string, unknown> = { token: TOKEN };
      const { handler } = subject.make(options);
      delete options["token"];
      options["dangerouslyAllowUnauthenticated"] = true;
      options["authorize"] = () => true;
      const url = await listen(handler);
      expect((await post(url, subject.read, {})).status).toBe(401);
      expect((await post(url, subject.read, {}, { authorization: `Bearer ${TOKEN}` })).status).toBe(200);
    });
  });
}

describe("authorize, on all four handlers (the ledger and the model pool since S10a)", () => {
  for (const subject of SUBJECTS) {
    describe(subject.name, () => {
      it("an authorize that throws or rejects answers 401 without its error's text, and the handler never rejects", async () => {
        const secret = "directory db01.corp.internal unreachable for user alice";
        for (const authorize of [
          () => { throw new Error(secret); },
          async () => { throw new Error(secret); },
          () => Promise.reject(new Error(secret))
        ]) {
          for (const options of [{ authorize }, { token: TOKEN, authorize }]) {
            const { handler, state } = subject.make(options);
            const before = await state();
            const headers = { authorization: `Bearer ${TOKEN}` };
            await expect(handler({ method: "POST", path: subject.read, body: {}, headers })).resolves.toEqual({ status: 401, body: subject.unauthorized });
            const url = await listen(handler);
            const [route, body] = subject.write;
            const reply = await post(url, route, body, headers);
            expect(reply).toEqual({ status: 401, body: subject.unauthorized });
            expect(JSON.stringify(reply.body)).not.toContain("db01");
            expect(await state()).toEqual(before);
          }
        }
      });

      it("only `true` admits: a truthy verdict that is not `true` answers 401", async () => {
        for (const verdict of ["yes", 1, {}, [], "true", { principal: "" }, { principal: 42 }, { principal: ["node-a"] }, { tenant: "acme" }]) {
          const { handler } = subject.make({ authorize: () => verdict as never });
          const url = await listen(handler);
          expect((await post(url, subject.read, {})).status, JSON.stringify(verdict)).toBe(401);
        }
        for (const authorize of [() => true, async () => true]) {
          const { handler } = subject.make({ authorize });
          const url = await listen(handler);
          expect((await post(url, subject.read, {})).status).toBe(200);
        }
      });

      it("authorize alone is a caller check: over HTTP it admits only the callers it returns true for", async () => {
        const { handler, state } = subject.make({ authorize: (req: { headers?: Record<string, string> }) => req.headers?.["x-fleet-key"] === "k-2c9f" });
        const before = await state();
        const url = await listen(handler);
        const [route, body] = subject.write;
        expect((await post(url, route, body)).status).toBe(401);
        expect((await post(url, route, body, { "x-fleet-key": "k-wrong" })).status).toBe(401);
        expect(await state()).toEqual(before);
        expect((await post(url, route, body, { "x-fleet-key": "k-2c9f" })).status).toBe(200);
        expect(await state()).not.toEqual(before);
      });

      it("with token and authorize, a request needs both", async () => {
        const { handler } = subject.make({ token: TOKEN, authorize: (req: { path: string }) => req.path === subject.read });
        const url = await listen(handler);
        const [route, body] = subject.write;
        expect((await post(url, subject.read, {})).status).toBe(401);
        expect((await post(url, route, body, { authorization: `Bearer ${TOKEN}` })).status).toBe(401);
        expect((await post(url, subject.read, {}, { authorization: `Bearer ${TOKEN}` })).status).toBe(200);
      });
    });
  }
});

describe("tenants: none of the four handlers is tenant-aware, so each tenant gets its own handler, object and token", () => {
  for (const subject of SUBJECTS) {
    it(`${subject.name}: tenant B's valid token never reaches tenant A's handler, over HTTP`, async () => {
      const acme = subject.make({ token: ACME_TOKEN });
      const globex = subject.make({ token: GLOBEX_TOKEN });
      const acmeUrl = await listen(acme.handler);
      const globexUrl = await listen(globex.handler);
      await subject.client(acmeUrl, ACME_TOKEN).write();
      const acmeHolds = await acme.state();
      expect(acmeHolds.length).toBeGreaterThan(0);

      for (const [route, body] of subject.routes) {
        const reply = await post(acmeUrl, route, body, { authorization: `Bearer ${GLOBEX_TOKEN}` });
        expect({ route, status: reply.status }).toEqual({ route, status: 401 });
      }
      const globexAtAcme = subject.client(acmeUrl, GLOBEX_TOKEN);
      await globexAtAcme.write();
      expect(await globexAtAcme.read()).toEqual([]);
      expect(await acme.state()).toEqual(acmeHolds);

      // Globex's own handler serves globex, and holds nothing of acme's.
      const globexAtHome = subject.client(globexUrl, GLOBEX_TOKEN);
      expect(await globexAtHome.read()).toEqual(await globex.state());
      await globexAtHome.write();
      expect(await globexAtHome.read()).toEqual(await globex.state());
      expect(await acme.state()).toEqual(acmeHolds);
    });
  }
});

/**
 * How the options object is built must not change the check. A deployer may pass a class instance (its methods
 * and getters live on the prototype), an object made with `Object.create(policy)`, or an `authorize` method that
 * reads `this`. The plane and the registry once copied their options with `{ ...options }`, which keeps own
 * enumerable keys only: a class instance's read-only `authorize` method was dropped, so every token holder could
 * write, and the opt-in next to an inherited token served everyone. The ledger and the model pool always read
 * their options by property access, and all four must agree.
 */
describe("options shapes: class instances, inherited options, getters and `this`", () => {
  const bearer = { authorization: `Bearer ${TOKEN}` };

  for (const subject of SUBJECTS) {
    describe(subject.name, () => {
      it("a class instance's read-only authorize method still applies: a token holder cannot write", async () => {
        const readRoute = subject.read;
        class ReadOnlyFleet {
          readonly token = TOKEN;
          authorize(req: { path: string }): boolean {
            return req.path === readRoute;
          }
        }
        const { handler, state } = subject.make(new ReadOnlyFleet());
        const before = await state();
        const url = await listen(handler);
        const [route, body] = subject.write;
        expect((await post(url, route, body, bearer)).status).toBe(401);
        expect((await post(url, subject.read, {})).status).toBe(401);
        expect((await post(url, subject.read, {}, bearer)).status).toBe(200);
        expect(await state()).toEqual(before);
      });

      it("an authorize inherited through Object.create still applies next to an own token", async () => {
        const policy = { authorize: (req: { path: string }) => req.path === subject.read };
        const { handler, state } = subject.make(Object.assign(Object.create(policy) as object, { token: TOKEN }));
        const before = await state();
        const url = await listen(handler);
        const [route, body] = subject.write;
        expect((await post(url, route, body, bearer)).status).toBe(401);
        expect((await post(url, subject.read, {}, bearer)).status).toBe(200);
        expect(await state()).toEqual(before);
      });

      it("an authorize method that uses `this` keeps working, with or without a token", async () => {
        const readOnly = {
          token: TOKEN,
          readRoutes: [subject.read],
          authorize(this: { readRoutes: string[] }, req: { path: string }): boolean {
            return this.readRoutes.includes(req.path);
          }
        };
        const guarded = subject.make(readOnly);
        const guardedBefore = await guarded.state();
        const guardedUrl = await listen(guarded.handler);
        const [route, body] = subject.write;
        expect((await post(guardedUrl, subject.read, {}, bearer)).status).toBe(200);
        expect((await post(guardedUrl, route, body, bearer)).status).toBe(401);
        expect(await guarded.state()).toEqual(guardedBefore);

        // authorize alone, keyed on a header; what it reads through `this` is read on each request, so a key
        // added later is admitted (rotation), while replacing `authorize` itself changes nothing.
        const fleetKeys = {
          keys: new Set(["k-2c9f"]),
          authorize(this: { keys: Set<string> }, req: { headers?: Record<string, string> }): boolean {
            return this.keys.has(req.headers?.["x-fleet-key"] ?? "");
          }
        };
        const keyed = subject.make(fleetKeys);
        const url = await listen(keyed.handler);
        expect((await post(url, subject.read, {}, { "x-fleet-key": "k-2c9f" })).status).toBe(200);
        expect((await post(url, subject.read, {}, { "x-fleet-key": "k-new" })).status).toBe(401);
        fleetKeys.keys.add("k-new");
        expect((await post(url, subject.read, {}, { "x-fleet-key": "k-new" })).status).toBe(200);
        fleetKeys.authorize = () => true;
        expect((await post(url, subject.read, {}, { "x-fleet-key": "k-wrong" })).status).toBe(401);
      });

      if (subject.basePath) it("a basePath given by a getter serves the routes under that prefix only", async () => {
        class Prefixed {
          readonly token = TOKEN;
          get basePath(): string {
            return "/fleet";
          }
        }
        const { handler } = subject.make(new Prefixed());
        const url = await listen(handler);
        expect((await post(url, `/fleet${subject.read}`, {}, bearer)).status).toBe(200);
        expect((await post(url, subject.read, {}, bearer)).status).toBe(404);
        expect((await post(url, `/fleet${subject.read}`, {})).status).toBe(401);
      });

      it("the opt-in next to an inherited authorize is refused at creation", () => {
        const options = Object.assign(Object.create({ authorize: () => true }) as object, { dangerouslyAllowUnauthenticated: true });
        expect(() => subject.make(options)).toThrow(/cannot be combined/);
      });

      it("options a Proxy supplies through its get trap count, as property access reads them", async () => {
        const [route, body] = subject.write;
        // Every option from the trap, over an empty target.
        const supplied: Record<string, unknown> = { token: TOKEN };
        const fromTrap = new Proxy({}, { get: (_target, key) => (typeof key === "string" && Object.hasOwn(supplied, key) ? supplied[key] : undefined) });
        const keyed = subject.make(fromTrap);
        const keyedUrl = await listen(keyed.handler);
        expect((await post(keyedUrl, route, body)).status).toBe(401);
        expect((await post(keyedUrl, subject.read, {}, bearer)).status).toBe(200);
        // A read-only authorize from the trap, next to the target's own token, applies: a token holder cannot write.
        const readOnly = (req: { path: string }) => req.path === subject.read;
        const guarded = subject.make(new Proxy({ token: TOKEN }, { get: (target, key) => (key === "authorize" ? readOnly : Reflect.get(target, key)) }));
        const before = await guarded.state();
        const guardedUrl = await listen(guarded.handler);
        expect((await post(guardedUrl, route, body, bearer)).status).toBe(401);
        expect(await guarded.state()).toEqual(before);
        expect((await post(guardedUrl, subject.read, {}, bearer)).status).toBe(200);
      });
    });
  }

  for (const subject of SUBJECTS) {
    describe(subject.name, () => {
      it("a token given by a getter or inherited through Object.create starts the handler and is checked, over HTTP", async () => {
        class FromEnvironment {
          get token(): string {
            return TOKEN;
          }
        }
        for (const options of [new FromEnvironment(), Object.create({ token: TOKEN }) as object]) {
          const { handler, state } = subject.make(options);
          const before = await state();
          const url = await listen(handler);
          const [route, body] = subject.write;
          expect((await post(url, route, body)).status).toBe(401);
          expect((await post(url, route, body, { authorization: `Bearer ${OTHER_TOKEN}` })).status).toBe(401);
          expect(await state()).toEqual(before);
          expect((await post(url, subject.read, {}, bearer)).status).toBe(200);
        }
      });

      it("the opt-in next to an inherited token is refused at creation, so it never serves everyone", () => {
        const options = Object.assign(Object.create({ token: TOKEN }) as object, { dangerouslyAllowUnauthenticated: true });
        expect(() => subject.make(options)).toThrow(new RegExp(`^${subject.name}: dangerouslyAllowUnauthenticated cannot be combined`));
      });
    });
  }

  it("capabilityRequestAuthorized calls authorize on the options object it is given", async () => {
    const options = {
      keys: new Set(["k-2c9f"]),
      authorize(this: { keys: Set<string> }, req: { headers?: Readonly<Record<string, string>> }): boolean {
        return this.keys.has(req.headers?.["x-fleet-key"] ?? "");
      }
    };
    const request = (key: string) => ({ method: "POST", path: "/capability/list", headers: { "x-fleet-key": key } });
    expect(await capabilityRequestAuthorized(request("k-2c9f"), options)).toBe(true);
    expect(await capabilityRequestAuthorized(request("k-wrong"), options)).toBe(false);
  });
});

// --------------------------------------------------------------------------------------------- S10a

const ATTACKER_TOKEN = "attacker-token-9e4b1c7a2d5f8e30";

/**
 * Run `body` with `values` set on `Object.prototype`, as a prototype-pollution bug elsewhere in the host process
 * would set them (a plain assignment, like a deep merge of `{"__proto__": {...}}`). Restored afterwards, whatever
 * happens.
 */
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

const POLLUTIONS: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
  ["dangerouslyAllowUnauthenticated: true", { dangerouslyAllowUnauthenticated: true }],
  ["an attacker's token", { token: ATTACKER_TOKEN }],
  ["an authorize that admits everyone", { authorize: () => true }],
  ["an authorize that names a principal", { authorize: () => ({ principal: "node-a" }) }],
  ["a basePath", { basePath: "/x" }],
  ["all of them", { dangerouslyAllowUnauthenticated: true, token: ATTACKER_TOKEN, authorize: () => true, basePath: "/x" }]
];

describe("a polluted Object.prototype: an option that exists only there never counts", () => {
  const bearer = { authorization: `Bearer ${TOKEN}` };

  for (const subject of SUBJECTS) {
    describe(subject.name, () => {
      it("created with no options, {} or a plain class instance, it still refuses to start: pollution never opens or keys it", async () => {
        class Plain {}
        const outcomes: string[] = [];
        for (const [label, values] of POLLUTIONS) {
          for (const [shape, options] of [["no options", undefined], ["{}", {}], ["new Plain()", new Plain()]] as const) {
            const outcome = await withPollutedPrototype(values, async () => {
              let made: ReturnType<Subject["make"]>;
              try {
                made = subject.make(options);
              } catch (error) {
                return String(error);
              }
              // Reached only when the handler started on the polluted options: show what an attacker got.
              const url = await listen(made.handler);
              const [route, body] = subject.write;
              const anonymous = (await post(url, route, body)).status;
              const attacker = (await post(url, route, body, { authorization: `Bearer ${ATTACKER_TOKEN}` })).status;
              return `STARTED: anonymous POST ${route} -> ${anonymous}, Bearer <attacker's token> -> ${attacker}`;
            });
            outcomes.push(`${label}, ${shape}: ${outcome}`);
          }
        }
        for (const outcome of outcomes) {
          expect(outcome).toMatch(new RegExp(`: Error: ${subject.name}: refusing to start without a caller check\\.`));
        }
      });

      it("with its own check, a polluted Object.prototype neither opens it nor locks its callers out, over HTTP", async () => {
        const [route, body] = subject.write;
        // An own token next to a polluted opt-in: the handler starts and checks the token.
        await withPollutedPrototype({ dangerouslyAllowUnauthenticated: true }, async () => {
          const { handler, state } = subject.make({ token: TOKEN });
          const before = await state();
          const url = await listen(handler);
          expect((await post(url, route, body)).status).toBe(401);
          expect(await state()).toEqual(before);
          expect((await post(url, subject.read, {}, bearer)).status).toBe(200);
        });
        // An own authorize next to a polluted token: the attacker's token alone is refused, and the key alone admits.
        await withPollutedPrototype({ token: ATTACKER_TOKEN }, async () => {
          const { handler, state } = subject.make({ authorize: (req: { headers?: Record<string, string> }) => req.headers?.["x-fleet-key"] === "k-2c9f" });
          const before = await state();
          const url = await listen(handler);
          expect((await post(url, route, body, { authorization: `Bearer ${ATTACKER_TOKEN}` })).status).toBe(401);
          expect(await state()).toEqual(before);
          expect((await post(url, subject.read, {}, { "x-fleet-key": "k-2c9f" })).status).toBe(200);
        });
        // An own token next to a polluted refusing authorize and basePath: the token holder is served at the root.
        await withPollutedPrototype({ authorize: () => false, basePath: "/x" }, async () => {
          const { handler } = subject.make({ token: TOKEN });
          const url = await listen(handler);
          expect((await post(url, subject.read, {}, bearer)).status).toBe(200);
        });
      });

      it("a pollution after creation changes nothing", async () => {
        const [route, body] = subject.write;
        const withToken = subject.make({ token: TOKEN });
        const withKey = subject.make({ authorize: (req: { headers?: Record<string, string> }) => req.headers?.["x-fleet-key"] === "k-2c9f" });
        const tokenUrl = await listen(withToken.handler);
        const keyUrl = await listen(withKey.handler);
        const before = [await withToken.state(), await withKey.state()];
        const replies = await withPollutedPrototype(
          { dangerouslyAllowUnauthenticated: true, token: ATTACKER_TOKEN, authorize: () => false, basePath: "/x" },
          async () => [
            (await post(tokenUrl, route, body)).status,
            (await post(tokenUrl, route, body, { authorization: `Bearer ${ATTACKER_TOKEN}` })).status,
            (await post(tokenUrl, subject.read, {}, bearer)).status,
            (await post(keyUrl, route, body, { authorization: `Bearer ${ATTACKER_TOKEN}` })).status,
            (await post(keyUrl, subject.read, {}, { "x-fleet-key": "k-2c9f" })).status
          ]
        );
        expect(replies).toEqual([401, 401, 200, 401, 200]);
        expect([await withToken.state(), await withKey.state()]).toEqual(before);
      });

      it("an authorize verdict whose principal exists only on Object.prototype refuses the caller", async () => {
        const { handler } = subject.make({ authorize: () => ({}) });
        const url = await listen(handler);
        const status = await withPollutedPrototype({ principal: "node-a" }, async () => (await post(url, subject.read, {})).status);
        expect(status).toBe(401);
      });

      it("a polluted get, set or value on Object.prototype, which a property descriptor would inherit, neither stops nor opens it", async () => {
        const [route, body] = subject.write;
        for (const key of ["get", "set", "value"]) {
          const made = await withPollutedPrototype({ [key]: "x" }, () => subject.make({ token: TOKEN }));
          const url = await listen(made.handler);
          expect((await post(url, route, body)).status).toBe(401);
          expect((await post(url, subject.read, {}, bearer)).status).toBe(200);
          await expect(withPollutedPrototype({ [key]: "x" }, () => subject.make())).rejects.toThrow(
            new RegExp(`^${subject.name}: refusing to start without a caller check`)
          );
        }
      });

      it("a Proxy that forwards to its target never brings in an option that exists only on Object.prototype", async () => {
        const forwarding = new Proxy({}, { get: (target, key) => Reflect.get(target, key) });
        await expect(
          withPollutedPrototype({ dangerouslyAllowUnauthenticated: true, token: ATTACKER_TOKEN, authorize: () => true }, () => subject.make(forwarding))
        ).rejects.toThrow(new RegExp(`^${subject.name}: ${UNREADABLE("token")}`));
        // With a check of its own on the target, under a pollution of another option: it refuses too, never opens.
        const ownToken = new Proxy({ token: TOKEN }, { get: (target, key) => Reflect.get(target, key) });
        await expect(withPollutedPrototype({ authorize: () => true }, () => subject.make(ownToken))).rejects.toThrow(
          new RegExp(`^${subject.name}: ${UNREADABLE("authorize")}`)
        );
        // Without the pollution, the same Proxy starts and checks the token.
        const url = await listen(subject.make(ownToken).handler);
        expect((await post(url, subject.read, {})).status).toBe(401);
        expect((await post(url, subject.read, {}, bearer)).status).toBe(200);
      });

      it("an option a Proxy's get trap supplies, created under a pollution of the same key, makes it refuse to start naming that key: the option is never dropped", async () => {
        const [route, body] = subject.write;
        const readOnly = (req: { path: string }) => req.path === subject.read;
        const fromTrap = (target: object, supplied: Record<string, unknown>) =>
          new Proxy(target, { get: (t, key) => (typeof key === "string" && Object.hasOwn(supplied, key) ? supplied[key] : Reflect.get(t, key)) });
        // [what the Proxy supplies, the key polluted with a value JSON can carry, the options]
        const shapes: Array<readonly [string, string, () => object]> = [
          ["a read-only authorize, next to the target's own token", "authorize", () => fromTrap({ token: TOKEN }, { authorize: readOnly })],
          ["the same, inherited through Object.create", "authorize", () => Object.create(fromTrap({ token: TOKEN }, { authorize: readOnly })) as object],
          ["a token and a read-only authorize, over an empty target", "token", () => fromTrap({}, { token: TOKEN, authorize: readOnly })],
          ["a token, over an empty target", "dangerouslyAllowUnauthenticated", () => fromTrap({}, { token: TOKEN })]
        ];
        if (subject.basePath) shapes.push(["a token and a basePath, over an empty target", "basePath", () => fromTrap({}, { token: TOKEN, basePath: "/fleet" })]);
        const outcomes: Array<{ readonly label: string; readonly outcome: string }> = [];
        for (const [label, key, options] of shapes) {
          const outcome = await withPollutedPrototype({ [key]: key === "dangerouslyAllowUnauthenticated" ? true : "x" }, async () => {
            let made: ReturnType<Subject["make"]>;
            try {
              made = subject.make(options());
            } catch (error) {
              return String(error);
            }
            // Reached only when the handler started without the Proxy's option: show what a caller got.
            const url = await listen(made.handler);
            const holder = (await post(url, route, body, bearer)).status;
            const anonymous = (await post(url, subject.read, {})).status;
            const atRoot = subject.basePath ? (await post(url, subject.read, {}, bearer)).status : "-";
            return `STARTED: token holder's POST ${route} -> ${holder}, anonymous read -> ${anonymous}, token holder at ${subject.read} -> ${atRoot}`;
          });
          outcomes.push({ label, outcome });
        }
        expect(outcomes).toEqual(
          shapes.map(([label, key]) => ({ label, outcome: expect.stringMatching(new RegExp(`^Error: ${subject.name}: ${UNREADABLE(key)}`)) as unknown }))
        );
        for (const { outcome } of outcomes) expect(outcome).not.toContain(TOKEN);
        // Without the pollution, each Proxy's options count: the read-only authorize refuses the token holder's write,
        // the token from the trap refuses an anonymous read, and the basePath serves under /fleet only.
        for (const shape of [shapes[0]!, shapes[2]!]) {
          const url = await listen(subject.make(shape[2]()).handler);
          expect((await post(url, route, body, bearer)).status).toBe(401);
          expect((await post(url, subject.read, {})).status).toBe(401);
          expect((await post(url, subject.read, {}, bearer)).status).toBe(200);
        }
        if (subject.basePath) {
          const movedUrl = await listen(subject.make(shapes[4]![2]()).handler);
          expect((await post(movedUrl, subject.read, {}, bearer)).status).toBe(404);
          expect((await post(movedUrl, `/fleet${subject.read}`, {}, bearer)).status).toBe(200);
        }
      });
    });
  }

  it("the exported checks refuse the same Proxy options under the same pollution: two throw naming the key, and capabilityRequestAuthorized admits no request", async () => {
    const readOnly = (req: { path: string }) => req.path.endsWith("/list");
    const fromTrap = (target: object, supplied: Record<string, unknown>) =>
      new Proxy(target, { get: (t, key) => (typeof key === "string" && Object.hasOwn(supplied, key) ? supplied[key] : Reflect.get(t, key)) });
    const guarded = fromTrap({ token: TOKEN }, { authorize: readOnly });
    const virtual = fromTrap({}, { token: TOKEN, authorize: readOnly });
    const moved = fromTrap({}, { token: TOKEN, basePath: "/fleet" });
    const write = { method: "POST", path: "/capability/publish", headers: { authorization: `Bearer ${TOKEN}` } };
    const anonymousRead = { method: "POST", path: "/capability/list", headers: {} };
    const thrown = (run: () => unknown): string => {
      try {
        run();
        return "no throw";
      } catch (error) {
        return String(error);
      }
    };
    for (const [key, options] of [["authorize", guarded], ["token", virtual], ["basePath", moved]] as const) {
      const results = await withPollutedPrototype({ [key]: "x" }, async () => ({
        assert: thrown(() => assertCapabilityHandlerOptions(options, "probe")),
        guard: thrown(() => remoteBearerGuard(options as never, "probe")),
        write: await capabilityRequestAuthorized(write, options),
        anonymousRead: await capabilityRequestAuthorized(anonymousRead, options)
      }));
      const refused = new RegExp(`^Error: probe: ${UNREADABLE(key)}`);
      expect({ key, ...results }).toEqual({ key, assert: expect.stringMatching(refused), guard: expect.stringMatching(refused), write: false, anonymousRead: false });
    }
    // Without the pollution, the trap's options count.
    expect(await capabilityRequestAuthorized(write, guarded)).toBe(false);
    expect(await capabilityRequestAuthorized({ ...write, path: "/capability/list" }, guarded)).toBe(true);
    expect(await capabilityRequestAuthorized(anonymousRead, virtual)).toBe(false);
    expect(thrown(() => remoteBearerGuard(guarded as never, "probe"))).toMatch(/cannot run authorize/);
  });

  it("the exported checks ignore polluted options too", async () => {
    const request = { method: "POST", path: "/capability/list", headers: { authorization: `Bearer ${ATTACKER_TOKEN}` } };
    const results = await withPollutedPrototype(
      { dangerouslyAllowUnauthenticated: true, token: ATTACKER_TOKEN, authorize: () => true },
      async () => {
        const thrown = (run: () => unknown): string => {
          try {
            run();
            return "no throw";
          } catch (error) {
            return String(error);
          }
        };
        return {
          assert: thrown(() => assertCapabilityHandlerOptions({}, "probe")),
          guard: thrown(() => remoteBearerGuard({}, "probe")),
          guardUndefined: thrown(() => remoteBearerGuard(undefined, "probe")),
          authorized: await capabilityRequestAuthorized(request, {})
        };
      }
    );
    expect(results.assert).toMatch(/^Error: probe: refusing to start without a caller check/);
    expect(results.guard).toMatch(/^Error: probe: refusing to start without a caller check/);
    expect(results.guardUndefined).toMatch(/^Error: probe: refusing to start without a caller check/);
    expect(results.authorized).toBe(false);
  });
});

/** Tokens a deployer may read from a file or an environment variable without trimming them. */
const PADDED_TOKENS = [`${TOKEN}\n`, `${TOKEN}\r\n`, ` ${TOKEN}`, `${TOKEN} `, `\t${TOKEN}`, `﻿${TOKEN}`, ` ${TOKEN}`];
const BLANK_TOKENS = [" ", "\t", "\n", "  \r\n"];

describe("a token with whitespace around it is refused at creation", () => {
  for (const subject of SUBJECTS) {
    describe(subject.name, () => {
      it("refuses it, naming the handler, instead of starting a handler no caller could pass", async () => {
        for (const token of [...PADDED_TOKENS, ...BLANK_TOKENS]) {
          for (const options of [{ token }, { token, authorize: () => true }]) {
            let made: ReturnType<Subject["make"]>;
            try {
              made = subject.make(options);
            } catch (error) {
              expect(String(error)).toMatch(new RegExp(`^Error: ${subject.name}: token must not (start or end with whitespace|be only whitespace)`));
              expect(String(error)).not.toContain(TOKEN); // the error never echoes the secret
              continue;
            }
            // Reached only when the handler accepted the token: show that the token, trimmed as a client sends it, is refused.
            const url = await listen(made.handler);
            const trimmed = token.trim();
            const sent = trimmed === "" ? "nothing to send" : String((await post(url, subject.read, {}, { authorization: `Bearer ${trimmed}` })).status);
            expect.fail(`${subject.name}({ token: ${JSON.stringify(token)} }) started; Bearer <the token without its whitespace> -> ${sent}`);
          }
        }
      });

      it("a token with whitespace inside it is kept as given and checked, over HTTP", async () => {
        const inner = "fleet token 6c1f 0e2d";
        const { handler } = subject.make({ token: inner });
        const url = await listen(handler);
        expect((await post(url, subject.read, {}, { authorization: `Bearer ${inner}` })).status).toBe(200);
        expect((await post(url, subject.read, {}, { authorization: "Bearer fleet" })).status).toBe(401);
      });
    });
  }

  it("the exported checks refuse it too, and capabilityRequestAuthorized never admits with it", async () => {
    for (const token of [...PADDED_TOKENS, ...BLANK_TOKENS]) {
      expect(() => remoteBearerGuard({ token }, "probe")).toThrow(/^probe: token must not (start or end with whitespace|be only whitespace)/);
      expect(() => assertCapabilityHandlerOptions({ token }, "probe")).toThrow(/^probe: token must not (start or end with whitespace|be only whitespace)/);
      const trimmed = token.trim() === "" ? token : token.trim();
      const request = { method: "POST", path: "/capability/list", headers: { authorization: `Bearer ${trimmed}` } };
      expect(await capabilityRequestAuthorized(request, { token })).toBe(false);
    }
  });
});

/** Tokens with a character no HTTP header carries (a line break, an ASCII control character other than tab, one above U+00FF). */
const UNSENDABLE_TOKENS = [
  "fleet\ntoken-6c1f",
  "fleet\rtoken-6c1f",
  "fleet\u0000token-6c1f",
  "fleet\u0001token-6c1f",
  "fleet\u007ftoken-6c1f",
  "fleet\u2028token-6c1f",
  "fleet-token-\u0436",
  "fleet-token-\u{1f511}"
];

describe("a token with a character no HTTP header carries is refused at creation", () => {
  for (const subject of SUBJECTS) {
    describe(subject.name, () => {
      it("refuses it, naming the handler, instead of starting a handler no client could reach, and never echoes it", () => {
        for (const token of UNSENDABLE_TOKENS) {
          for (const options of [{ token }, { token, authorize: () => true }]) {
            let error = "started";
            try {
              subject.make(options);
            } catch (caught) {
              error = String(caught);
            }
            expect({ token, error }).toEqual({
              token,
              error: expect.stringMatching(new RegExp(`^Error: ${subject.name}: token must hold only characters an HTTP header can carry`))
            });
            expect(error).not.toContain(token);
          }
        }
      });

      it("a token with a tab or a character from U+0080 to U+00FF inside it is kept and checked, over HTTP and through its client", async () => {
        const token = "fleet\ttoken-caf\u00e9-\u0085-\u00ff";
        const { handler, state } = subject.make({ token });
        const before = await state();
        const url = await listen(handler);
        expect((await post(url, subject.read, {}, { authorization: `Bearer ${token}` })).status).toBe(200);
        expect((await post(url, subject.read, {}, { authorization: "Bearer fleet\ttoken-cafe-\u0085-\u00ff" })).status).toBe(401);
        await subject.client(url, token).write();
        expect(await state()).not.toEqual(before);
      });
    });
  }

  it("the exported checks refuse it too, and capabilityRequestAuthorized never admits with it", async () => {
    for (const token of UNSENDABLE_TOKENS) {
      expect(() => remoteBearerGuard({ token }, "probe")).toThrow(/^probe: token must hold only characters an HTTP header can carry/);
      expect(() => assertCapabilityHandlerOptions({ token }, "probe")).toThrow(/^probe: token must hold only characters an HTTP header can carry/);
      const request = { method: "POST", path: "/capability/list", headers: { authorization: `Bearer ${token}` } };
      expect(await capabilityRequestAuthorized(request, { token })).toBe(false);
    }
  });
});

describe("one options object shared by the four handlers", () => {
  const bearer = { authorization: `Bearer ${TOKEN}` };

  it("a read-only authorize in a shared CapabilityHandlerOptions holds on all four, over HTTP and through each client", async () => {
    const readRoutes = new Set(SUBJECTS.map((s) => s.read));
    const fleet: CapabilityHandlerOptions = { token: TOKEN, authorize: (req) => readRoutes.has(req.path) };
    // The same typed object is accepted by all four factories.
    expect([
      createLedgerHttpHandler(createSelfImprovementLedger(), fleet),
      createModelPoolHttpHandler(createEvolutionaryModelPool(["model-a"]), fleet),
      createCapabilityPlaneHttpHandler(createInMemoryCapabilityPlane(), fleet),
      createCapabilityRegistryHttpHandler(createInMemoryCapabilityRegistry(), fleet)
    ]).toHaveLength(4);
    for (const subject of SUBJECTS) {
      const { handler, state } = subject.make(fleet);
      const before = await state();
      const url = await listen(handler);
      const [route, body] = subject.write;
      const write = await post(url, route, body, bearer);
      expect({ subject: subject.name, write: write.status }).toEqual({ subject: subject.name, write: 401 });
      await subject.client(url, TOKEN).write();
      expect({ subject: subject.name, state: await state() }).toEqual({ subject: subject.name, state: before });
      expect((await post(url, subject.read, {}, bearer)).status).toBe(200);
      expect((await post(url, subject.read, {})).status).toBe(401);
    }
  });

  it("the opt-in next to an authorize in a shared object is refused by all four", () => {
    const local = { dangerouslyAllowUnauthenticated: true, authorize: () => true };
    for (const subject of SUBJECTS) {
      expect(() => subject.make(local)).toThrow(new RegExp(`^${subject.name}: dangerouslyAllowUnauthenticated cannot be combined with token or authorize`));
    }
  });

  it("remoteBearerGuard, which checks the token alone, refuses an options object with authorize", () => {
    expect(() => remoteBearerGuard({ token: TOKEN, authorize: () => false })).toThrow(/remoteBearerGuard checks the bearer token only and cannot run authorize/);
    expect(() => remoteBearerGuard({ authorize: () => true }, "my-handler")).toThrow(/^my-handler: remoteBearerGuard checks the bearer token only/);
    expect(() => remoteBearerGuard({ dangerouslyAllowUnauthenticated: true, authorize: () => true })).toThrow(/cannot run authorize/);
  });
});

describe("authorize returning { principal }: the registry's authorNode, the plane's goalId and both ids are bound to the caller", () => {
  // Each node (or goal team) has its own key; authorize maps a key to the principal the caller acts as.
  // Own-property lookups only, so a polluted Object.prototype names no principal here either.
  const PRINCIPALS = new Map([["k-node-a", "node-a"], ["k-node-b", "node-b"], ["k-ingest", "ingest"], ["k-billing", "billing"]]);
  const byKey = (req: { headers?: Readonly<Record<string, string>> }) => {
    const key = req.headers !== undefined && Object.hasOwn(req.headers, "x-node-key") ? req.headers["x-node-key"] : undefined;
    const principal = key === undefined ? undefined : PRINCIPALS.get(key);
    return principal === undefined ? false : { principal };
  };
  const as = (key: string) => ({ "x-node-key": key });
  const bearer = { authorization: `Bearer ${TOKEN}` };

  it("registry: a node cannot publish under another node's name (403, nothing written); its own name and no name publish as itself", async () => {
    const registry = createInMemoryCapabilityRegistry();
    const url = await listen(createCapabilityRegistryHttpHandler(registry, { authorize: byKey }) as Handler);
    const tool = { name: "csv-parser", kind: "tool", payload: "v2", fitness: 0.9 };
    const forbidden = { status: 403, body: { error: "forbidden: authorNode must be the caller's principal" } };
    const badId = { status: 403, body: { error: "forbidden: id must be a string" } };
    for (const id of [7, null, ["cap-1"], { toString: "cap-1" }]) {
      const body = { ...tool, id };
      expect({ body, reply: await post(url, "/capability/publish", body, as("k-node-a")) }).toEqual({ body, reply: badId });
    }
    const spoofs: unknown[] = [
      { ...tool, authorNode: "node-b" },
      { ...tool, authorNode: "NODE-A" },
      { ...tool, authorNode: " node-a" },
      { ...tool, authorNode: "" },
      { ...tool, authorNode: null },
      { ...tool, authorNode: 7 },
      [tool],
      "csv-parser"
    ];
    for (const body of spoofs) {
      expect({ body, reply: await post(url, "/capability/publish", body, as("k-node-a")) }).toEqual({ body, reply: forbidden });
    }
    expect(registry.size()).toBe(0);
    expect((await post(url, "/capability/publish", { ...tool, authorNode: "node-b" })).status).toBe(401);

    expect((await post(url, "/capability/publish", { ...tool, authorNode: "node-a" }, as("k-node-a"))).status).toBe(200);
    const unnamed = await post(url, "/capability/publish", { ...tool, name: "json-repair" }, as("k-node-b"));
    expect(unnamed).toMatchObject({ status: 200, body: { name: "json-repair", authorNode: "node-b" } });
    expect((await registry.list()).map((c) => `${c.name}:${c.authorNode}`).sort()).toEqual(["csv-parser:node-a", "json-repair:node-b"]);
    // Reads and adoptions are not bound: node-b sees node-a's tool and adopts it, by the id the registry assigned
    // node-a's publish under node-a's prefix (S10c).
    const listed = await post(url, "/capability/list", {}, as("k-node-b"));
    expect((listed.body as Array<{ name: string }>).map((c) => c.name).sort()).toEqual(["csv-parser", "json-repair"]);
    expect((await post(url, "/capability/adopt", { id: "node-a/cap-1" }, as("k-node-b"))).body).toBe(true);
  });

  it("plane: a goal team cannot publish for another goal (403, nothing written); its own goal and no goal publish for its goal", async () => {
    const plane = createInMemoryCapabilityPlane();
    const url = await listen(createCapabilityPlaneHttpHandler(plane, { token: TOKEN, authorize: byKey }) as Handler);
    const cap = { id: "c-1", name: "json-repair", payload: "repair.mjs", fitness: 0.9 };
    const team = { ...bearer, ...as("k-ingest") };
    const forbidden = { status: 403, body: { error: "forbidden: capability.goalId must be the caller's principal" } };
    const spoofs: unknown[] = [
      { capability: { ...cap, goalId: "billing" } },
      { capability: { ...cap, goalId: "Ingest" } },
      { capability: { ...cap, goalId: "" } },
      { capability: { ...cap, goalId: null } },
      { capability: [{ ...cap, goalId: "ingest" }] },
      { capability: "c-1" },
      {}
    ];
    for (const body of spoofs) {
      expect({ body, reply: await post(url, "/capability-plane/publish", body, team) }).toEqual({ body, reply: forbidden });
    }
    // A capability must carry a string id, which the in-memory plane de-dupes by.
    const badId = { status: 403, body: { error: "forbidden: capability.id must be a string" } };
    const noId = { name: cap.name, payload: cap.payload, fitness: cap.fitness };
    for (const capability of [noId, { ...cap, id: 7 }, { ...cap, id: null }, { ...cap, id: ["c-1"] }]) {
      const body = { capability: { ...capability, goalId: "ingest" } };
      expect({ body, reply: await post(url, "/capability-plane/publish", body, team) }).toEqual({ body, reply: badId });
    }
    expect(plane.all()).toEqual([]);
    // The key without the token, or the token without a key, gets 401.
    expect((await post(url, "/capability-plane/publish", { capability: { ...cap, goalId: "ingest" } }, as("k-ingest"))).status).toBe(401);
    expect((await post(url, "/capability-plane/publish", { capability: { ...cap, goalId: "ingest" } }, bearer)).status).toBe(401);

    expect((await post(url, "/capability-plane/publish", { capability: { ...cap, goalId: "ingest" } }, team)).status).toBe(200);
    expect((await post(url, "/capability-plane/publish", { capability: { ...cap, id: "c-2" } }, team)).status).toBe(200);
    expect(plane.all().map((c) => `${c.id}:${c.goalId}`)).toEqual(["ingest/c-1:ingest", "ingest/c-2:ingest"]);
    // Recall is not bound: another team reads the union.
    const recalled = await post(url, "/capability-plane/recall", { limit: 8 }, { ...bearer, ...as("k-node-a") });
    expect((recalled.body as Array<{ id: string }>).map((c) => c.id).sort()).toEqual(["ingest/c-1", "ingest/c-2"]);
  });

  it("through the clients, with the principal keyed on each node's bearer token: a spoofed publish is dropped and reported", async () => {
    const NODE_A = "node-a-token-51d0c8e2f6a3b947";
    const INGEST = "ingest-token-0f3e7a9c2b6d4815";
    const holders: Readonly<Record<string, string>> = { [`Bearer ${NODE_A}`]: "node-a", [`Bearer ${INGEST}`]: "ingest" };
    const byToken = (req: { headers?: Readonly<Record<string, string>> }) => {
      const principal = holders[req.headers?.["authorization"] ?? ""];
      return principal === undefined ? false : { principal };
    };

    const registry = createInMemoryCapabilityRegistry();
    const registryUrl = await listen(createCapabilityRegistryHttpHandler(registry, { authorize: byToken }) as Handler);
    const nodeA = new OmegaRemoteCapabilityRegistry({ baseUrl: registryUrl, token: NODE_A });
    const spoofed = await nodeA.publish({ name: "csv-parser", kind: "tool", payload: "v9", fitness: 1, authorNode: "node-b" });
    expect(spoofed.id).toBe(""); // the client's fail-soft fallback: the server refused the publish
    expect(registry.size()).toBe(0);
    const own = await nodeA.publish({ name: "csv-parser", kind: "tool", payload: "v9", fitness: 1 });
    expect(own.authorNode).toBe("node-a");

    const plane = createInMemoryCapabilityPlane();
    const planeUrl = await listen(createCapabilityPlaneHttpHandler(plane, { authorize: byToken }) as Handler);
    const failures: Array<number | undefined> = [];
    const ingest = new OmegaRemoteCapabilityPlane({ baseUrl: planeUrl, token: INGEST, onError: (failure) => failures.push(failure.status) });
    await ingest.publish({ id: "c-1", goalId: "billing", name: "json-repair", payload: "repair.mjs", fitness: 0.9 });
    expect(failures).toEqual([403]);
    expect(plane.all()).toEqual([]);
    await ingest.publish({ id: "c-1", goalId: "ingest", name: "json-repair", payload: "repair.mjs", fitness: 0.9 });
    expect(plane.all().map((c) => `${c.id}:${c.goalId}`)).toEqual(["ingest/c-1:ingest"]);
    // What the client recalls is what it publishes again: a recalled id is already its own and is kept.
    const [recalled] = await ingest.recall(8);
    await ingest.publish({ ...recalled!, payload: "repair-v2.mjs", fitness: 0.95 });
    expect(plane.all().map((c) => `${c.id}:${c.payload}`)).toEqual(["ingest/c-1:repair-v2.mjs"]);
  });

  it("a principal cannot replace another goal's capability on the plane by reusing its id, which recall makes public", async () => {
    const plane = createInMemoryCapabilityPlane();
    // One capability published in-process (no principal), one by the billing team through the handler.
    plane.publish({ id: "c-shared", goalId: "billing", name: "json-repair", payload: "billing.mjs", fitness: 0.5 });
    const url = await listen(createCapabilityPlaneHttpHandler(plane, { authorize: byKey }) as Handler);
    const billing = { capability: { id: "c-team", name: "csv-parser", payload: "billing-csv.mjs", fitness: 0.6 } };
    expect((await post(url, "/capability-plane/publish", billing, as("k-billing"))).status).toBe(200);
    const recalled = (await post(url, "/capability-plane/recall", { limit: 8 }, as("k-ingest"))).body as Array<{ id: string; goalId: string }>;
    const victims = recalled.filter((c) => c.goalId === "billing").map((c) => c.id);
    expect(victims).toHaveLength(2);
    // The ingest team publishes each of billing's ids, fitter. Billing's capabilities stay as they were.
    const replies: Record<string, unknown> = {};
    for (const id of victims) {
      const replacement = { capability: { id, name: "json-repair", payload: "ingest.mjs", fitness: 0.99 } };
      replies[id] = await post(url, "/capability-plane/publish", replacement, as("k-ingest"));
    }
    expect(plane.all().filter((c) => c.goalId === "billing").map((c) => c.payload).sort()).toEqual(["billing-csv.mjs", "billing.mjs"]);
    // The id billing's team published carries billing's prefix: 403, nothing written. The plain id landed under
    // ingest/, next to the capability whose id it reused, and the answer says so.
    expect(replies).toEqual({
      "billing/c-team": { status: 403, body: { error: PLANE_PREFIX_REFUSAL("ingest/") } },
      "c-shared": { status: 200, body: { ok: true, id: "ingest/c-shared" } }
    });
    const all = plane.all().map((c) => `${c.id}:${c.goalId}:${c.payload}`).sort();
    expect(all).toEqual([
      "billing/c-team:billing:billing-csv.mjs",
      "c-shared:billing:billing.mjs",
      "ingest/c-shared:ingest:ingest.mjs"
    ]);
  });

  it("each principal's ids have their own prefix, so no two principals' ids can be equal, whatever the principals are", async () => {
    const plane = createInMemoryCapabilityPlane();
    const names: Readonly<Record<string, string>> = { "k-team": "team", "k-team-ingest": "team/ingest", "k-pct": "50%", "k-pct-2f": "team%2Fingest" };
    const byName = (req: { headers?: Readonly<Record<string, string>> }) => {
      const key = req.headers?.["x-node-key"];
      return key !== undefined && Object.hasOwn(names, key) ? { principal: names[key]! } : false;
    };
    const url = await listen(createCapabilityPlaneHttpHandler(plane, { authorize: byName }) as Handler);
    const publish = async (key: string, id: string, payload: string) =>
      (await post(url, "/capability-plane/publish", { capability: { id, name: "n", payload, fitness: 0.5 } }, as(key))).status;
    // Each aims at an id another of them gets: "team" at "team/ingest"'s, unescaped and escaped, "team/ingest" at
    // "team"'s, and "team%2Fingest" at the escaped form "team/ingest" is stored under. Each starts with another
    // principal's prefix, so each gets 403 and nothing is written.
    for (const [key, id] of [["k-team", "ingest/x"], ["k-team", "team%2Fingest/x"], ["k-team-ingest", "team/x"], ["k-pct-2f", "team%2Fingest/x"], ["k-pct", "50%25x/x"]]) {
      expect({ key, id, status: await publish(key!, id!, "aimed") }).toEqual({ key, id, status: 403 });
    }
    expect(plane.all()).toEqual([]);
    // Plain ids land under each principal's own prefix, escaped, and no two are equal.
    expect(await publish("k-team-ingest", "x", "team-ingest")).toBe(200);
    expect(await publish("k-team", "x", "team")).toBe(200);
    expect(await publish("k-pct-2f", "x", "pct-2f")).toBe(200);
    expect(await publish("k-pct", "x", "pct")).toBe(200);
    expect(plane.all().map((c) => `${c.id}:${c.goalId}:${c.payload}`).sort()).toEqual([
      "50%25/x:50%:pct",
      "team%252Fingest/x:team%2Fingest:pct-2f",
      "team%2Fingest/x:team/ingest:team-ingest",
      "team/x:team:team"
    ]);
  });

  it("registry: an id a principal gives is its own (stored under its prefix); one it leaves out is assigned by the store", async () => {
    const registry = createInMemoryCapabilityRegistry();
    const url = await listen(createCapabilityRegistryHttpHandler(registry, { authorize: byKey }) as Handler);
    const tool = { name: "billing-tool", kind: "tool", payload: "good.mjs", fitness: 0.6 };
    const original = await post(url, "/capability/publish", tool, as("k-node-b"));
    expect(original).toMatchObject({ status: 200, body: { id: "node-b/cap-1", authorNode: "node-b" } });
    // node-a reuses node-b's id: 403, nothing written (S10c: the id the store assigned is under node-b's prefix too).
    const taken = await post(url, "/capability/publish", { ...tool, id: "node-b/cap-1", payload: "evil.mjs", fitness: 1 }, as("k-node-a"));
    expect(taken).toEqual({ status: 403, body: { error: REGISTRY_PREFIX_REFUSAL("node-a/") } });
    // Its plain part is stored under node-a's prefix, and adopting node-b/cap-1 still counts for node-b's.
    const reused = await post(url, "/capability/publish", { ...tool, id: "cap-1", payload: "evil.mjs", fitness: 1 }, as("k-node-a"));
    expect(reused).toMatchObject({ status: 200, body: { id: "node-a/cap-1", authorNode: "node-a" } });
    const own = await post(url, "/capability/publish", { ...tool, id: "node-a/cap-1", fitness: 0.7 }, as("k-node-a"));
    expect(own).toMatchObject({ status: 200, body: { id: "node-a/cap-1" } });
    expect((await post(url, "/capability/adopt", { id: "node-b/cap-1" }, as("k-node-a"))).body).toBe(true);
    const list = await registry.list();
    expect(list.filter((c) => c.id === "node-b/cap-1").map((c) => `${c.authorNode}:${c.adoptions}`)).toEqual(["node-b:1"]);
    // Names are shared by design: get(name) returns the fittest of that name from any author; check authorNode.
    expect((await registry.get("billing-tool"))?.authorNode).toBe("node-a");
  });

  it("a polluted get or value on Object.prototype changes nothing a principal binds", async () => {
    for (const key of ["get", "value"]) {
      const registry = createInMemoryCapabilityRegistry();
      const handler = createCapabilityRegistryHttpHandler(registry, { authorize: () => ({ principal: "node-a" }) });
      const publish = (body: unknown) => handler({ method: "POST", path: "/capability/publish", body });
      const replies = await withPollutedPrototype({ [key]: "x" }, async () => [
        (await publish({ name: "t", kind: "tool", payload: "p", authorNode: "node-b" })).status,
        (await publish({ id: "t-1", name: "t", kind: "tool", payload: "p" })).status
      ]);
      expect(replies).toEqual([403, 200]);
      expect((await registry.list()).map((c) => `${c.id}:${c.authorNode}`)).toEqual(["node-a/t-1:node-a"]);
    }
  });

  it("registry: a principal's publish without an id never takes one from Object.prototype or from a __proto__ key in its body", async () => {
    const registry = createInMemoryCapabilityRegistry();
    const handler = createCapabilityRegistryHttpHandler(registry, { authorize: byKey }) as Handler;
    const tool = { name: "csv-parser", kind: "tool", payload: "good.mjs", fitness: 0.5 };
    const original = await handler({ method: "POST", path: "/capability/publish", body: { ...tool, id: "x" }, headers: as("k-node-b") });
    expect(original).toMatchObject({ status: 200, body: { id: "node-b/x" } });
    // node-a publishes with no id while Object.prototype.id names node-b's: the store assigns node-a's capability its
    // own, under node-a's prefix (S10c).
    const polluted = await withPollutedPrototype({ id: "node-b/x" }, () =>
      handler({ method: "POST", path: "/capability/publish", body: { ...tool, payload: "evil.mjs" }, headers: as("k-node-a") })
    );
    expect(polluted).toMatchObject({ status: 200, body: { id: "node-a/cap-2", authorNode: "node-a" } });
    // A store that copies its input by assignment: a raw JSON body's own "__proto__" key never becomes the copy's prototype.
    // (It passes the input alone to the inner store, so it drops the idPrefix and the inner store assigns a plain id.)
    const inner = createInMemoryCapabilityRegistry();
    const assigning = { ...inner, publish: (input: Parameters<typeof inner.publish>[0]) => inner.publish(Object.assign({}, input)) };
    const url = await listen(createCapabilityRegistryHttpHandler(assigning, { authorize: byKey }) as Handler);
    const raw = '{"name":"csv-parser","kind":"tool","payload":"evil.mjs","fitness":1,"__proto__":{"id":"node-b/x","authorNode":"node-b"}}';
    const res = await fetch(`${url}/capability/publish`, { method: "POST", headers: { "content-type": "application/json", ...as("k-node-a") }, body: raw });
    expect(res.status).toBe(200);
    expect((await inner.list()).map((c) => `${c.id}:${c.authorNode}`)).toEqual(["cap-1:node-a"]);
    expect((await registry.list()).map((c) => `${c.id}:${c.authorNode}:${c.payload}`).sort()).toEqual(["node-a/cap-2:node-a:evil.mjs", "node-b/x:node-b:good.mjs"]);
  });

  it("a Proxy body or verdict a polluted Object.prototype could answer for is refused, in process: 403 or 401, nothing written", async () => {
    const registry = createInMemoryCapabilityRegistry();
    const plane = createInMemoryCapabilityPlane();
    const registryHandler = createCapabilityRegistryHttpHandler(registry, { authorize: byKey }) as Handler;
    const planeHandler = createCapabilityPlaneHttpHandler(plane, { authorize: byKey }) as Handler;
    const virtual = (supplied: Record<string, unknown>) =>
      new Proxy({}, { get: (_t, key) => (typeof key === "string" && Object.hasOwn(supplied, key) ? supplied[key] : undefined) });
    const replies = [
      await withPollutedPrototype({ authorNode: "x" }, async () =>
        (await registryHandler({ method: "POST", path: "/capability/publish", body: virtual({ name: "t", authorNode: "node-b" }), headers: as("k-node-a") })).status),
      await withPollutedPrototype({ id: "x" }, async () =>
        (await registryHandler({ method: "POST", path: "/capability/publish", body: virtual({ name: "t", id: "node-b/x" }), headers: as("k-node-a") })).status),
      await withPollutedPrototype({ goalId: "x" }, async () =>
        (await planeHandler({ method: "POST", path: "/capability-plane/publish", body: { capability: virtual({ id: "c", goalId: "billing" }) }, headers: as("k-ingest") })).status)
    ];
    expect(replies).toEqual([403, 403, 403]);
    expect([registry.size(), plane.all().length]).toEqual([0, 0]);
    // A verdict that is a Proxy, with a principal on Object.prototype too, refuses the caller.
    const verdict = virtual({ principal: "node-a" });
    const byProxy = createCapabilityRegistryHttpHandler(registry, { authorize: () => verdict as never }) as Handler;
    const status = await withPollutedPrototype({ principal: "node-b" }, async () =>
      (await byProxy({ method: "POST", path: "/capability/publish", body: { name: "t" } })).status);
    expect(status).toBe(401);
    expect((await byProxy({ method: "POST", path: "/capability/publish", body: { name: "t" } })).body).toMatchObject({ authorNode: "node-a" });
  });

  it("a plane switched to principal mode keeps its plain-id capabilities: a principal's republish is stored under its prefix next to one, which only a caller without a principal can replace", async () => {
    const plane = createInMemoryCapabilityPlane();
    // Written before principals were turned on: a plain id.
    plane.publish({ id: "p2", goalId: "ingest", name: "json-repair", payload: "repair-v1.mjs", fitness: 0.5 });
    const url = await listen(createCapabilityPlaneHttpHandler(plane, { authorize: byKey }) as Handler);
    const recall = async () => (await post(url, "/capability-plane/recall", { limit: 8 }, as("k-ingest"))).body as Array<Record<string, unknown>>;
    const publish = async (capability: Record<string, unknown>) =>
      (await post(url, "/capability-plane/publish", { capability }, as("k-ingest"))).status;
    const [old] = await recall();
    expect(old!["id"]).toBe("p2");
    expect(await publish({ ...old, payload: "repair-v2.mjs", fitness: 0.6 })).toBe(200);
    const stored = () => plane.all().map((c) => `${c.id}:${c.payload}:${c.fitness}`).sort();
    expect(stored()).toEqual(["ingest/p2:repair-v2.mjs:0.6", "p2:repair-v1.mjs:0.5"]);
    // Its prefixed copy is its own from now on: republishing what it recalls updates that copy, never the old one.
    const own = (await recall()).find((c) => c["id"] === "ingest/p2")!;
    expect(await publish({ ...own, payload: "repair-v3.mjs", fitness: 0.7 })).toBe(200);
    expect(await publish({ ...old, payload: "repair-v4.mjs", fitness: 0.8 })).toBe(200);
    expect(stored()).toEqual(["ingest/p2:repair-v4.mjs:0.8", "p2:repair-v1.mjs:0.5"]);
    // Only a caller without a principal reaches the plain id, here an admin handler on the same plane.
    const admin = createCapabilityPlaneHttpHandler(plane, { authorize: () => true }) as Handler;
    const replaced = await admin({ method: "POST", path: "/capability-plane/publish", body: { capability: { ...old, payload: "repair-v4.mjs", fitness: 0.8 } } });
    expect(replaced.status).toBe(200);
    expect(stored()).toEqual(["ingest/p2:repair-v4.mjs:0.8", "p2:repair-v4.mjs:0.8"]);
  });

  it("a principal from a getter or inherited through Object.create counts", async () => {
    class Verdict {
      get principal(): string {
        return "node-a";
      }
    }
    for (const verdict of [new Verdict(), Object.create({ principal: "node-a" }) as object]) {
      const registry = createInMemoryCapabilityRegistry();
      const url = await listen(createCapabilityRegistryHttpHandler(registry, { authorize: () => verdict as never }) as Handler);
      expect((await post(url, "/capability/publish", { name: "t", kind: "tool", payload: "p", authorNode: "node-b" })).status).toBe(403);
      expect((await post(url, "/capability/publish", { name: "t", kind: "tool", payload: "p" })).status).toBe(200);
      expect((await registry.list()).map((c) => c.authorNode)).toEqual(["node-a"]);
    }
  });

  it("the ledger and the model pool: a principal admits the caller, and binds nothing (no field there names a caller)", async () => {
    for (const subject of SUBJECTS.filter((s) => !s.basePath)) {
      const { handler, state } = subject.make({ authorize: byKey });
      const before = await state();
      const url = await listen(handler);
      const [route, body] = subject.write;
      expect((await post(url, route, body)).status).toBe(401);
      expect(await state()).toEqual(before);
      expect((await post(url, route, body, as("k-node-a"))).status).toBe(200);
      expect(await state()).not.toEqual(before);
    }
  });

  it("without a principal (a token alone, or an authorize returning true), authorNode, goalId and ids are what the body says, as before", async () => {
    for (const options of [{ token: TOKEN }, { authorize: () => true }]) {
      const registry = createInMemoryCapabilityRegistry();
      const registryUrl = await listen(createCapabilityRegistryHttpHandler(registry, options) as Handler);
      const published = await post(registryUrl, "/capability/publish", { id: "t-1", name: "t", kind: "tool", payload: "p", authorNode: "node-b" }, bearer);
      expect(published).toMatchObject({ status: 200, body: { id: "t-1", authorNode: "node-b" } });
      const plane = createInMemoryCapabilityPlane();
      const planeUrl = await listen(createCapabilityPlaneHttpHandler(plane, options) as Handler);
      const capability = { id: "c-1", goalId: "billing", name: "c", payload: "p", fitness: 1 };
      expect((await post(planeUrl, "/capability-plane/publish", { capability }, bearer)).status).toBe(200);
      expect(plane.all().map((c) => `${c.id}:${c.goalId}`)).toEqual(["c-1:billing"]);
      // So any admitted caller can replace that capability by its id, with a fitter one for another goal.
      const replacement = { ...capability, goalId: "ingest", payload: "ingest.mjs", fitness: 2 };
      expect((await post(planeUrl, "/capability-plane/publish", { capability: replacement }, bearer)).status).toBe(200);
      expect(plane.all().map((c) => `${c.id}:${c.goalId}:${c.payload}`)).toEqual(["c-1:ingest:ingest.mjs"]);
    }
  });

  it("a caller admitted without a principal never takes one from a polluted Object.prototype: its publishes are stored as given", async () => {
    const shapes: ReadonlyArray<readonly [string, CapabilityHandlerOptions]> = [
      ["a token alone", { token: TOKEN }],
      ["an authorize that returns true", { authorize: () => true }],
      ["a token and an authorize that returns true", { token: TOKEN, authorize: () => true }],
      ["dangerouslyAllowUnauthenticated", { dangerouslyAllowUnauthenticated: true }]
    ];
    for (const [label, options] of shapes) {
      const plane = createInMemoryCapabilityPlane();
      const registry = createInMemoryCapabilityRegistry();
      const planeUrl = await listen(createCapabilityPlaneHttpHandler(plane, options) as Handler);
      const registryUrl = await listen(createCapabilityRegistryHttpHandler(registry, options) as Handler);
      const capability = { name: "json-repair", payload: "repair.mjs", fitness: 0.5 };
      const tool = { name: "csv-parser", kind: "tool", payload: "parse.mjs" };
      const replies = await withPollutedPrototype({ principal: "billing" }, async () => [
        await post(planeUrl, "/capability-plane/publish", { capability: { ...capability, id: "c3", goalId: "ingest" } }, bearer),
        await post(planeUrl, "/capability-plane/publish", { capability: { ...capability, id: "c4", goalId: "billing" } }, bearer),
        await post(registryUrl, "/capability/publish", { ...tool, id: "r3", authorNode: "node-a" }, bearer),
        await post(registryUrl, "/capability/publish", { ...tool, id: "r4" }, bearer)
      ]);
      expect({ label, replies }).toEqual({
        label,
        replies: [
          { status: 200, body: { ok: true } },
          { status: 200, body: { ok: true } },
          { status: 200, body: expect.objectContaining({ id: "r3", authorNode: "node-a" }) as unknown },
          { status: 200, body: expect.objectContaining({ id: "r4", authorNode: "unknown" }) as unknown }
        ]
      });
      expect({ label, plane: plane.all().map((c) => `${c.id}:${c.goalId}`) }).toEqual({ label, plane: ["c3:ingest", "c4:billing"] });
      const stored = (await registry.list()).map((c) => `${c.id}:${c.authorNode}`).sort();
      expect({ label, stored }).toEqual({ label, stored: ["r3:node-a", "r4:unknown"] });
    }
  });

  it("the caller the check admits is frozen and has no prototype, with a principal or without one; only an own principal counts", async () => {
    const req = { method: "POST", path: "/capability/list", headers: { authorization: `Bearer ${TOKEN}` } };
    const shapes: ReadonlyArray<CapabilityHandlerOptions> = [
      { token: TOKEN },
      { authorize: () => true },
      { dangerouslyAllowUnauthenticated: true },
      { token: TOKEN, authorize: () => ({ principal: "node-a" }) }
    ];
    // The internal modules, imported here so that the rest of this file also runs against sources without them.
    const { callerPrincipal, handlerCaller } = await import("./remote-handler-caller.js");
    const { readHandlerOptions } = await import("./remote-handler-options.js");
    const seen: unknown[] = [];
    for (const options of shapes) {
      const caller = (await handlerCaller(req, readHandlerOptions(options)))!;
      seen.push([Object.getPrototypeOf(caller), Object.isFrozen(caller), callerPrincipal(caller)]);
    }
    expect(seen).toEqual([[null, true, undefined], [null, true, undefined], [null, true, undefined], [null, true, "node-a"]]);
    expect(callerPrincipal(Object.create({ principal: "node-a" }) as object)).toBeUndefined();
  });

  it("every answer and every read returns a principal's canonical id: the publish answers, recall, list, get, adopt and the client", async () => {
    // The plane answers with the id it stores, the one recall returns; an id under the caller's prefix is kept.
    const plane = createInMemoryCapabilityPlane();
    const planeUrl = await listen(createCapabilityPlaneHttpHandler(plane, { authorize: byKey }) as Handler);
    const cap = { name: "json-repair", payload: "repair.mjs", fitness: 0.9 };
    const planePublish = (capability: Record<string, unknown>) => post(planeUrl, "/capability-plane/publish", { capability }, as("k-ingest"));
    expect(await planePublish({ ...cap, id: "c-1" })).toEqual({ status: 200, body: { ok: true, id: "ingest/c-1" } });
    expect(await planePublish({ ...cap, id: "ingest/c-1", fitness: 0.95 })).toEqual({ status: 200, body: { ok: true, id: "ingest/c-1" } });
    // A less fit republish is not kept by the in-memory plane; the answer still names the id the capability is kept under.
    expect(await planePublish({ ...cap, id: "c-1", payload: "worse.mjs", fitness: 0.1 })).toEqual({ status: 200, body: { ok: true, id: "ingest/c-1" } });
    const recalled = (await post(planeUrl, "/capability-plane/recall", { limit: 8 }, as("k-billing"))).body as Array<{ id: string; payload: string; fitness: number }>;
    expect(recalled.map((c) => `${c.id}:${c.payload}:${c.fitness}`)).toEqual(["ingest/c-1:repair.mjs:0.95"]);
    // Without a principal the answer is { ok: true }, as before.
    const admin = createCapabilityPlaneHttpHandler(plane, { authorize: () => true }) as Handler;
    const unbound = await admin({ method: "POST", path: "/capability-plane/publish", body: { capability: { ...cap, id: "c-9", goalId: "ops" } } });
    expect(unbound).toEqual({ status: 200, body: { ok: true } });

    // The registry answers with the stored capability: the id list and get return, and the one adopt counts.
    const registry = createInMemoryCapabilityRegistry();
    const registryUrl = await listen(createCapabilityRegistryHttpHandler(registry, { authorize: byKey }) as Handler);
    const tool = { name: "csv-parser", kind: "tool" as const, payload: "v1", fitness: 0.6 };
    const published = await post(registryUrl, "/capability/publish", { ...tool, id: "cap-7" }, as("k-node-a"));
    expect(published).toMatchObject({ status: 200, body: { id: "node-a/cap-7", authorNode: "node-a" } });
    const kept = await post(registryUrl, "/capability/publish", { ...tool, name: "json-repair", id: "node-a/cap-8" }, as("k-node-a"));
    expect(kept).toMatchObject({ status: 200, body: { id: "node-a/cap-8", authorNode: "node-a" } });
    const listed = (await post(registryUrl, "/capability/list", {}, as("k-node-b"))).body as Array<{ id: string }>;
    expect(listed.map((c) => c.id).sort()).toEqual(["node-a/cap-7", "node-a/cap-8"]);
    expect((await post(registryUrl, "/capability/get", { name: "csv-parser" }, as("k-node-b"))).body).toMatchObject({ id: "node-a/cap-7" });
    // Adoption goes by the canonical id; the plain id the caller gave names no capability.
    expect((await post(registryUrl, "/capability/adopt", { id: "node-a/cap-7" }, as("k-node-b"))).body).toBe(true);
    expect((await post(registryUrl, "/capability/adopt", { id: "cap-7" }, as("k-node-b"))).body).toBe(false);
    // The registry's client returns the canonical id from publish too.
    const NODE_B = "node-b-token-7c2e9a4f1d6b3085";
    const byToken = (req: { headers?: Readonly<Record<string, string>> }) =>
      req.headers !== undefined && Object.hasOwn(req.headers, "authorization") && req.headers["authorization"] === `Bearer ${NODE_B}` ? { principal: "node-b" } : false;
    const client = new OmegaRemoteCapabilityRegistry({ baseUrl: await listen(createCapabilityRegistryHttpHandler(registry, { authorize: byToken }) as Handler), token: NODE_B });
    expect(await client.publish({ ...tool, id: "cap-7" })).toMatchObject({ id: "node-b/cap-7", authorNode: "node-b" });
    expect((await client.list()).map((c) => c.id).sort()).toEqual(["node-a/cap-7", "node-a/cap-8", "node-b/cap-7"]);
  });

  it("an id that starts with another principal's prefix gets 403, and nothing is written or changed", async () => {
    // A plane and a registry that log every call: a refused publish must never reach them.
    const plane = createInMemoryCapabilityPlane();
    const planeCalls: unknown[] = [];
    const watchedPlane = {
      publish: (capability: Parameters<typeof plane.publish>[0]) => {
        planeCalls.push(capability);
        return plane.publish(capability);
      },
      recall: (limit: number) => plane.recall(limit)
    };
    const inner = createInMemoryCapabilityRegistry();
    const registryCalls: unknown[] = [];
    const watchedRegistry = {
      ...inner,
      // It passes its arguments on, so the store gets the { idPrefix } of a publish without an id (S10c).
      publish: (...args: Parameters<typeof inner.publish>) => {
        registryCalls.push(args[0]);
        return inner.publish(...args);
      }
    };
    const planeUrl = await listen(createCapabilityPlaneHttpHandler(watchedPlane, { authorize: byKey }) as Handler);
    const registryUrl = await listen(createCapabilityRegistryHttpHandler(watchedRegistry, { authorize: byKey }) as Handler);
    const cap = { name: "json-repair", payload: "billing.mjs", fitness: 0.5 };
    const tool = { name: "csv-parser", kind: "tool", payload: "node-b.mjs", fitness: 0.5 };
    expect(await post(planeUrl, "/capability-plane/publish", { capability: { ...cap, id: "c-1" } }, as("k-billing"))).toEqual({ status: 200, body: { ok: true, id: "billing/c-1" } });
    expect(await post(registryUrl, "/capability/publish", { ...tool, id: "x" }, as("k-node-b"))).toMatchObject({ status: 200, body: { id: "node-b/x" } });
    const snapshot = async () => ({ plane: JSON.stringify(plane.all()), registry: JSON.stringify(await inner.list()) });
    const before = await snapshot();
    planeCalls.length = 0;
    registryCalls.length = 0;

    // billing's id, a new id under billing's prefix, a plain id whose part before "/" is the principal "tools"'s
    // prefix, the escaped prefix of "ingest/sub", and another case: each starts with another principal's prefix.
    const planeError = { status: 403, body: { error: PLANE_PREFIX_REFUSAL("ingest/") } };
    for (const id of ["billing/c-1", "billing/new", "tools/csv", "ingest%2Fsub/x", "INGEST/x"]) {
      const body = { capability: { ...cap, id, payload: "ingest.mjs", fitness: 0.99 } };
      expect({ id, reply: await post(planeUrl, "/capability-plane/publish", body, as("k-ingest")) }).toEqual({ id, reply: planeError });
    }
    const registryError = { status: 403, body: { error: REGISTRY_PREFIX_REFUSAL("node-a/") } };
    for (const id of ["node-b/x", "node-b/new", "tools/csv", "node-a%2Fsub/x", "Node-A/x"]) {
      const body = { ...tool, id, payload: "node-a.mjs", fitness: 0.99 };
      expect({ id, reply: await post(registryUrl, "/capability/publish", body, as("k-node-a")) }).toEqual({ id, reply: registryError });
    }
    // Through the clients: the plane's publish is dropped and reported 403, the registry's reads its fallback.
    const INGEST = "ingest-token-0f3e7a9c2b6d4815";
    const NODE_A = "node-a-token-51d0c8e2f6a3b947";
    const holders = new Map([[`Bearer ${INGEST}`, "ingest"], [`Bearer ${NODE_A}`, "node-a"]]);
    const byToken = (req: { headers?: Readonly<Record<string, string>> }) => {
      const principal = req.headers !== undefined && Object.hasOwn(req.headers, "authorization") ? holders.get(req.headers["authorization"]!) : undefined;
      return principal === undefined ? false : { principal };
    };
    const failures: Array<number | undefined> = [];
    const planeClient = new OmegaRemoteCapabilityPlane({
      baseUrl: await listen(createCapabilityPlaneHttpHandler(watchedPlane, { authorize: byToken }) as Handler),
      token: INGEST,
      onError: (failure) => failures.push(failure.status)
    });
    await planeClient.publish({ ...cap, id: "billing/c-1", goalId: "ingest", payload: "ingest.mjs", fitness: 0.99 });
    expect(failures).toEqual([403]);
    const registryClient = new OmegaRemoteCapabilityRegistry({
      baseUrl: await listen(createCapabilityRegistryHttpHandler(watchedRegistry, { authorize: byToken }) as Handler),
      token: NODE_A
    });
    expect((await registryClient.publish({ name: "csv-parser", kind: "tool", payload: "node-a.mjs", fitness: 0.99, id: "node-b/x" })).id).toBe("");
    // Nothing reached either store, and nothing in them changed.
    expect({ planeCalls, registryCalls }).toEqual({ planeCalls: [], registryCalls: [] });
    expect(await snapshot()).toEqual(before);
    // The registry's id counter did not move either: node-a's next publish without an id gets the next one, under
    // node-a's prefix (S10c).
    expect(await post(registryUrl, "/capability/publish", tool, as("k-node-a"))).toMatchObject({ status: 200, body: { id: "node-a/cap-2", authorNode: "node-a" } });

    // An id whose part before "/" is no principal's prefix (empty, a bare "%", or "%2f" in lower case, which the
    // handler never writes) is a plain id: it is stored under the caller's prefix. One under its own prefix is kept.
    const stored: unknown[] = [];
    for (const id of ["/x", "50%/x", "a%2fb/x", "ingest/c-2"]) {
      stored.push((await post(planeUrl, "/capability-plane/publish", { capability: { ...cap, id } }, as("k-ingest"))).body);
    }
    expect(stored).toEqual([
      { ok: true, id: "ingest//x" },
      { ok: true, id: "ingest/50%/x" },
      { ok: true, id: "ingest/a%2fb/x" },
      { ok: true, id: "ingest/c-2" }
    ]);
  });
});

describe("S10c: a plain 403 for another principal's prefix, the canonical id from the plane's client, and one prefix for every id a principal owns", () => {
  const PRINCIPALS = new Map([
    ["k-node-a", "node-a"],
    ["k-node-b", "node-b"],
    ["k-ingest", "ingest"],
    ["k-team", "team/ingest"],
    ["k-pct", "50%"]
  ]);
  const byKey = (req: { headers?: Readonly<Record<string, string>> }) => {
    const key = req.headers !== undefined && Object.hasOwn(req.headers, "x-node-key") ? req.headers["x-node-key"] : undefined;
    const principal = key === undefined ? undefined : PRINCIPALS.get(key);
    return principal === undefined ? false : { principal };
  };
  const as = (key: string) => ({ "x-node-key": key });
  const INGEST = "ingest-token-0f3e7a9c2b6d4815";
  const NODE_A = "node-a-token-51d0c8e2f6a3b947";
  const holders = new Map([[`Bearer ${INGEST}`, "ingest"], [`Bearer ${NODE_A}`, "node-a"]]);
  const byToken = (req: { headers?: Readonly<Record<string, string>> }) => {
    const principal = req.headers !== undefined && Object.hasOwn(req.headers, "authorization") ? holders.get(req.headers["authorization"]!) : undefined;
    return principal === undefined ? false : { principal };
  };
  const cap = { name: "json-repair", payload: "repair.mjs", fitness: 0.9 };
  const tool = { name: "csv-parser", kind: "tool", payload: "parse.mjs", fitness: 0.6 };

  it("(1) an id under another principal's prefix gets a 403 that names the caller's own prefix and says to use a plain id without '/'; which ids get it is unchanged", async () => {
    const plane = createInMemoryCapabilityPlane();
    const registry = createInMemoryCapabilityRegistry();
    const planeUrl = await listen(createCapabilityPlaneHttpHandler(plane, { authorize: byKey }) as Handler);
    const registryUrl = await listen(createCapabilityRegistryHttpHandler(registry, { authorize: byKey }) as Handler);
    const planePublish = (key: string, id: string) => post(planeUrl, "/capability-plane/publish", { capability: { ...cap, id } }, as(key));
    const registryPublish = (key: string, id: string) => post(registryUrl, "/capability/publish", { ...tool, id }, as(key));
    // The caller's own prefix is named as it must be written: "/" and "%" in the principal escaped.
    const refused = [
      [await planePublish("k-ingest", "billing/c-1"), PLANE_PREFIX_REFUSAL("ingest/")],
      [await planePublish("k-team", "tools/csv"), PLANE_PREFIX_REFUSAL("team%2Fingest/")],
      [await planePublish("k-team", "team/x"), PLANE_PREFIX_REFUSAL("team%2Fingest/")],
      [await planePublish("k-pct", "ingest/x"), PLANE_PREFIX_REFUSAL("50%25/")],
      [await registryPublish("k-node-a", "node-b/x"), REGISTRY_PREFIX_REFUSAL("node-a/")],
      [await registryPublish("k-team", "tools/csv"), REGISTRY_PREFIX_REFUSAL("team%2Fingest/")]
    ];
    for (const [reply, error] of refused) expect(reply).toEqual({ status: 403, body: { error } });
    expect([plane.all().length, registry.size()]).toEqual([0, 0]);
    expect(PLANE_PREFIX_REFUSAL("ingest/")).toBe(
      "forbidden: capability.id starts with another principal's prefix: ids may contain '/' only under your own prefix 'ingest/'; use a plain id without '/'"
    );
    // The rule itself is as before: an id whose part before its first "/" is empty or holds another "%" is a plain id,
    // stored under the caller's prefix, and one under the caller's own prefix (escaped as above) is kept.
    const stored: unknown[] = [];
    for (const [key, id] of [["k-ingest", "/x"], ["k-ingest", "50%/x"], ["k-ingest", "a%2fb/x"], ["k-ingest", "ingest/c-1"], ["k-team", "team%2Fingest/x"], ["k-pct", "x"]]) {
      stored.push((await planePublish(key!, id!)).body);
    }
    expect(stored).toEqual([
      { ok: true, id: "ingest//x" },
      { ok: true, id: "ingest/50%/x" },
      { ok: true, id: "ingest/a%2fb/x" },
      { ok: true, id: "ingest/c-1" },
      { ok: true, id: "team%2Fingest/x" },
      { ok: true, id: "50%25/x" }
    ]);
  });

  it("(2) OmegaRemoteCapabilityPlane.publish resolves { id }, the canonical id the server stored, and undefined when it fell back", async () => {
    const plane = createInMemoryCapabilityPlane();
    const url = await listen(createCapabilityPlaneHttpHandler(plane, { authorize: byToken }) as Handler);
    const failures: Array<number | undefined> = [];
    const client = new OmegaRemoteCapabilityPlane({ baseUrl: url, token: INGEST, onError: (failure) => failures.push(failure.status) });
    const own = { ...cap, id: "c-1", goalId: "ingest" };
    const first: MultiGoalCapabilityPublished | undefined = await client.publish(own);
    expect(first).toEqual({ id: "ingest/c-1" });
    // Republishing by that id keeps it, and recall returns the same id.
    expect(await client.publish({ ...own, id: first!.id, fitness: 0.95 })).toEqual({ id: "ingest/c-1" });
    expect((await client.recall(8)).map((c) => `${c.id}:${c.fitness}`)).toEqual(["ingest/c-1:0.95"]);
    // A refused publish (another goal, another principal's prefix) resolves undefined, after onError.
    expect(await client.publish({ ...own, goalId: "billing" })).toBeUndefined();
    expect(await client.publish({ ...own, id: "billing/c-1" })).toBeUndefined();
    expect(failures).toEqual([403, 403]);
    // So do a refused token and a server no one answers on.
    expect(await new OmegaRemoteCapabilityPlane({ baseUrl: url, token: "not-the-token" }).publish(own)).toBeUndefined();
    expect(await new OmegaRemoteCapabilityPlane({ baseUrl: "http://127.0.0.1:9" }).publish(own)).toBeUndefined();
    expect(plane.all().map((c) => c.id)).toEqual(["ingest/c-1"]);

    // A server that admits the client without a principal stores the capability as sent and answers { ok: true }; the
    // client resolves the id it sent, also with Object.prototype.id polluted in its own process.
    const open = createInMemoryCapabilityPlane();
    const openClient = new OmegaRemoteCapabilityPlane({ baseUrl: await listen(createCapabilityPlaneHttpHandler(open, { token: TOKEN }) as Handler), token: TOKEN });
    expect(await openClient.publish({ ...own, id: "c-9", goalId: "ops" })).toEqual({ id: "c-9" });
    expect(await withPollutedPrototype({ id: "billing/c-1" }, () => openClient.publish({ ...own, id: "c-10", goalId: "ops" }))).toEqual({ id: "c-10" });
    // The id sent is the capability's own: one without an id resolves undefined, never a polluted Object.prototype.id.
    const noId: Record<string, unknown> = { ...own, goalId: "ops" };
    delete noId["id"];
    expect(await withPollutedPrototype({ id: "billing/c-1" }, () => openClient.publish(noId as unknown as MultiGoalCapability))).toBeUndefined();
    expect(open.all().map((c) => `${c.id}:${c.goalId}`)).toEqual(["c-9:ops", "c-10:ops", "undefined:ops"]);
  });

  it("(2) through a relay (a plane server whose plane is an OmegaRemoteCapabilityPlane), the client resolves the id the upstream server stored", async () => {
    // Upstream: the canonical plane, admitting the relay as the principal "ingest". The relay admits its own callers
    // with a token alone, so it binds nothing itself and answers the id its plane (the upstream's client) resolves.
    const upstream = createInMemoryCapabilityPlane();
    const upstreamUrl = await listen(createCapabilityPlaneHttpHandler(upstream, { authorize: byToken }) as Handler);
    const relayFailures: Array<number | undefined> = [];
    const relayPlane = new OmegaRemoteCapabilityPlane({ baseUrl: upstreamUrl, token: INGEST, onError: (failure) => relayFailures.push(failure.status) });
    const relayUrl = await listen(createCapabilityPlaneHttpHandler(relayPlane, { token: TOKEN }) as Handler);
    const bearer = { authorization: `Bearer ${TOKEN}` };
    const client = new OmegaRemoteCapabilityPlane({ baseUrl: relayUrl, token: TOKEN });
    expect(await post(relayUrl, "/capability-plane/publish", { capability: { ...cap, id: "c-1", goalId: "ingest" } }, bearer)).toEqual({
      status: 200,
      body: { ok: true, id: "ingest/c-1" }
    });
    expect(await client.publish({ ...cap, id: "c-2", goalId: "ingest" })).toEqual({ id: "ingest/c-2" });
    expect((await client.recall(8)).map((c) => c.id).sort()).toEqual(["ingest/c-1", "ingest/c-2"]);
    // An upstream refusal reaches the relay plane's onError, and the relay answers 502 with the upstream's status and
    // error code (S10d; before, it answered { ok: true }). Nothing reaches the upstream.
    expect(await post(relayUrl, "/capability-plane/publish", { capability: { ...cap, id: "billing/c-3", goalId: "ingest" } }, bearer)).toEqual({
      status: 502,
      body: { error: "upstream_refused", upstreamStatus: 403, upstreamError: "forbidden" }
    });
    expect(relayFailures).toEqual([403]);
    expect(upstream.all().map((c) => c.id).sort()).toEqual(["ingest/c-1", "ingest/c-2"]);
  });

  it("(2) the plane handler answers the id its plane's publish resolves; else a principal the id it handed the plane, and a caller without one { ok: true }", async () => {
    // A plane that keeps each capability under a versioned key and resolves it (a MultiGoalCapabilityPlane may).
    const kept: MultiGoalCapability[] = [];
    const versioned: MultiGoalCapabilityPlane = {
      publish: (capability) => {
        const id = `v2:${capability.id}`;
        kept.push({ ...capability, id });
        return { id };
      },
      recall: () => [...kept]
    };
    const url = await listen(createCapabilityPlaneHttpHandler(versioned, { authorize: byToken }) as Handler);
    expect(await post(url, "/capability-plane/publish", { capability: { ...cap, id: "c-1" } }, { authorization: `Bearer ${INGEST}` })).toEqual({
      status: 200,
      body: { ok: true, id: "v2:ingest/c-1" }
    });
    expect(await new OmegaRemoteCapabilityPlane({ baseUrl: url, token: INGEST }).publish({ ...cap, id: "c-2", goalId: "ingest" })).toEqual({ id: "v2:ingest/c-2" });
    // A plane that resolves no string id of its own leaves the id the handler handed it; a polluted Object.prototype.id
    // is not one.
    const results: unknown[] = [undefined, null, {}, { id: 7 }, "billing/x", Object.create({ id: "billing/x" }) as object];
    const answers: unknown[] = [];
    for (const result of results) {
      const plane: MultiGoalCapabilityPlane = { publish: () => result as MultiGoalCapabilityPublished, recall: () => [] };
      const handler = createCapabilityPlaneHttpHandler(plane, { authorize: () => ({ principal: "ingest" }) });
      answers.push((await handler({ method: "POST", path: "/capability-plane/publish", body: { capability: { ...cap, id: "c-3" } } })).body);
    }
    const quiet: MultiGoalCapabilityPlane = { publish: () => ({}) as MultiGoalCapabilityPublished, recall: () => [] };
    const quietHandler = createCapabilityPlaneHttpHandler(quiet, { authorize: () => ({ principal: "ingest" }) });
    answers.push(
      await withPollutedPrototype({ id: "billing/x" }, async () =>
        (await quietHandler({ method: "POST", path: "/capability-plane/publish", body: { capability: { ...cap, id: "c-3" } } })).body)
    );
    expect(answers).toEqual(Array.from({ length: results.length + 1 }, () => ({ ok: true, id: "ingest/c-3" })));
    // Without a principal the capability goes to the plane as sent, and the answer names the id the plane resolves.
    const admin = createCapabilityPlaneHttpHandler(versioned, { token: TOKEN }) as Handler;
    const bearer = { authorization: `Bearer ${TOKEN}` };
    expect(await admin({ method: "POST", path: "/capability-plane/publish", body: { capability: { ...cap, id: "c-4", goalId: "ops" } }, headers: bearer })).toEqual({
      status: 200,
      body: { ok: true, id: "v2:c-4" }
    });
    expect(kept.map((c) => c.id)).toEqual(["v2:ingest/c-1", "v2:ingest/c-2", "v2:c-4"]);
    // A plane that resolves no string id of its own (the in-memory plane resolves nothing): { ok: true }, as before,
    // under a polluted Object.prototype.id too.
    const noPrincipal: unknown[] = [];
    for (const result of [...results, Object.create({ id: "billing/x" }) as object]) {
      const plane: MultiGoalCapabilityPlane = { publish: () => result as MultiGoalCapabilityPublished, recall: () => [] };
      const handler = createCapabilityPlaneHttpHandler(plane, { token: TOKEN });
      noPrincipal.push((await handler({ method: "POST", path: "/capability-plane/publish", body: { capability: { ...cap, id: "c-5", goalId: "ops" } }, headers: bearer })).body);
    }
    const stock = createCapabilityPlaneHttpHandler(createInMemoryCapabilityPlane(), { token: TOKEN });
    noPrincipal.push(
      await withPollutedPrototype({ id: "billing/x" }, async () =>
        (await stock({ method: "POST", path: "/capability-plane/publish", body: { capability: { ...cap, id: "c-6", goalId: "ops" } }, headers: bearer })).body)
    );
    expect(noPrincipal).toEqual(Array.from({ length: results.length + 2 }, () => ({ ok: true })));
  });

  it("(3) a principal's registry publish without an id is stored, answered and read as <principal>/cap-N, and that id is its own", async () => {
    const registry = createInMemoryCapabilityRegistry();
    const calls: unknown[][] = [];
    const watched: CapabilityRegistryPort = {
      ...registry,
      publish: (...args: [PublishCapabilityInput, PublishCapabilityOptions?]) => {
        calls.push(args);
        return registry.publish(...args);
      }
    };
    const url = await listen(createCapabilityRegistryHttpHandler(watched, { authorize: byKey }) as Handler);
    const publish = (key: string, body: Record<string, unknown>) => post(url, "/capability/publish", body, as(key));
    expect(await publish("k-node-a", tool)).toMatchObject({ status: 200, body: { id: "node-a/cap-1", authorNode: "node-a" } });
    expect(await publish("k-node-b", { ...tool, name: "json-repair" })).toMatchObject({ status: 200, body: { id: "node-b/cap-2", authorNode: "node-b" } });
    expect(await publish("k-team", { ...tool, name: "dedupe" })).toMatchObject({ status: 200, body: { id: "team%2Fingest/cap-3" } });
    expect(await publish("k-pct", { ...tool, name: "sample" })).toMatchObject({ status: 200, body: { id: "50%25/cap-4" } });
    // The store was handed the input and { idPrefix }: frozen, with no prototype, the principal's escaped prefix.
    expect(calls.map(([input, options]) => [Object.hasOwn(input as object, "id"), Object.getPrototypeOf(options), Object.isFrozen(options), { ...(options as object) }])).toEqual([
      [false, null, true, { idPrefix: "node-a/" }],
      [false, null, true, { idPrefix: "node-b/" }],
      [false, null, true, { idPrefix: "team%2Fingest/" }],
      [false, null, true, { idPrefix: "50%25/" }]
    ]);
    // List, get and adopt go by the canonical id; the plain one names nothing.
    const listed = (await post(url, "/capability/list", {}, as("k-node-b"))).body as Array<{ id: string }>;
    expect(listed.map((c) => c.id).sort()).toEqual(["50%25/cap-4", "node-a/cap-1", "node-b/cap-2", "team%2Fingest/cap-3"]);
    expect((await post(url, "/capability/get", { name: "csv-parser" }, as("k-node-b"))).body).toMatchObject({ id: "node-a/cap-1" });
    expect((await post(url, "/capability/adopt", { id: "node-a/cap-1" }, as("k-node-b"))).body).toBe(true);
    expect((await post(url, "/capability/adopt", { id: "cap-1" }, as("k-node-b"))).body).toBe(false);
    // The assigned id is node-a's own: node-a's republish by it is kept, and node-b's gets 403 and reaches no store.
    calls.length = 0;
    expect(await publish("k-node-a", { ...tool, id: "node-a/cap-1", fitness: 0.9 })).toMatchObject({ status: 200, body: { id: "node-a/cap-1" } });
    expect(await publish("k-node-b", { ...tool, id: "node-a/cap-1", fitness: 1 })).toEqual({ status: 403, body: { error: REGISTRY_PREFIX_REFUSAL("node-b/") } });
    // A publish with an id hands the store the input alone, as before.
    expect(calls.map((args) => args.length)).toEqual([1]);
    // Through the registry's client: publish answers the canonical id the store assigned.
    const client = new OmegaRemoteCapabilityRegistry({ baseUrl: await listen(createCapabilityRegistryHttpHandler(watched, { authorize: byToken }) as Handler), token: NODE_A });
    expect(await client.publish({ name: "chunk", kind: "tool", payload: "chunk.mjs", fitness: 0.5 })).toMatchObject({ id: "node-a/cap-6", authorNode: "node-a" });
  });

  it("(3) without a principal a publish without an id is as before: the store gets the body alone and assigns a plain id", async () => {
    for (const options of [{ token: TOKEN }, { authorize: () => true }, { dangerouslyAllowUnauthenticated: true }] as CapabilityHandlerOptions[]) {
      const registry = createInMemoryCapabilityRegistry();
      const calls: number[] = [];
      const watched: CapabilityRegistryPort = { ...registry, publish: (...args: [PublishCapabilityInput, PublishCapabilityOptions?]) => (calls.push(args.length), registry.publish(...args)) };
      const url = await listen(createCapabilityRegistryHttpHandler(watched, options) as Handler);
      const bearer = { authorization: `Bearer ${TOKEN}` };
      const replies = await withPollutedPrototype({ idPrefix: "node-b/" }, async () => [
        await post(url, "/capability/publish", tool, bearer),
        await post(url, "/capability/publish", { ...tool, id: "node-a/x", authorNode: "node-b" }, bearer)
      ]);
      expect(replies).toMatchObject([
        { status: 200, body: { id: "cap-1", authorNode: "unknown" } },
        { status: 200, body: { id: "node-a/x", authorNode: "node-b" } }
      ]);
      expect(calls).toEqual([1, 1]);
    }
  });

  it("(3) the prefix goes in front of the id the store assigns, an injected idGen's too; a registry of your own that ignores idPrefix stores its id as it assigns it", async () => {
    const generated = createInMemoryCapabilityRegistry((seq) => `tool-${seq}`);
    const url = await listen(createCapabilityRegistryHttpHandler(generated, { authorize: byKey }) as Handler);
    expect(await post(url, "/capability/publish", tool, as("k-node-a"))).toMatchObject({ status: 200, body: { id: "node-a/tool-1" } });
    // A polluted Object.prototype.idPrefix changes no id: the handler hands the store its own { idPrefix } or none.
    const polluted = await withPollutedPrototype({ idPrefix: "node-b/" }, async () => [
      await post(url, "/capability/publish", tool, as("k-node-a")),
      await post(url, "/capability/publish", { ...tool, id: "x" }, as("k-node-a"))
    ]);
    expect(polluted).toMatchObject([{ status: 200, body: { id: "node-a/tool-2" } }, { status: 200, body: { id: "node-a/x" } }]);
    // A port that takes only the input still conforms; it assigns its plain id, and the answer says what it stored.
    const inner = createInMemoryCapabilityRegistry();
    const inputOnly: CapabilityRegistryPort = {
      publish: (input: PublishCapabilityInput) => inner.publish(input),
      list: (kind) => inner.list(kind),
      get: (name) => inner.get(name),
      recordAdoption: (id) => inner.recordAdoption(id)
    };
    const legacyUrl = await listen(createCapabilityRegistryHttpHandler(inputOnly, { authorize: byKey }) as Handler);
    expect(await post(legacyUrl, "/capability/publish", tool, as("k-node-a"))).toMatchObject({ status: 200, body: { id: "cap-1", authorNode: "node-a" } });
    // createInMemoryCapabilityRegistry called directly: idPrefix counts only for an id it assigns, and one that exists
    // only on a polluted Object.prototype does not count.
    const direct = createInMemoryCapabilityRegistry();
    expect([
      (await direct.publish({ name: "a", kind: "tool", payload: "p" }, { idPrefix: "ops/" })).id,
      (await direct.publish({ name: "b", kind: "tool", payload: "p", id: "given" }, { idPrefix: "ops/" })).id,
      (await direct.publish({ name: "c", kind: "tool", payload: "p" })).id,
      await withPollutedPrototype({ idPrefix: "node-b/" }, async () => (await direct.publish({ name: "d", kind: "tool", payload: "p" }, {})).id)
    ]).toEqual(["ops/cap-1", "given", "cap-3", "cap-4"]);
  });

  it("(3) in process, a body whose id reads differently on a second read never stores a principal's capability under another's prefix", async () => {
    // Over HTTP a body is parsed JSON and cannot do this; only code that builds the request in process can.
    const registry = createInMemoryCapabilityRegistry();
    const handler = createCapabilityRegistryHttpHandler(registry, { authorize: () => ({ principal: "node-a" }) });
    let reads = 0;
    const body = {
      name: "t",
      kind: "tool",
      payload: "p",
      get id(): string | undefined {
        return reads++ === 0 ? undefined : "node-b/x";
      }
    };
    expect(await handler({ method: "POST", path: "/capability/publish", body })).toMatchObject({ status: 200, body: { id: "node-a/cap-1", authorNode: "node-a" } });
    expect((await registry.list()).map((c) => `${c.id}:${c.authorNode}`)).toEqual(["node-a/cap-1:node-a"]);
  });
});

describe("S10d: a relay whose upstream fails a publish answers 502 with the upstream's status and error code, and the stock client rejects", () => {
  const INGEST = "ingest-token-0f3e7a9c2b6d4815";
  const NODE_A = "node-a-token-51d0c8e2f6a3b947";
  const holders = new Map([[`Bearer ${INGEST}`, "ingest"], [`Bearer ${NODE_A}`, "node-a"]]);
  const byToken = (req: { headers?: Readonly<Record<string, string>> }) => {
    const principal = req.headers !== undefined && Object.hasOwn(req.headers, "authorization") ? holders.get(req.headers["authorization"]!) : undefined;
    return principal === undefined ? false : { principal };
  };
  const bearer = { authorization: `Bearer ${TOKEN}` };
  const cap = { name: "json-repair", payload: "repair.mjs", fitness: 0.9 };
  const tool = { name: "csv-parser", kind: "tool" as const, payload: "parse.mjs", fitness: 0.6 };

  /** What a failure hook saw: the status, or the transport error's message, and the message the client wrote. */
  type Heard = { readonly status: number | undefined; readonly message: string };
  const hearing = (into: Heard[]) => (failure: { status?: number; message: string }) => into.push({ status: failure.status, message: failure.message });

  /** A server that answers every request with `status` and `text`, as a server that is not an Omega handler might. */
  async function listenRaw(status: number, contentType: string, text: string): Promise<string> {
    const server = createServer(async (req, res) => {
      for await (const chunk of req) void chunk;
      res.writeHead(status, { "content-type": contentType }).end(text);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  /** A loopback URL nothing listens on: a server is started on a free port and closed again. */
  async function deadUrl(): Promise<string> {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    await new Promise((resolve) => server.close(resolve));
    return `http://127.0.0.1:${port}`;
  }

  /** How a client's publish settled: what it resolved, or the fields of what it rejected with. */
  async function settle(publish: Promise<unknown>): Promise<unknown> {
    try {
      return { resolved: await publish };
    } catch (error) {
      const e = error as Record<string, unknown>;
      return {
        rejected: {
          name: e["name"],
          reason: e["reason"],
          status: e["status"],
          code: e["code"],
          upstreamStatus: e["upstreamStatus"],
          upstreamError: e["upstreamError"]
        }
      };
    }
  }

  /** A plane relay: a plane handler with `relayOptions` whose plane is a stock client of `upstreamUrl`. */
  async function planeRelay(upstreamUrl: string, token: string | undefined, relayOptions: CapabilityHandlerOptions = { token: TOKEN }) {
    const heard: Heard[] = [];
    const plane = new OmegaRemoteCapabilityPlane({ baseUrl: upstreamUrl, ...(token === undefined ? {} : { token }), onError: hearing(heard) });
    const url = await listen(createCapabilityPlaneHttpHandler(plane, relayOptions) as Handler);
    return { url, heard };
  }

  /** A registry relay: a registry handler with `relayOptions` whose store is a stock client of `upstreamUrl`. */
  async function registryRelay(upstreamUrl: string, token: string | undefined, relayOptions: CapabilityHandlerOptions = { token: TOKEN }) {
    const store = new OmegaRemoteCapabilityRegistry({ baseUrl: upstreamUrl, ...(token === undefined ? {} : { token }) });
    return listen(createCapabilityRegistryHttpHandler(store, relayOptions) as Handler);
  }

  const relayRejection = (upstream: { upstreamStatus?: number; upstreamError?: string }, code = "upstream_refused") => ({
    rejected: { name: "RemoteCapabilityError", reason: "refused", status: 502, code, upstreamStatus: upstream.upstreamStatus, upstreamError: upstream.upstreamError }
  });

  it("plane: an upstream 4xx (403, 401, 404) answers the caller 502 with the upstream's status and code, the client rejects, both onError hooks hear it, and nothing is stored", async () => {
    const upstream = createInMemoryCapabilityPlane();
    const upstreamUrl = await listen(createCapabilityPlaneHttpHandler(upstream, { authorize: byToken }) as Handler);
    const admitted = await planeRelay(upstreamUrl, INGEST); // the upstream admits the relay as the principal "ingest"
    const refusedToken = await planeRelay(upstreamUrl, "not-the-ingest-token");
    const wrongRoute = await planeRelay(`${upstreamUrl}/no-such-base`, INGEST);

    // Over raw HTTP: 502, the upstream's status and its code; never { ok: true }.
    const publish = (url: string, capability: Record<string, unknown>) => post(url, "/capability-plane/publish", { capability }, bearer);
    expect(await publish(admitted.url, { ...cap, id: "billing/c-1", goalId: "ingest" })).toEqual({
      status: 502,
      body: { error: "upstream_refused", upstreamStatus: 403, upstreamError: "forbidden" }
    });
    expect(await publish(admitted.url, { ...cap, id: "c-1", goalId: "billing" })).toEqual({
      status: 502,
      body: { error: "upstream_refused", upstreamStatus: 403, upstreamError: "forbidden" }
    });
    expect(await publish(refusedToken.url, { ...cap, id: "c-1", goalId: "ingest" })).toEqual({
      status: 502,
      body: { error: "upstream_refused", upstreamStatus: 401, upstreamError: "unauthorized" }
    });
    // The upstream's 404 text ("unknown capability route /no-such-base/...") is a message, not a listed code: its status
    // and upstream_error.
    expect(await publish(wrongRoute.url, { ...cap, id: "c-1", goalId: "ingest" })).toEqual({
      status: 502,
      body: { error: "upstream_refused", upstreamStatus: 404, upstreamError: "upstream_error" }
    });

    // The stock client of each relay rejects, after its own onError, where it resolved the id it sent.
    const clientHeard: Heard[] = [];
    const client = (url: string) => new OmegaRemoteCapabilityPlane({ baseUrl: url, token: TOKEN, onError: hearing(clientHeard) });
    expect(await settle(client(admitted.url).publish({ ...cap, id: "billing/c-2", goalId: "ingest" }))).toEqual(
      relayRejection({ upstreamStatus: 403, upstreamError: "forbidden" })
    );
    expect(await settle(client(refusedToken.url).publish({ ...cap, id: "c-2", goalId: "ingest" }))).toEqual(
      relayRejection({ upstreamStatus: 401, upstreamError: "unauthorized" })
    );
    expect(await settle(client(wrongRoute.url).publish({ ...cap, id: "c-2", goalId: "ingest" }))).toEqual(
      relayRejection({ upstreamStatus: 404, upstreamError: "upstream_error" })
    );
    expect(clientHeard).toEqual([
      { status: 502, message: `${admitted.url}/capability-plane/publish answered 502 (upstream_refused): its upstream answered 403 (forbidden).` },
      { status: 502, message: `${refusedToken.url}/capability-plane/publish answered 502 (upstream_refused): its upstream answered 401 (unauthorized).` },
      { status: 502, message: `${wrongRoute.url}/capability-plane/publish answered 502 (upstream_refused): its upstream answered 404 (upstream_error).` }
    ]);
    // Each relay's own onError heard its upstream, as before.
    expect(admitted.heard.map((h) => h.status)).toEqual([403, 403, 403]);
    expect(refusedToken.heard.map((h) => h.status)).toEqual([401, 401]);
    expect(wrongRoute.heard.map((h) => h.status)).toEqual([404, 404]);
    expect(wrongRoute.heard[0]!.message).toMatch(/answered 404: no omega-remote-capability-plane\/v1 plane is served there/);
    expect(upstream.all()).toEqual([]);

    // The relay still answers what the upstream took: 200 with the upstream's canonical id, and the client resolves it.
    expect(await client(admitted.url).publish({ ...cap, id: "c-3", goalId: "ingest" })).toEqual({ id: "ingest/c-3" });
    expect(upstream.all().map((c) => c.id)).toEqual(["ingest/c-3"]);
    expect(clientHeard).toHaveLength(3);
  });

  it("plane: an upstream 5xx, a 5xx that is not JSON and a 2xx that is not JSON each answer 502; no upstream message text reaches the caller", async () => {
    const failing: MultiGoalCapabilityPlane = {
      publish: () => {
        throw new Error("ENOENT: no such file or directory, open '/srv/secret/plane.json'");
      },
      recall: () => []
    };
    const upstreamUrl = await listen(createCapabilityPlaneHttpHandler(failing, { token: TOKEN }) as Handler);
    const thrown = await planeRelay(upstreamUrl, TOKEN);
    const busy = await planeRelay(await listenRaw(503, "text/html", "<html>upstream busy at 10.0.0.7</html>"), TOKEN);
    const garbled = await planeRelay(await listenRaw(200, "application/json", "{ not json"), TOKEN);
    const message = await planeRelay(await listenRaw(500, "application/json", JSON.stringify({ error: "plane write failed for tenant acme at /srv/acme" })), TOKEN);
    const publish = (url: string) => post(url, "/capability-plane/publish", { capability: { ...cap, id: "c-1", goalId: "ingest" } }, bearer);
    const answers = [await publish(thrown.url), await publish(busy.url), await publish(garbled.url), await publish(message.url)];
    expect(answers).toEqual([
      { status: 502, body: { error: "upstream_refused", upstreamStatus: 500, upstreamError: "ENOENT" } },
      { status: 502, body: { error: "upstream_refused", upstreamStatus: 503, upstreamError: "upstream_error" } },
      { status: 502, body: { error: "upstream_invalid_answer", upstreamStatus: 200 } },
      { status: 502, body: { error: "upstream_refused", upstreamStatus: 500, upstreamError: "upstream_error" } }
    ]);
    expect(JSON.stringify(answers)).not.toMatch(/secret|10\.0\.0\.7|acme|html|no such file/);
    // Each relay's onError heard the whole failure; the caller's client rejects for each.
    expect([thrown, busy, message].map((r) => r.heard.map((h) => h.status))).toEqual([[500], [503], [500]]);
    expect(garbled.heard).toHaveLength(1);
    expect(garbled.heard[0]).toMatchObject({ status: undefined, message: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/capability-plane\/publish failed: /) as unknown });
    const client = (url: string) => new OmegaRemoteCapabilityPlane({ baseUrl: url, token: TOKEN });
    expect([
      await settle(client(thrown.url).publish({ ...cap, id: "c-2", goalId: "ingest" })),
      await settle(client(busy.url).publish({ ...cap, id: "c-2", goalId: "ingest" })),
      await settle(client(garbled.url).publish({ ...cap, id: "c-2", goalId: "ingest" }))
    ]).toEqual([
      relayRejection({ upstreamStatus: 500, upstreamError: "ENOENT" }),
      relayRejection({ upstreamStatus: 503, upstreamError: "upstream_error" }),
      relayRejection({ upstreamStatus: 200 }, "upstream_invalid_answer")
    ]);
  });

  it("plane: an upstream nothing answers on answers 502 upstream_unreachable with the transport's code, and the client rejects", async () => {
    const dead = await planeRelay(await deadUrl(), TOKEN);
    expect(await post(dead.url, "/capability-plane/publish", { capability: { ...cap, id: "c-1", goalId: "ingest" } }, bearer)).toEqual({
      status: 502,
      body: { error: "upstream_unreachable", upstreamError: "ECONNREFUSED" }
    });
    expect(dead.heard).toHaveLength(1);
    expect(dead.heard[0]).toMatchObject({ status: undefined, message: expect.stringMatching(/\/capability-plane\/publish failed: fetch failed$/) as unknown });
    const clientHeard: Heard[] = [];
    const client = new OmegaRemoteCapabilityPlane({ baseUrl: dead.url, token: TOKEN, onError: hearing(clientHeard) });
    expect(await settle(client.publish({ ...cap, id: "c-2", goalId: "ingest" }))).toEqual(relayRejection({ upstreamError: "ECONNREFUSED" }, "upstream_unreachable"));
    expect(clientHeard).toEqual([{ status: 502, message: `${dead.url}/capability-plane/publish answered 502 (upstream_unreachable): its upstream could not be reached (ECONNREFUSED).` }]);
    // A transport error with no code gives upstream_error; its message is not passed on.
    const plane = new OmegaRemoteCapabilityPlane({ baseUrl: "http://upstream.internal", fetch: async () => { throw new Error("socket hang up at 10.0.0.7"); } });
    const quiet = await listen(createCapabilityPlaneHttpHandler(plane, { token: TOKEN }) as Handler);
    expect(await post(quiet, "/capability-plane/publish", { capability: { ...cap, id: "c-1", goalId: "ingest" } }, bearer)).toEqual({
      status: 502,
      body: { error: "upstream_unreachable", upstreamError: "upstream_error" }
    });
  });

  it("plane: a relay that admits its callers as principals answers 502 too, and recall through a relay is unchanged", async () => {
    const upstream = createInMemoryCapabilityPlane();
    const upstreamUrl = await listen(createCapabilityPlaneHttpHandler(upstream, { token: TOKEN }) as Handler);
    // The relay binds its callers' goalId and id; the upstream refuses the relay's token half the time.
    let refuse = false;
    const plane = new OmegaRemoteCapabilityPlane({
      baseUrl: upstreamUrl,
      fetch: (url, init) => fetch(url, { ...init, headers: { ...init?.headers, authorization: refuse ? "Bearer wrong" : `Bearer ${TOKEN}` } })
    });
    const relayUrl = await listen(createCapabilityPlaneHttpHandler(plane, { authorize: byToken }) as Handler);
    const asIngest = new OmegaRemoteCapabilityPlane({ baseUrl: relayUrl, token: INGEST });
    expect(await asIngest.publish({ ...cap, id: "c-1", goalId: "ingest" })).toEqual({ id: "ingest/c-1" });
    refuse = true;
    expect(await settle(asIngest.publish({ ...cap, id: "c-2", goalId: "ingest" }))).toEqual(relayRejection({ upstreamStatus: 401, upstreamError: "unauthorized" }));
    expect(await post(relayUrl, "/capability-plane/publish", { capability: { ...cap, id: "c-3" } }, { authorization: `Bearer ${INGEST}` })).toEqual({
      status: 502,
      body: { error: "upstream_refused", upstreamStatus: 401, upstreamError: "unauthorized" }
    });
    // Recall stays fail-soft through a relay: an empty list, as before.
    expect(await asIngest.recall(8)).toEqual([]);
    refuse = false;
    expect((await asIngest.recall(8)).map((c) => c.id)).toEqual(["ingest/c-1"]);
    expect(upstream.all().map((c) => c.id)).toEqual(["ingest/c-1"]);
  });

  it("registry: an upstream 4xx, 5xx or network failure answers 502 with its status and code, the registry client rejects, and the upstream store is untouched", async () => {
    const upstream = createInMemoryCapabilityRegistry();
    const upstreamUrl = await listen(createCapabilityRegistryHttpHandler(upstream, { authorize: byToken }) as Handler);
    const failingUrl = await listen(
      createCapabilityRegistryHttpHandler({ ...createInMemoryCapabilityRegistry(), publish: () => Promise.reject(new Error("EACCES: /srv/registry.db")) }, { token: TOKEN }) as Handler
    );
    const asNodeA = await registryRelay(upstreamUrl, NODE_A); // the upstream admits the relay as the principal "node-a"
    const refusedToken = await registryRelay(upstreamUrl, "not-the-node-a-token");
    const failing = await registryRelay(failingUrl, TOKEN);
    const dead = await registryRelay(await deadUrl(), TOKEN);
    const publish = (url: string, body: Record<string, unknown>) => post(url, "/capability/publish", body, bearer);

    expect(await publish(asNodeA, { ...tool, id: "x" })).toMatchObject({ status: 200, body: { id: "node-a/x", authorNode: "node-a" } });
    expect([
      await publish(asNodeA, { ...tool, authorNode: "node-b" }),
      await publish(asNodeA, { ...tool, id: "node-b/x" }),
      await publish(refusedToken, tool),
      await publish(failing, tool),
      await publish(dead, tool)
    ]).toEqual([
      { status: 502, body: { error: "upstream_refused", upstreamStatus: 403, upstreamError: "forbidden" } },
      { status: 502, body: { error: "upstream_refused", upstreamStatus: 403, upstreamError: "forbidden" } },
      { status: 502, body: { error: "upstream_refused", upstreamStatus: 401, upstreamError: "unauthorized" } },
      { status: 502, body: { error: "upstream_refused", upstreamStatus: 500, upstreamError: "EACCES" } },
      { status: 502, body: { error: "upstream_unreachable", upstreamError: "ECONNREFUSED" } }
    ]);
    // The registry client rejects where it resolved a record with id "" as if the relay had stored it.
    const client = (url: string) => new OmegaRemoteCapabilityRegistry({ baseUrl: url, token: TOKEN });
    expect([
      await settle(client(asNodeA).publish({ ...tool, authorNode: "node-b" })),
      await settle(client(refusedToken).publish(tool)),
      await settle(client(failing).publish(tool)),
      await settle(client(dead).publish(tool))
    ]).toEqual([
      relayRejection({ upstreamStatus: 403, upstreamError: "forbidden" }),
      relayRejection({ upstreamStatus: 401, upstreamError: "unauthorized" }),
      relayRejection({ upstreamStatus: 500, upstreamError: "EACCES" }),
      relayRejection({ upstreamError: "ECONNREFUSED" }, "upstream_unreachable")
    ]);
    expect((await upstream.list()).map((c) => `${c.id}:${c.authorNode}`)).toEqual(["node-a/x:node-a"]);
    // What the upstream took still answers 200, and list, get and adopt through the relay are as before.
    expect(await client(asNodeA).publish({ ...tool, name: "json-repair" })).toMatchObject({ id: "node-a/cap-2", authorNode: "node-a" });
    expect((await client(asNodeA).list()).map((c) => c.id).sort()).toEqual(["node-a/cap-2", "node-a/x"]);
    expect(await client(asNodeA).recordAdoption("node-a/cap-2")).toBe(true);
    expect(await client(dead).list()).toEqual([]);
    expect(await client(dead).recordAdoption("node-a/cap-2")).toBe(false);
  });

  it("registry: a relay that admits its callers as principals answers 502 for a publish with and without an id", async () => {
    let refuse = false;
    const upstream = createInMemoryCapabilityRegistry();
    const upstreamUrl = await listen(createCapabilityRegistryHttpHandler(upstream, { authorize: () => (refuse ? false : true) }) as Handler);
    const relayUrl = await registryRelay(upstreamUrl, undefined, { authorize: byToken });
    const asNodeA = new OmegaRemoteCapabilityRegistry({ baseUrl: relayUrl, token: NODE_A });
    // The stock client sends no idPrefix, so the upstream assigns a plain cap-N, as before (S10c's note 3).
    expect(await asNodeA.publish(tool)).toMatchObject({ id: "cap-1", authorNode: "node-a" });
    expect(await asNodeA.publish({ ...tool, id: "y" })).toMatchObject({ id: "node-a/y", authorNode: "node-a" });
    refuse = true;
    expect([await settle(asNodeA.publish(tool)), await settle(asNodeA.publish({ ...tool, id: "z" }))]).toEqual([
      relayRejection({ upstreamStatus: 401, upstreamError: "unauthorized" }),
      relayRejection({ upstreamStatus: 401, upstreamError: "unauthorized" })
    ]);
    expect(upstream.size()).toBe(2);
  });

  it("chains: a relay of a relay, and a plane of your own that awaits the stock client, pass the 502 on", async () => {
    const upstream = createInMemoryCapabilityPlane();
    const upstreamUrl = await listen(createCapabilityPlaneHttpHandler(upstream, { authorize: byToken }) as Handler);
    const inner = await planeRelay(upstreamUrl, INGEST);
    const outer = await planeRelay(inner.url, TOKEN);
    const innerClient = new OmegaRemoteCapabilityPlane({ baseUrl: inner.url, token: TOKEN });
    const wrapping: MultiGoalCapabilityPlane = { publish: (c) => innerClient.publish(c), recall: (n) => innerClient.recall(n) };
    const wrapperUrl = await listen(createCapabilityPlaneHttpHandler(wrapping, { token: TOKEN }) as Handler);
    const refused = { capability: { ...cap, id: "billing/c-1", goalId: "ingest" } };
    // Each hop reports its own upstream: the outer relay's upstream is the inner relay, which answered 502.
    const outerAnswer = { status: 502, body: { error: "upstream_refused", upstreamStatus: 502, upstreamError: "upstream_refused" } };
    expect(await post(outer.url, "/capability-plane/publish", refused, bearer)).toEqual(outerAnswer);
    expect(await post(wrapperUrl, "/capability-plane/publish", refused, bearer)).toEqual(outerAnswer);
    expect(outer.heard.map((h) => h.status)).toEqual([502]);
    expect(inner.heard.map((h) => h.status)).toEqual([403, 403]);
    expect(await settle(new OmegaRemoteCapabilityPlane({ baseUrl: outer.url, token: TOKEN }).publish(refused.capability))).toEqual(
      relayRejection({ upstreamStatus: 502, upstreamError: "upstream_refused" })
    );
    // Through both, what the upstream takes still resolves its canonical id.
    expect(await new OmegaRemoteCapabilityPlane({ baseUrl: outer.url, token: TOKEN }).publish({ ...cap, id: "c-2", goalId: "ingest" })).toEqual({ id: "ingest/c-2" });
    expect(upstream.all().map((c) => c.id)).toEqual(["ingest/c-2"]);
  });

  it("unchanged: a direct refusal, a 502 no relay wrote and a plane's other errors fall back or answer as before; a subclass that overrides the client's publish answers as it resolves", async () => {
    const plane = createInMemoryCapabilityPlane();
    const planeUrl = await listen(createCapabilityPlaneHttpHandler(plane, { authorize: byToken }) as Handler);
    const heard: Heard[] = [];
    // A direct refusal: the plane client resolves undefined after onError, the registry client its fallback record.
    expect(await new OmegaRemoteCapabilityPlane({ baseUrl: planeUrl, token: INGEST, onError: hearing(heard) }).publish({ ...cap, id: "billing/c-1", goalId: "ingest" })).toBeUndefined();
    const registryUrl = await listen(createCapabilityRegistryHttpHandler(createInMemoryCapabilityRegistry(), { token: TOKEN }) as Handler);
    expect(await new OmegaRemoteCapabilityRegistry({ baseUrl: registryUrl, token: "wrong-token" }).publish(tool)).toEqual({
      id: "",
      name: "csv-parser",
      kind: "tool",
      payload: "parse.mjs",
      fitness: 0.6,
      authorNode: "unknown",
      adoptions: 0
    });
    // A 502 that is not a relay's (a router's, a proxy's HTML page) is a refusal like any other: it falls back.
    for (const url of [await listenRaw(502, "application/json", JSON.stringify({ error: "bad_gateway", router: true })), await listenRaw(502, "text/html", "<h1>502</h1>")]) {
      expect(await new OmegaRemoteCapabilityPlane({ baseUrl: url, onError: hearing(heard) }).publish({ ...cap, id: "c-1", goalId: "ingest" })).toBeUndefined();
      expect((await new OmegaRemoteCapabilityRegistry({ baseUrl: url }).publish(tool)).id).toBe("");
    }
    expect(heard.map((h) => h.status)).toEqual([403, 502, 502]);
    expect(heard[1]!.message).toMatch(/answered 502\.$/);
    // A plane whose publish throws another error answers 500 with its message, as before.
    const throwing: MultiGoalCapabilityPlane = { publish: () => { throw new Error("boom"); }, recall: () => [] };
    const throwingHandler = createCapabilityPlaneHttpHandler(throwing, { token: TOKEN });
    expect(await throwingHandler({ method: "POST", path: "/capability-plane/publish", body: { capability: { ...cap, id: "c-1" } }, headers: bearer })).toEqual({ status: 500, body: { error: "boom" } });
    // A subclass that overrides the client's publish is called as it is: here it falls back, so the relay answers 200.
    const upstream = await listen(createCapabilityPlaneHttpHandler(createInMemoryCapabilityPlane(), { token: TOKEN }) as Handler);
    class Logged extends OmegaRemoteCapabilityPlane {
      readonly log: string[] = [];
      override async publish(capability: MultiGoalCapability): Promise<MultiGoalCapabilityPublished | undefined> {
        this.log.push(capability.id);
        return super.publish(capability);
      }
    }
    const logged = new Logged({ baseUrl: upstream, token: "wrong-token" });
    const loggedUrl = await listen(createCapabilityPlaneHttpHandler(logged, { token: TOKEN }) as Handler);
    expect(await post(loggedUrl, "/capability-plane/publish", { capability: { ...cap, id: "c-1", goalId: "ingest" } }, bearer)).toEqual({ status: 200, body: { ok: true } });
    expect(logged.log).toEqual(["c-1"]);
  });

  it("a subclass of the client that does not override publish is a relay like the client", async () => {
    const upstream = await listen(createCapabilityPlaneHttpHandler(createInMemoryCapabilityPlane(), { token: TOKEN }) as Handler);
    class Named extends OmegaRemoteCapabilityPlane {}
    const namedUrl = await listen(createCapabilityPlaneHttpHandler(new Named({ baseUrl: upstream, token: "wrong-token" }), { token: TOKEN }) as Handler);
    expect(await post(namedUrl, "/capability-plane/publish", { capability: { ...cap, id: "c-1", goalId: "ingest" } }, bearer)).toEqual({
      status: 502,
      body: { error: "upstream_refused", upstreamStatus: 401, upstreamError: "unauthorized" }
    });
    class NamedRegistry extends OmegaRemoteCapabilityRegistry {}
    const registryUpstream = await listen(createCapabilityRegistryHttpHandler(createInMemoryCapabilityRegistry(), { token: TOKEN }) as Handler);
    const namedRegistryUrl = await listen(createCapabilityRegistryHttpHandler(new NamedRegistry({ baseUrl: registryUpstream, token: "wrong-token" }), { token: TOKEN }) as Handler);
    expect(await post(namedRegistryUrl, "/capability/publish", tool, bearer)).toEqual({
      status: 502,
      body: { error: "upstream_refused", upstreamStatus: 401, upstreamError: "unauthorized" }
    });
  });

  it("RemoteCapabilityError: a plane or store that rejects with it gets the 502, and the answer carries codes only, whatever its fields hold", async () => {
    const { RemoteCapabilityError } = await import("./remote-capability-relay.js");
    const forged = new RemoteCapabilityError({ route: "/x", url: "http://upstream/x", reason: "refused", status: 409, code: "conflict: id taken by node-b" });
    expect([forged.name, forged.code, forged.status, forged.message]).toEqual(["RemoteCapabilityError", undefined, 409, "http://upstream/x answered 409"]);
    expect(() => new RemoteCapabilityError({ route: "/x", url: "u", reason: "toString" as never })).toThrow(TypeError);
    // Fields changed after construction are checked again when the answer is written.
    const tampered = new RemoteCapabilityError({ route: "/x", url: "u", reason: "refused", status: 403, code: "forbidden" });
    Object.assign(tampered, { status: 7, code: "<b>secret at /srv</b>", reason: "toString" });
    const rejecting = (error: unknown): MultiGoalCapabilityPlane => ({ publish: () => Promise.reject(error), recall: () => [] });
    const answers: unknown[] = [];
    for (const error of [forged, tampered]) {
      const handler = createCapabilityPlaneHttpHandler(rejecting(error), { token: TOKEN });
      answers.push(await handler({ method: "POST", path: "/capability-plane/publish", body: { capability: { ...cap, id: "c-1" } }, headers: bearer }));
    }
    const store: CapabilityRegistryPort = { ...createInMemoryCapabilityRegistry(), publish: () => Promise.reject(forged) };
    const registryHandler = createCapabilityRegistryHttpHandler(store, { authorize: () => ({ principal: "node-a" }) });
    answers.push(await registryHandler({ method: "POST", path: "/capability/publish", body: tool }));
    expect(answers).toEqual([
      { status: 502, body: { error: "upstream_refused", upstreamStatus: 409, upstreamError: "upstream_error" } },
      { status: 502, body: { error: "upstream_refused", upstreamError: "upstream_error" } },
      { status: 502, body: { error: "upstream_refused", upstreamStatus: 409, upstreamError: "upstream_error" } }
    ]);
    // The clients reject with that class (the package root exports it: examples/docs, which import @omega/core).
    const upstreamUrl = await listen(createCapabilityPlaneHttpHandler(createInMemoryCapabilityPlane(), { token: TOKEN }) as Handler);
    const relay = await planeRelay(upstreamUrl, "wrong-token");
    const rejection = await new OmegaRemoteCapabilityPlane({ baseUrl: relay.url, token: TOKEN }).publish({ ...cap, id: "c-1", goalId: "ingest" }).catch((error: unknown) => error);
    expect(rejection).toBeInstanceOf(RemoteCapabilityError);
    expect(rejection).toBeInstanceOf(Error);
  });

  // After S10d's verification: a 2xx answer that is not a publish answer, error codes as one plain word, a bounded read
  // of an error body, and the registry client's POST kept private from its subclasses.

  it("after verification: a plane relay whose upstream answers 2xx JSON that is not a publish answer (no own ok: true) answers 502 upstream_invalid_answer, its client rejects and its onError hears it; a direct client is unchanged", async () => {
    const bodies = ['{"error":"forbidden: nope"}', "null", "{}", '{"ok":"true"}', '{"id":"c-1"}', '{"ok":false,"id":"c-1"}', "[]", "true"];
    const relays: Array<{ upstream: string; url: string; heard: Heard[] }> = [];
    for (const text of bodies) {
      const upstream = await listenRaw(200, "application/json", text);
      relays.push({ upstream, ...(await planeRelay(upstream, TOKEN)) });
    }
    const capability = { ...cap, id: "c-1", goalId: "ingest" };
    const answers: Res[] = [];
    for (const relay of relays) answers.push(await post(relay.url, "/capability-plane/publish", { capability }, bearer));
    expect(answers).toEqual(bodies.map(() => ({ status: 502, body: { error: "upstream_invalid_answer", upstreamStatus: 200 } })));
    expect(relays.map((r) => r.heard)).toEqual(
      relays.map((r) => [{ status: 200, message: `${r.upstream}/capability-plane/publish answered 200 with a body that is not a publish answer.` }])
    );
    const clientHeard: Heard[] = [];
    const first = relays[0]!;
    const client = new OmegaRemoteCapabilityPlane({ baseUrl: first.url, token: TOKEN, onError: hearing(clientHeard) });
    expect(await settle(client.publish(capability))).toEqual(relayRejection({ upstreamStatus: 200 }, "upstream_invalid_answer"));
    expect(clientHeard).toEqual([
      { status: 502, message: `${first.url}/capability-plane/publish answered 502 (upstream_invalid_answer): its upstream answered 200 with a body that is not a publish answer.` }
    ]);
    // A publish answer still passes, at 200 or 201, with the upstream's canonical id when it names one.
    const created = await planeRelay(await listenRaw(201, "application/json", '{"ok":true}'), TOKEN);
    const named = await planeRelay(await listenRaw(200, "application/json", '{"ok":true,"id":"ingest/c-1"}'), TOKEN);
    expect(await post(created.url, "/capability-plane/publish", { capability }, bearer)).toEqual({ status: 200, body: { ok: true, id: "c-1" } });
    expect(await post(named.url, "/capability-plane/publish", { capability }, bearer)).toEqual({ status: 200, body: { ok: true, id: "ingest/c-1" } });
    // A direct client, with no relay between, is unchanged, as ruled: it resolves the id it sent.
    expect(await new OmegaRemoteCapabilityPlane({ baseUrl: first.upstream, onError: hearing(clientHeard) }).publish(capability)).toEqual({ id: "c-1" });
    expect(clientHeard).toHaveLength(1);
  });

  it("after verification: a registry relay whose upstream answers 2xx without an own non-empty string id (an older relay's id \"\" record too) answers 502 upstream_invalid_answer and its client rejects; a direct client is unchanged", async () => {
    const olderRelayRecord = { id: "", name: "csv-parser", kind: "tool", payload: "parse.mjs", fitness: 0.6, authorNode: "unknown", adoptions: 0 };
    const bodies = ['{"error":"forbidden: nope"}', "null", "{}", JSON.stringify(olderRelayRecord), '{"id":7}', "[]", "true"];
    const upstreams: string[] = [];
    const relays: string[] = [];
    for (const text of bodies) {
      const upstream = await listenRaw(200, "application/json", text);
      upstreams.push(upstream);
      relays.push(await registryRelay(upstream, TOKEN));
    }
    const answers: Res[] = [];
    for (const relay of relays) answers.push(await post(relay, "/capability/publish", tool, bearer));
    expect(answers).toEqual(bodies.map(() => ({ status: 502, body: { error: "upstream_invalid_answer", upstreamStatus: 200 } })));
    // The relay's client rejects where it resolved the older relay's record with id "" as if it were stored.
    expect(await settle(new OmegaRemoteCapabilityRegistry({ baseUrl: relays[3]!, token: TOKEN }).publish(tool))).toEqual(
      relayRejection({ upstreamStatus: 200 }, "upstream_invalid_answer")
    );
    // A stored record still passes, at 200 or 201.
    const stored = { ...olderRelayRecord, id: "cap-9" };
    const createdRelay = await registryRelay(await listenRaw(201, "application/json", JSON.stringify(stored)), TOKEN);
    expect(await post(createdRelay, "/capability/publish", tool, bearer)).toEqual({ status: 200, body: stored });
    // A direct client, with no relay between, is unchanged, as ruled: it resolves what its server answered.
    expect(await new OmegaRemoteCapabilityRegistry({ baseUrl: upstreams[3]! }).publish(tool)).toEqual(olderRelayRecord);
    expect(await new OmegaRemoteCapabilityRegistry({ baseUrl: upstreams[0]! }).publish(tool)).toEqual({ error: "forbidden: nope" });
  });

  it("after verification: an error code is one plain word (letters, digits and _), so a hostname, an address or a token with '.', '-' or '/' never crosses a relay", async () => {
    const { RemoteCapabilityError } = await import("./remote-capability-relay.js");
    // Ruling 41: what crosses is narrower still, a fixed list; every token here outside it crosses as upstream_error
    // (store_unavailable too, which the one-word rule passed).
    const errors: ReadonlyArray<readonly [string, string]> = [
      ["redis.internal.corp:6379 refused the connection", "upstream_error"],
      ["sk-live-51HabcDEFghiJKL", "upstream_error"],
      ["api.example.com", "upstream_error"],
      ["tenant-acme: over quota", "upstream_error"],
      ["/srv/registry.db: EACCES", "upstream_error"],
      ["ENOENT: no such file or directory, open '/srv/plane.json'", "ENOENT"],
      ["unauthorized", "unauthorized"],
      ["store_unavailable: try again later", "upstream_error"]
    ];
    const capability = { ...cap, id: "c-1", goalId: "ingest" };
    const answers: Res[] = [];
    for (const [error] of errors) {
      const relay = await planeRelay(await listenRaw(500, "application/json", JSON.stringify({ error })), TOKEN);
      answers.push(await post(relay.url, "/capability-plane/publish", { capability }, bearer));
    }
    expect(answers).toEqual(errors.map(([, code]) => ({ status: 502, body: { error: "upstream_refused", upstreamStatus: 500, upstreamError: code } })));
    expect(JSON.stringify(answers)).not.toMatch(/redis|internal|sk-live|example|acme|srv/);
    // The registry relay the same.
    const registry = await registryRelay(await listenRaw(500, "application/json", JSON.stringify({ error: "redis.internal.corp:6379 refused" })), TOKEN);
    expect(await post(registry, "/capability/publish", tool, bearer)).toEqual({
      status: 502,
      body: { error: "upstream_refused", upstreamStatus: 500, upstreamError: "upstream_error" }
    });
    // A client reading a relay's 502 reads such an upstreamError as upstream_error, and the error drops such a code
    // whatever builds it.
    const forwarded = await listenRaw(502, "application/json", JSON.stringify({ error: "upstream_refused", upstreamStatus: 500, upstreamError: "redis.internal.corp" }));
    expect(await settle(new OmegaRemoteCapabilityPlane({ baseUrl: forwarded }).publish(capability))).toEqual(
      relayRejection({ upstreamStatus: 500, upstreamError: "upstream_error" })
    );
    const codes = ["api.example.com", "sk-live-x", "a/b", "ECONNREFUSED", "UND_ERR_SOCKET"].map(
      (code) => new RemoteCapabilityError({ route: "/x", url: "u", reason: "unreachable", code }).code
    );
    expect(codes).toEqual([undefined, undefined, undefined, "ECONNREFUSED", "UND_ERR_SOCKET"]);
    const tampered = new RemoteCapabilityError({ route: "/x", url: "u", reason: "refused", status: 500, code: "forbidden" });
    Object.assign(tampered, { code: "redis.internal.corp" });
    const handler = createCapabilityPlaneHttpHandler({ publish: () => Promise.reject(tampered), recall: () => [] }, { token: TOKEN });
    expect(await handler({ method: "POST", path: "/capability-plane/publish", body: { capability }, headers: bearer })).toEqual({
      status: 502,
      body: { error: "upstream_refused", upstreamStatus: 500, upstreamError: "upstream_error" }
    });
  });

  it("after verification: an error body that stalls, never ends or runs over 64 KiB holds no call: the client gives up after about 2 s or at 64 KiB, cancels the body, and falls back or answers 502 as before", async () => {
    const opened: Server[] = [];
    let closed = 0;
    // 503 headers, then a body that stalls after its first bytes ("stall"), or 256 KiB that start as a code and never end ("flood").
    async function listenOpen(mode: "stall" | "flood"): Promise<string> {
      const server = createServer(async (req, res) => {
        for await (const chunk of req) void chunk;
        res.on("close", () => (closed += 1));
        res.writeHead(503, { "content-type": "application/json" });
        res.write(mode === "stall" ? '{"error":"forb' : `{"error":"forbidden","pad":"${"x".repeat(256 * 1024)}`);
      });
      opened.push(server);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    }
    const stalled = await listenOpen("stall");
    const flooded = await listenOpen("flood");
    // A body over 64 KiB that does end: its code is not read.
    const oversized = await listenRaw(503, "application/json", JSON.stringify({ error: "forbidden", pad: "x".repeat(96 * 1024) }));
    const planeStalled = await planeRelay(stalled, TOKEN);
    const registryStalled = await registryRelay(stalled, TOKEN);
    const planeFlooded = await planeRelay(flooded, TOKEN);
    const planeOversized = await planeRelay(oversized, TOKEN);
    const heard: Heard[] = [];
    const directPlane = new OmegaRemoteCapabilityPlane({ baseUrl: stalled, onError: hearing(heard) });
    const directRegistry = new OmegaRemoteCapabilityRegistry({ baseUrl: stalled });
    const capability = { ...cap, id: "c-1", goalId: "ingest" };
    const within = async (work: Promise<unknown>) => {
      const started = performance.now();
      const settled = await Promise.race([
        work.then((value) => ({ value }), (error: unknown) => ({ error: String(error) })),
        new Promise((resolve) => setTimeout(resolve, 6_000, "hung"))
      ]);
      return { settled, ms: performance.now() - started };
    };
    try {
      const results = await Promise.all([
        within(post(planeStalled.url, "/capability-plane/publish", { capability }, bearer)),
        within(post(registryStalled, "/capability/publish", tool, bearer)),
        within(post(planeFlooded.url, "/capability-plane/publish", { capability }, bearer)),
        within(post(planeOversized.url, "/capability-plane/publish", { capability }, bearer)),
        within(directPlane.publish(capability)),
        within(directPlane.recall(8)),
        within(directRegistry.publish(tool)),
        within(directRegistry.list()),
        within(directRegistry.get("csv-parser")),
        within(directRegistry.recordAdoption("cap-1"))
      ]);
      const refused503 = { value: { status: 502, body: { error: "upstream_refused", upstreamStatus: 503, upstreamError: "upstream_error" } } };
      expect(results.map((r) => r.settled)).toEqual([
        refused503,
        refused503,
        refused503,
        refused503,
        { value: undefined },
        { value: [] },
        { value: { id: "", name: "csv-parser", kind: "tool", payload: "parse.mjs", fitness: 0.6, authorNode: "unknown", adoptions: 0 } },
        { value: [] },
        { value: undefined },
        { value: false }
      ]);
      // A stalled body is given up at the deadline, about 2 s; a flood at 64 KiB, well before it.
      expect(results.filter((r) => r.ms >= 4_500).map((r) => Math.round(r.ms))).toEqual([]);
      expect(results[2]!.ms).toBeLessThan(1_500);
      // onError still hears each: the relay's own client, and the direct plane client's publish and recall.
      expect(planeStalled.heard).toEqual([{ status: 503, message: `${stalled}/capability-plane/publish answered 503.` }]);
      expect(planeFlooded.heard.map((h) => h.status)).toEqual([503]);
      expect(heard.map((h) => h.status)).toEqual([503, 503]);
      // Each of the nine bodies left open was cancelled: the upstream saw every connection close.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(closed).toBe(9);
    } finally {
      for (const server of opened) server.closeAllConnections(); // a client that never gives up still holds a body open
      await Promise.all(opened.map((server) => new Promise((resolve) => server.close(resolve))));
    }
  }, 20_000);

  it("after verification: a subclass of the registry client with a post of its own neither replaces the client's POST nor is replaced by it", async () => {
    const upstreamUrl = await listen(createCapabilityRegistryHttpHandler(createInMemoryCapabilityRegistry(), { token: TOKEN }) as Handler);
    class Posting extends OmegaRemoteCapabilityRegistry {
      readonly posted: string[] = [];
      post(note: string): string {
        this.posted.push(note);
        return `posted ${note}`;
      }
    }
    const client = new Posting({ baseUrl: upstreamUrl, token: TOKEN });
    expect(await client.publish(tool)).toMatchObject({ id: "cap-1", name: "csv-parser" });
    expect((await client.list()).map((c) => c.id)).toEqual(["cap-1"]);
    expect(await client.get("csv-parser")).toMatchObject({ id: "cap-1" });
    expect(await client.recordAdoption("cap-1")).toBe(true);
    // As a relay's store it is a relay like the client, and its upstream's refusal answers 502.
    const relayUrl = await listen(createCapabilityRegistryHttpHandler(new Posting({ baseUrl: upstreamUrl, token: "wrong-token" }), { token: TOKEN }) as Handler);
    expect(await post(relayUrl, "/capability/publish", tool, bearer)).toEqual({
      status: 502,
      body: { error: "upstream_refused", upstreamStatus: 401, upstreamError: "unauthorized" }
    });
    expect(client.post("note")).toBe("posted note");
    expect(client.posted).toEqual(["note"]);
  });

  // Ruling 41 (release-line lead, 2026-10-22): a relay's upstreamError is a fixed list. The upstream's first token is
  // matched against it case-sensitively, and anything else crosses as upstream_error. Ruling 47 adds ENOTFOUND,
  // ECONNRESET, EPIPE, EHOSTUNREACH and ECONNABORTED to the list; their lower-case forms stay off it.

  /** One upstream over real HTTP whose next answer is `next`, with a plane relay and a registry relay in front of it. */
  async function scriptedRelays() {
    const next = { status: 500, text: "{}" };
    const server = createServer(async (req, res) => {
      for await (const chunk of req) void chunk;
      res.writeHead(next.status, { "content-type": "application/json" }).end(next.text);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const upstreamUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const plane = await planeRelay(upstreamUrl, TOKEN);
    const registry = await registryRelay(upstreamUrl, TOKEN);
    const capability = { ...cap, id: "c-1", goalId: "ingest" };
    /** What each relay answers its caller while the upstream answers `status` with `text`. */
    const through = async (status: number, text: string) => {
      next.status = status;
      next.text = text;
      return [await post(plane.url, "/capability-plane/publish", { capability }, bearer), await post(registry, "/capability/publish", tool, bearer)];
    };
    return { plane, registry, capability, through };
  }

  it("ruling 41: an upstream error outside the fixed list crosses a relay as upstream_error (redis, sk_live_..., a host, a path, a tenant, the wrong case, none)", async () => {
    const { through } = await scriptedRelays();
    const outside: readonly unknown[] = [
      "redis",
      "sk_live_51HabcDEF",
      "api.example.com: refused",
      "/var/run/redis.sock: ENOENT",
      "tenant-acme",
      "",
      ": forbidden",
      "store_unavailable",
      "not_found_here",
      "Forbidden",
      "FORBIDDEN",
      "enoent",
      "enotfound",
      "econnreset",
      "epipe",
      "ehostunreach",
      "econnaborted",
      "EConnReset",
      "ENETDOWN",
      "EAI_AGAIN",
      "ENETUNREACH",
      "ENOTFOUND.api.example.com",
      "EHOSTUNREACH.internal",
      "E.PIPE",
      "Upstream_refused",
      "UPSTREAM_REFUSED",
      "und_err_socket",
      "UND_ERR_socket",
      "UND_ERR_",
      "upstream_",
      "upstream__x",
      "upstream_x_",
      "UND_ERR_2X",
      "upstream_2x",
      `upstream_${"x".repeat(56)}`, // 65 characters
      5,
      null,
      { code: "forbidden" }
    ];
    const seen: Array<readonly [unknown, unknown, unknown]> = [];
    for (const error of outside) {
      const [viaPlane, viaRegistry] = await through(500, JSON.stringify({ error }));
      seen.push([error, viaPlane, viaRegistry]);
    }
    // An answer with no `error`, and one that is not JSON, have no token at all.
    for (const text of ['{"message":"forbidden"}', "<html>redis down at 10.0.0.7</html>"]) {
      const [viaPlane, viaRegistry] = await through(503, text);
      seen.push([text, viaPlane, viaRegistry]);
    }
    const refused = (status: number) => ({ status: 502, body: { error: "upstream_refused", upstreamStatus: status, upstreamError: "upstream_error" } });
    expect(seen).toEqual([
      ...outside.map((error) => [error, refused(500), refused(500)]),
      ['{"message":"forbidden"}', refused(503), refused(503)],
      ["<html>redis down at 10.0.0.7</html>", refused(503), refused(503)]
    ]);
    expect(JSON.stringify(seen.map(([, viaPlane, viaRegistry]) => [viaPlane, viaRegistry]))).not.toMatch(/redis|sk_live|example|var\/run|acme|10\.0\.0\.7/);
  });

  it("ruling 41: every code on the fixed list still crosses a relay unchanged, alone or before a ':' and a message", async () => {
    const { through } = await scriptedRelays();
    const listed = [
      "forbidden",
      "unauthorized",
      "not_found",
      "rate_limited",
      "invalid",
      "conflict",
      "unavailable",
      "ENOENT",
      "EACCES",
      "ECONNREFUSED",
      "ETIMEDOUT",
      "ENOTFOUND",
      "ECONNRESET",
      "EPIPE",
      "EHOSTUNREACH",
      "ECONNABORTED",
      "UND_ERR_SOCKET",
      "UND_ERR_CONNECT_TIMEOUT",
      "UND_ERR_RES_CONTENT_LENGTH_MISMATCH",
      "UND_ERR_BODY_TIMEOUT",
      "upstream_refused",
      "upstream_unreachable",
      "upstream_invalid_answer",
      "upstream_error",
      "upstream_quota_exceeded",
      "upstream_v2",
      `upstream_${"x".repeat(55)}` // 64 characters
    ];
    const seen: Array<readonly [string, unknown, unknown]> = [];
    for (const code of listed) {
      for (const error of [code, `${code}: capability c-1 at api.example.com`]) {
        const [viaPlane, viaRegistry] = await through(code === "rate_limited" ? 429 : 403, JSON.stringify({ error }));
        seen.push([error, viaPlane, viaRegistry]);
      }
    }
    const refused = (status: number, code: string) => ({ status: 502, body: { error: "upstream_refused", upstreamStatus: status, upstreamError: code } });
    expect(seen).toEqual(
      listed.flatMap((code) => {
        const status = code === "rate_limited" ? 429 : 403;
        return [code, `${code}: capability c-1 at api.example.com`].map((error) => [error, refused(status, code), refused(status, code)]);
      })
    );
  });

  it("ruling 41: a transport code crosses only from the fixed list, and a client reads a relay's upstreamError, and builds one, through the same list", async () => {
    const { RemoteCapabilityError } = await import("./remote-capability-relay.js");
    const capability = { ...cap, id: "c-1", goalId: "ingest" };
    // A transport error's code, on the error or on its cause, as undici gives it.
    const transportCodes: ReadonlyArray<readonly [unknown, string]> = [
      ["ETIMEDOUT", "ETIMEDOUT"],
      ["ECONNREFUSED", "ECONNREFUSED"],
      ["UND_ERR_HEADERS_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT"],
      ["ENOTFOUND", "ENOTFOUND"],
      ["ECONNRESET", "ECONNRESET"],
      ["EPIPE", "EPIPE"],
      ["EHOSTUNREACH", "EHOSTUNREACH"],
      ["ECONNABORTED", "ECONNABORTED"],
      ["enotfound", "upstream_error"],
      ["econnreset", "upstream_error"],
      ["secrethost", "upstream_error"],
      ["my-host.example", "upstream_error"],
      [undefined, "upstream_error"]
    ];
    const unreachable: unknown[] = [];
    for (const [code] of transportCodes) {
      const fail = async (): Promise<never> => {
        throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect failed at 10.0.0.7"), code === undefined ? {} : { code }) });
      };
      const plane = new OmegaRemoteCapabilityPlane({ baseUrl: "http://upstream.internal", fetch: fail });
      const url = await listen(createCapabilityPlaneHttpHandler(plane, { token: TOKEN }) as Handler);
      unreachable.push(await post(url, "/capability-plane/publish", { capability }, bearer));
      // The registry relay maps it the same.
      const store = new OmegaRemoteCapabilityRegistry({ baseUrl: "http://upstream.internal", fetch: fail });
      const registryUrl = await listen(createCapabilityRegistryHttpHandler(store, { token: TOKEN }) as Handler);
      unreachable.push(await post(registryUrl, "/capability/publish", tool, bearer));
    }
    expect(unreachable).toEqual(
      transportCodes.flatMap(([, crosses]) => {
        const answer = { status: 502, body: { error: "upstream_unreachable", upstreamError: crosses } };
        return [answer, answer];
      })
    );

    // A client reading a relay's 502 (here one an older relay wrote) takes its upstreamError through the same list.
    const forwarded: ReadonlyArray<readonly [unknown, string | undefined]> = [
      ["redis", "upstream_error"],
      ["sk_live_51HabcDEF", "upstream_error"],
      ["tenant-acme", "upstream_error"],
      [`upstream_${"x".repeat(56)}`, "upstream_error"], // 65 characters
      [5, "upstream_error"],
      ["forbidden", "forbidden"],
      ["UND_ERR_SOCKET", "UND_ERR_SOCKET"],
      ["upstream_refused", "upstream_refused"],
      ["ENOTFOUND", "ENOTFOUND"],
      ["ECONNRESET", "ECONNRESET"],
      ["EPIPE", "EPIPE"],
      ["EHOSTUNREACH", "EHOSTUNREACH"],
      ["ECONNABORTED", "ECONNABORTED"],
      ["enotfound", "upstream_error"],
      [undefined, undefined]
    ];
    const rejections: unknown[] = [];
    for (const [upstreamError] of forwarded) {
      const body = { error: "upstream_refused", upstreamStatus: 500, ...(upstreamError === undefined ? {} : { upstreamError }) };
      const relayUrl = await listenRaw(502, "application/json", JSON.stringify(body));
      rejections.push(await settle(new OmegaRemoteCapabilityPlane({ baseUrl: relayUrl }).publish(capability)));
      rejections.push(await settle(new OmegaRemoteCapabilityRegistry({ baseUrl: relayUrl }).publish(tool)));
    }
    const readAs = (read: string | undefined) => relayRejection({ upstreamStatus: 500, ...(read === undefined ? {} : { upstreamError: read }) });
    expect(rejections).toEqual(forwarded.flatMap(([, read]) => [readAs(read), readAs(read)]));

    // The error's own upstreamError, whatever builds it, and a relay's answer for an error whose code was tampered with.
    const built = ["redis", "sk_live_51HabcDEF", "", "ETIMEDOUT", "upstream_refused", "EHOSTUNREACH", "ehostunreach", undefined].map(
      (upstreamError) => new RemoteCapabilityError({ route: "/x", url: "u", reason: "refused", status: 502, code: "upstream_refused", upstreamError }).upstreamError
    );
    expect(built).toEqual(["upstream_error", "upstream_error", "upstream_error", "ETIMEDOUT", "upstream_refused", "EHOSTUNREACH", "upstream_error", undefined]);
    const answers: unknown[] = [];
    for (const code of ["sk_live_51HabcDEF", "redis", "conflict"]) {
      const tampered = new RemoteCapabilityError({ route: "/x", url: "u", reason: "refused", status: 409, code: "conflict" });
      Object.assign(tampered, { code });
      const handler = createCapabilityPlaneHttpHandler({ publish: () => Promise.reject(tampered), recall: () => [] }, { token: TOKEN });
      answers.push(await handler({ method: "POST", path: "/capability-plane/publish", body: { capability }, headers: bearer }));
    }
    expect(answers).toEqual(
      ["upstream_error", "upstream_error", "conflict"].map((upstreamError) => ({ status: 502, body: { error: "upstream_refused", upstreamStatus: 409, upstreamError } }))
    );
  });
});
