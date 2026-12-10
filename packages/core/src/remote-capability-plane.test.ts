import { describe, expect, it } from "vitest";
import { capabilityHandlerToFetch, createInMemoryCapabilityRegistry, OmegaRemoteCapabilityRegistry } from "./remote-capability-registry.js";
import { createInMemoryCapabilityPlane } from "./multi-goal-rsi.js";
import {
  OMEGA_REMOTE_CAPABILITY_PLANE_PROTOCOL,
  OmegaRemoteCapabilityPlane,
  capabilityPlaneHandlerToFetch
} from "./remote-capability-plane.js";
import { createCapabilityPlaneHttpHandler, createCapabilityRegistryHttpHandler } from "./remote-handlers-single-tenant.testkit.js";

const token = "fleet-plane-token";
const auth = { authorization: `Bearer ${token}` };

describe("remote shared capability plane (source-of-truth on this machine)", () => {
  it("a capability a team forges on one node merges to the canonical plane and is recalled by a team on another", async () => {
    // The CANONICAL plane lives on the source-of-truth machine.
    const canonical = createInMemoryCapabilityPlane();
    const fetchImpl = capabilityPlaneHandlerToFetch(createCapabilityPlaneHttpHandler(canonical, { token }));

    // Two remote teams (different fleet nodes), each a client of the same canonical server.
    const teamA = new OmegaRemoteCapabilityPlane({ baseUrl: "http://capability.local", fetch: fetchImpl, token });
    const teamB = new OmegaRemoteCapabilityPlane({ baseUrl: "http://capability.local", fetch: fetchImpl, token });

    // Team A (node 1) forges a capability and publishes it.
    await teamA.publish({ id: "cap:parser", goalId: "sub-goal-1", name: "json-parser", payload: "PARSER_V1", fitness: 0.9 });

    // It merged on the canonical (this-machine) plane...
    expect(canonical.all().some((c) => c.id === "cap:parser")).toBe(true);
    // ...and Team B (node 2) recalls it — cross-team / cross-node transfer through the source of truth.
    const seenByB = await teamB.recall(16);
    expect(seenByB.some((c) => c.name === "json-parser" && c.payload === "PARSER_V1")).toBe(true);
  });

  it("keeps the highest-fitness version when teams publish the same capability id", async () => {
    const canonical = createInMemoryCapabilityPlane();
    const fetchImpl = capabilityPlaneHandlerToFetch(createCapabilityPlaneHttpHandler(canonical, { token }));
    const a = new OmegaRemoteCapabilityPlane({ baseUrl: "http://capability.local", fetch: fetchImpl, token });
    const b = new OmegaRemoteCapabilityPlane({ baseUrl: "http://capability.local", fetch: fetchImpl, token });
    await a.publish({ id: "cap:x", goalId: "g", name: "x", payload: "WEAK", fitness: 0.4 });
    await b.publish({ id: "cap:x", goalId: "g", name: "x", payload: "STRONG", fitness: 0.95 });
    const got = await a.recall(8);
    expect(got.find((c) => c.id === "cap:x")?.payload).toBe("STRONG");
  });

  it("fail-soft: a broken transport degrades to empty recall and a no-throw publish", async () => {
    const brokenFetch = (async () => { throw new Error("network down"); }) as never;
    const team = new OmegaRemoteCapabilityPlane({ baseUrl: "http://capability.local", fetch: brokenFetch });
    await expect(team.publish({ id: "c", goalId: "g", name: "n", payload: "p", fitness: 1 })).resolves.toBeUndefined();
    await expect(team.recall(8)).resolves.toEqual([]);
  });

  it("mounts the plane and registry on one origin using distinct default routes", async () => {
    const plane = createInMemoryCapabilityPlane();
    const registry = createInMemoryCapabilityRegistry();
    const planeHandler = createCapabilityPlaneHttpHandler(plane, { token });
    const registryHandler = createCapabilityRegistryHttpHandler(registry, { token });
    const handler: Parameters<typeof capabilityHandlerToFetch>[0] = async (request) => {
      const response = await planeHandler(request);
      return response.status === 404 ? registryHandler(request) : response;
    };
    const fetch = capabilityHandlerToFetch(handler);
    const remotePlane = new OmegaRemoteCapabilityPlane({ baseUrl: "http://capability.local", fetch, token });
    const remoteRegistry = new OmegaRemoteCapabilityRegistry({ baseUrl: "http://capability.local", fetch, token });
    await remotePlane.publish({ id: "plane-only", goalId: "g", name: "plane", payload: "p", fitness: 1 });
    await remoteRegistry.publish({ name: "registry-only", kind: "tool", payload: "r", fitness: 1, authorNode: "node" });
    expect((await remotePlane.recall(8)).map((entry) => entry.id)).toEqual(["plane-only"]);
    expect((await remoteRegistry.list()).map((entry) => entry.name)).toEqual(["registry-only"]);
    // Each handler answers only its own routes: the plane no longer answers the registry's.
    expect((await planeHandler({ method: "POST", path: "/capability/publish", body: {}, headers: auth })).status).toBe(404);
    expect((await registryHandler({ method: "POST", path: "/capability-plane/recall", body: {}, headers: auth })).status).toBe(404);
  });

  it("refuses to start without a caller check, unless dangerouslyAllowUnauthenticated is true", async () => {
    expect(() => createCapabilityPlaneHttpHandler(createInMemoryCapabilityPlane())).toThrow(
      /^createCapabilityPlaneHttpHandler: refusing to start without a caller check/
    );
    const local = createInMemoryCapabilityPlane();
    const open = capabilityPlaneHandlerToFetch(createCapabilityPlaneHttpHandler(local, { dangerouslyAllowUnauthenticated: true }));
    const team = new OmegaRemoteCapabilityPlane({ baseUrl: "http://capability.local", fetch: open });
    await team.publish({ id: "cap:dev", goalId: "g", name: "dev", payload: "D", fitness: 1 });
    expect((await team.recall(8)).map((c) => c.id)).toEqual(["cap:dev"]);
  });

  it("exposes a stable protocol id, bumped to v1 with the /capability-plane/... routes", () => {
    expect(OMEGA_REMOTE_CAPABILITY_PLANE_PROTOCOL).toBe("omega-remote-capability-plane/v1");
    expect(new OmegaRemoteCapabilityPlane({ baseUrl: "http://capability.local" }).protocol).toBe("omega-remote-capability-plane/v1");
  });

  it("onError reports a v0 server's 404 and a transport error; the calls still fall back and never throw", async () => {
    // A v0 plane server: it answered only the registry-style /capability/{publish,recall} routes.
    const v0Server = capabilityPlaneHandlerToFetch(async (req) =>
      req.path === "/capability/publish" || req.path === "/capability/recall" ? { status: 200, body: [] } : { status: 404, body: { error: "unknown" } }
    );
    const failures: Array<{ route: string; status?: number; message: string }> = [];
    const team = new OmegaRemoteCapabilityPlane({ baseUrl: "http://capability.local", fetch: v0Server, onError: (failure) => failures.push(failure) });
    await expect(team.publish({ id: "c", goalId: "g", name: "n", payload: "p", fitness: 1 })).resolves.toBeUndefined();
    await expect(team.recall(8)).resolves.toEqual([]);
    expect(failures.map(({ route, status }) => ({ route, status }))).toEqual([
      { route: "/capability-plane/publish", status: 404 },
      { route: "/capability-plane/recall", status: 404 }
    ]);
    expect(failures[0]?.message).toContain("omega-remote-capability-plane/v0");

    const errors: unknown[] = [];
    const offline = new OmegaRemoteCapabilityPlane({
      baseUrl: "http://capability.local",
      fetch: (async () => { throw new Error("network down"); }) as never,
      onError: (failure) => errors.push(failure.error)
    });
    await expect(offline.recall(8)).resolves.toEqual([]);
    expect(errors).toEqual([new Error("network down")]);

    const throwingHook = new OmegaRemoteCapabilityPlane({
      baseUrl: "http://capability.local",
      fetch: v0Server,
      onError: () => { throw new Error("hook bug"); }
    });
    await expect(throwingHook.recall(8)).resolves.toEqual([]);
  });

  it("with a token, answers 401 before it says whether a path exists", async () => {
    const handler = createCapabilityPlaneHttpHandler(createInMemoryCapabilityPlane(), { token: "s3cret", basePath: "/plane" });
    const auth = { authorization: "Bearer s3cret" };
    for (const path of ["/plane/capability-plane/bogus", "/capability-plane/recall", "/plane/capability-plane/recall"]) {
      await expect(handler({ method: "POST", path, body: {} })).resolves.toMatchObject({ status: 401 });
    }
    await expect(handler({ method: "POST", path: "/plane/capability-plane/bogus", body: {}, headers: auth })).resolves.toMatchObject({ status: 404 });
    await expect(handler({ method: "POST", path: "/capability-plane/recall", body: {}, headers: auth })).resolves.toMatchObject({ status: 404 });
    await expect(handler({ method: "POST", path: "/plane/capability-plane/recall", body: {}, headers: auth })).resolves.toMatchObject({ status: 200 });
  });

  it("with a token, answers 401 to a request without it or with a wrong one, and serves the right one", async () => {
    const canonical = createInMemoryCapabilityPlane();
    const handler = createCapabilityPlaneHttpHandler(canonical, { token: "s3cret" });
    await expect(handler({ method: "POST", path: "/capability-plane/recall", body: { limit: 8 } })).resolves.toMatchObject({ status: 401 });
    await expect(handler({ method: "POST", path: "/capability-plane/recall", body: {}, headers: { Authorization: "Bearer nope" } }))
      .resolves.toMatchObject({ status: 401 });
    await expect(handler({ method: "POST", path: "/capability-plane/recall", body: {}, headers: { authorization: "Bearer s3cret" } }))
      .resolves.toMatchObject({ status: 200 });

    const fetchImpl = capabilityPlaneHandlerToFetch(handler);
    const intruder = new OmegaRemoteCapabilityPlane({ baseUrl: "http://capability.local", fetch: fetchImpl });
    await intruder.publish({ id: "cap:evil", goalId: "g", name: "evil", payload: "X", fitness: 1 });
    expect(canonical.all()).toHaveLength(0);
    const team = new OmegaRemoteCapabilityPlane({ baseUrl: "http://capability.local", fetch: fetchImpl, token: "s3cret" });
    await team.publish({ id: "cap:ok", goalId: "g", name: "ok", payload: "Y", fitness: 1 });
    expect((await team.recall(8)).map((c) => c.id)).toEqual(["cap:ok"]);
  });

  it("serves its routes under basePath, so the plane and the registry can share a base URL", async () => {
    const canonical = createInMemoryCapabilityPlane();
    const handler = createCapabilityPlaneHttpHandler(canonical, { token, basePath: "/plane" });
    await expect(handler({ method: "POST", path: "/capability-plane/recall", body: {}, headers: auth })).resolves.toMatchObject({ status: 404 });
    const team = new OmegaRemoteCapabilityPlane({
      baseUrl: "http://capability.local/plane",
      fetch: capabilityPlaneHandlerToFetch(handler),
      token
    });
    await team.publish({ id: "cap:p", goalId: "g", name: "p", payload: "Z", fitness: 1 });
    expect((await team.recall(8)).map((c) => c.id)).toEqual(["cap:p"]);
  });
});
