import { describe, expect, it } from "vitest";
import { decideServeRequest, SERVE_RUN_ANALYTICS_REASON, serveActionOf, serveHandlerOf, serveHasRunAnalyticsHandler, serveIsStampingDecision, serveRunAnalyticsReadRefusal, serveSecondActionOf, serveSecondScopeOf, type ServeAuthHandler, type ServeAuthHandlers } from "./actions.js";
import { authKeyValid } from "./python-auth.js";
import { bindThreadResourceAuth } from "./thread-resources.js";
import { serveHasAuthFunctions } from "../agent-server.js";

const read = (filter?: unknown) => (filter === undefined ? { allow: true } : { allow: true, filter }) as Parameters<typeof serveSecondScopeOf>[2];
const keys = (prefix: string, count: number) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`${prefix}${index}`, "a"]));

describe("getRunAnalytics asks runs:search and runs:read", () => {
  it("is runs:search, then runs:read; the other second decisions stay runs:create", () => {
    expect(serveActionOf("getRunAnalytics")).toEqual({ resource: "runs", action: "search" });
    expect(serveSecondActionOf("getRunAnalytics")).toEqual({ resource: "runs", action: "read" });
    expect(serveSecondActionOf("importThread")).toEqual({ resource: "runs", action: "create" });
    expect(serveSecondActionOf("seedThread")).toEqual({ resource: "runs", action: "create" });
    for (const operationId of ["listRuns", "getRunStats", "getRunTotals"]) expect(serveSecondActionOf(operationId), operationId).toBeUndefined();
    // Neither analytics decision stamps; importThread's first decision still does and its second does not.
    expect(serveIsStampingDecision({ operationId: "getRunAnalytics", resource: "runs", action: "read" })).toBe(false);
    expect(serveIsStampingDecision({ operationId: "importThread", resource: "threads", action: "create" })).toBe(true);
    expect(serveIsStampingDecision({ operationId: "importThread", resource: "runs", action: "create" })).toBe(false);
  });

  it("scopes Studio to the entries of both filters", () => {
    expect(serveSecondScopeOf("getRunAnalytics", undefined, read())).toBeUndefined();
    expect(serveSecondScopeOf("getRunAnalytics", { team: "red" }, read())).toEqual({ team: "red" });
    expect(serveSecondScopeOf("getRunAnalytics", undefined, read({ tenant: "alice" }))).toEqual({ tenant: "alice" });
    expect(serveSecondScopeOf("getRunAnalytics", { team: "red" }, read({ tenant: "alice", team: "red" }))).toEqual({ team: "red", tenant: "alice" });
    // An explicit `filter: undefined` carries no filter.
    expect(serveSecondScopeOf("getRunAnalytics", { team: "red" }, { allow: true, filter: undefined } as unknown as Parameters<typeof serveSecondScopeOf>[2])).toEqual({ team: "red" });
  });

  it("refuses a key the filters disagree on, a malformed read filter and a union over the bounds", () => {
    expect(serveSecondScopeOf("getRunAnalytics", { tenant: "alice" }, read({ tenant: "bob" }))).toBeNull();
    for (const filter of [{ tenant: { id: "alice" } }, [], "alice", {}, { "omega:owner": "alice" }, keys("k", 9)]) {
      expect(serveSecondScopeOf("getRunAnalytics", undefined, read(filter)), JSON.stringify(filter)).toBeNull();
    }
    expect(serveSecondScopeOf("getRunAnalytics", keys("s", 5), read(keys("r", 4)))).toBeNull();
    expect(serveSecondScopeOf("getRunAnalytics", keys("s", 4), read(keys("r", 4)))).toEqual({ ...keys("s", 4), ...keys("r", 4) });
    // Each filter fits 4096 bytes alone; together they do not (a quote serializes as two bytes).
    const long = (prefix: string) => Object.fromEntries(Array.from({ length: 4 }, (_, index) => [`${prefix}${index}`, '"'.repeat(256)]));
    expect(serveSecondScopeOf("getRunAnalytics", long("s"), read())).toEqual(long("s"));
    expect(serveSecondScopeOf("getRunAnalytics", long("s"), read(long("r")))).toBeNull();
  });

  it("keeps the first scope for the runs:create second decisions", () => {
    for (const operationId of ["importThread", "seedThread"]) {
      expect(serveSecondScopeOf(operationId, { tenant: "alice" }, read({ tenant: "bob" })), operationId).toEqual({ tenant: "alice" });
      expect(serveSecondScopeOf(operationId, undefined, read({ tenant: { id: "bob" } })), operationId).toBeUndefined();
    }
  });
});

describe("the getRunAnalytics key decides analytics' runs:read decision only", () => {
  const named = (name: string): ServeAuthHandler => Object.assign(() => ({ allow: true } as const), { label: name });
  const [analytics, runsRead, runs, any, search] = ["getRunAnalytics", "runs:read", "runs", "*", "runs:search"].map(named) as [ServeAuthHandler, ServeAuthHandler, ServeAuthHandler, ServeAuthHandler, ServeAuthHandler];
  const all: ServeAuthHandlers = { getRunAnalytics: analytics, "runs:read": runsRead, runs, "*": any, "runs:search": search };
  const second = { operationId: "getRunAnalytics", resource: "runs", action: "read" } as const;

  it("beats runs:read, runs and * on the runs:read decision", () => {
    expect(serveHandlerOf(all, second)).toBe(analytics);
    expect(serveHandlerOf({ getRunAnalytics: analytics, runs, "*": any }, second)).toBe(analytics);
    expect(serveHandlerOf({ getRunAnalytics: analytics, "*": any }, second)).toBe(analytics);
    // Inherited, as every other key is looked up.
    expect(serveHandlerOf(Object.create({ getRunAnalytics: analytics }) as ServeAuthHandlers, second)).toBe(analytics);
    // Without it, the usual order.
    expect(serveHandlerOf({ "runs:read": runsRead, runs, "*": any }, second)).toBe(runsRead);
    expect(serveHandlerOf({ runs, "*": any }, second)).toBe(runs);
    expect(serveHandlerOf({ "*": any }, second)).toBe(any);
  });

  it("is ignored for the runs:search decision and every other operation", () => {
    expect(serveHandlerOf(all, { operationId: "getRunAnalytics", resource: "runs", action: "search" })).toBe(search);
    expect(serveHandlerOf({ getRunAnalytics: analytics, runs, "*": any }, { operationId: "getRunAnalytics", resource: "runs", action: "search" })).toBe(runs);
    for (const operationId of ["getRunTotals", "listRunFeedback", "getRun", "listRunEvaluations"]) {
      expect(serveHandlerOf(all, { operationId, resource: "runs", action: "read" }), operationId).toBe(runsRead);
    }
    expect(serveHandlerOf({ getRunAnalytics: analytics, "*": any }, { operationId: "listRuns", resource: "runs", action: "search" })).toBe(any);
    expect(serveHandlerOf({ getRunAnalytics: analytics, "*": any }, { operationId: "importThread", resource: "runs", action: "create" })).toBe(any);
    // Price writes keep their own lookup: never `*`, never this key.
    expect(serveHandlerOf({ getRunAnalytics: analytics, "*": any }, { operationId: "setPrice", resource: "prices", action: "write" })).toBeUndefined();
  });

  it("is what decideServeRequest asks, and its refusal is its own", async () => {
    const principal = { kind: "user", id: "b" } as const;
    const request = { ...second, method: "GET", pathname: "/studio/v1/runs/analytics", principal };
    const refuse: ServeAuthHandler = () => ({ allow: false, status: 404, reason: "no analytics" });
    expect(await decideServeRequest({ getRunAnalytics: refuse, "runs:read": () => ({ allow: true }) }, request)).toEqual({ allow: false, status: 404, reason: "no analytics" });
    expect(await decideServeRequest({ getRunAnalytics: () => ({ allow: true, filter: { tenant: "b" } }), "runs:read": refuse }, request)).toEqual({ allow: true, filter: { tenant: "b" } });
  });

  it("is a valid project auth key; no other operation id is", () => {
    expect(authKeyValid("getRunAnalytics")).toBe(true);
    for (const key of ["getRunTotals", "listRuns", "listRunFeedback", "getRunAnalytics:read", "runs:getRunAnalytics", "getrunanalytics"]) expect(authKeyValid(key), key).toBe(false);
  });

  it("is seen own or inherited; a table that throws on lookup has not opted in", () => {
    expect(serveHasRunAnalyticsHandler(undefined)).toBe(false);
    expect(serveHasRunAnalyticsHandler({ "runs:read": runsRead, "*": any })).toBe(false);
    expect(serveHasRunAnalyticsHandler({ getRunAnalytics: analytics })).toBe(true);
    expect(serveHasRunAnalyticsHandler(Object.create({ getRunAnalytics: analytics }) as ServeAuthHandlers)).toBe(true);
    const throwing = Object.defineProperty({}, "getRunAnalytics", { get() { throw new Error("lookup"); } }) as ServeAuthHandlers;
    expect(serveHasRunAnalyticsHandler(throwing)).toBe(false);
  });
});

describe("run analytics with handlers needs a runs:read filter or the getRunAnalytics opt-in", () => {
  const refusal = { status: 403, reason: SERVE_RUN_ANALYTICS_REASON };

  it("refuses an unfiltered runs:read allow where handlers are configured and not opted in", () => {
    expect(SERVE_RUN_ANALYTICS_REASON).toBe("Run analytics needs a runs:read filter or a getRunAnalytics handler.");
    expect(serveRunAnalyticsReadRefusal(true, false, read())).toEqual(refusal);
    // An explicit `filter: undefined` is no filter.
    expect(serveRunAnalyticsReadRefusal(true, false, { allow: true, filter: undefined } as unknown as Parameters<typeof serveSecondScopeOf>[2])).toEqual(refusal);
  });

  it("goes on with a filter (serveSecondScopeOf then intersects it), with the opt-in, or with no handlers", () => {
    expect(serveRunAnalyticsReadRefusal(true, false, read({ tenant: "alice" }))).toBeUndefined();
    // A malformed filter goes on here and is refused by serveSecondScopeOf.
    expect(serveRunAnalyticsReadRefusal(true, false, read({ tenant: { id: "alice" } }))).toBeUndefined();
    expect(serveSecondScopeOf("getRunAnalytics", undefined, read({ tenant: { id: "alice" } }))).toBeNull();
    expect(serveRunAnalyticsReadRefusal(true, true, read())).toBeUndefined();
    expect(serveRunAnalyticsReadRefusal(true, true, read({ tenant: "alice" }))).toBeUndefined();
    expect(serveRunAnalyticsReadRefusal(false, false, read())).toBeUndefined();
  });

  it("leaves a refusal to the caller, which reports its own status", () => {
    expect(serveRunAnalyticsReadRefusal(true, false, { allow: false, status: 404, reason: "not yours" })).toBeUndefined();
  });
});

describe("bindThreadResourceAuth keeps the getRunAnalytics key visible", () => {
  // Analytics resolves to `unsupported` before the store is read.
  const store = {} as Parameters<typeof bindThreadResourceAuth>[1];
  const principal = { kind: "user", id: "b" } as const;
  const request = { operationId: "getRunAnalytics", resource: "runs", action: "read", method: "GET", pathname: "/studio/v1/runs/analytics", principal } as const;

  it("binds the key only where the original has one, and its decision is the original key's", async () => {
    expect(Object.hasOwn(bindThreadResourceAuth({ "runs:read": () => ({ allow: true }) }, store)!, "getRunAnalytics")).toBe(false);
    const seen: unknown[] = [];
    const bound = bindThreadResourceAuth({
      getRunAnalytics: request => { seen.push(request.resourceContext); return { allow: true, filter: { tenant: "b" } }; },
      "runs:read": () => ({ allow: false, status: 404, reason: "runs:read" })
    }, store)!;
    expect(serveHasRunAnalyticsHandler(bound)).toBe(true);
    expect(await decideServeRequest(bound, request)).toEqual({ allow: true, filter: { tenant: "b" } });
    expect(seen).toEqual([{ kind: "unsupported" }]);
  });

  it("reads the getRunAnalytics handler once: a table whose key changes later keeps the handler it was bound with", async () => {
    let bindingDone = false;
    const keyed: ServeAuthHandler = () => ({ allow: true, filter: { tenant: "b" } });
    const flipping = new Proxy({ "runs:read": (() => ({ allow: true })) as ServeAuthHandler }, {
      get(target, key) { if (key === "getRunAnalytics") return bindingDone ? undefined : keyed; return Reflect.get(target, key); }
    }) as ServeAuthHandlers;
    const bound = bindThreadResourceAuth(flipping, store)!;
    bindingDone = true;
    expect(serveHasRunAnalyticsHandler(bound)).toBe(true);
    // The bound key's decision is the handler read at bind time, not runs:read's unfiltered allow.
    expect(await decideServeRequest(bound, request)).toEqual({ allow: true, filter: { tenant: "b" } });
    expect(await decideServeRequest(bound, request)).toEqual({ allow: true, filter: { tenant: "b" } });
  });

  it("does not bind the key for a table that throws on its lookup", () => {
    const throwing = Object.defineProperty({ "*": () => ({ allow: true }) }, "getRunAnalytics", { get() { throw new Error("lookup"); } }) as ServeAuthHandlers;
    expect(serveHasRunAnalyticsHandler(bindThreadResourceAuth(throwing, store))).toBe(false);
  });
});

describe("the serve document counts a getRunAnalytics handler as a handler that can refuse", () => {
  it("serveHasAuthFunctions sees a table whose only handler is the getRunAnalytics key", () => {
    expect(serveHasAuthFunctions({ getRunAnalytics: () => ({ allow: false, status: 403, reason: "x" }) })).toBe(true);
    expect(serveHasAuthFunctions({})).toBe(false);
  });
});
