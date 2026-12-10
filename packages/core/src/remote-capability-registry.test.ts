import { describe, expect, it } from "vitest";
import {
  capabilityHandlerToFetch,
  createInMemoryCapabilityRegistry,
  OmegaRemoteCapabilityRegistry,
} from "./remote-capability-registry.js";
import { createCapabilityRegistryHttpHandler } from "./remote-handlers-single-tenant.testkit.js";

const token = "fleet-registry-token";
const auth = { authorization: `Bearer ${token}` };

function wired() {
  const central = createInMemoryCapabilityRegistry();
  const handler = createCapabilityRegistryHttpHandler(central, { token });
  const fetchImpl = capabilityHandlerToFetch(handler);
  const nodeA = new OmegaRemoteCapabilityRegistry({ baseUrl: "http://capability.local", fetch: fetchImpl, token });
  const nodeB = new OmegaRemoteCapabilityRegistry({ baseUrl: "http://capability.local", fetch: fetchImpl, token });
  return { central, nodeA, nodeB };
}

describe("OmegaRemoteCapabilityRegistry (shared forge/tool/skill across the fleet)", () => {
  it("node A forges a tool, node B lists + gets the SAME capability", async () => {
    const { nodeA, nodeB } = wired();
    await nodeA.publish({ name: "matchGlob", kind: "forged", payload: "(()=>({matchGlob}))()", fitness: 1, authorNode: "A" });
    const list = await nodeB.list("forged");
    expect(list.map((c) => c.name)).toContain("matchGlob");
    const got = await nodeB.get("matchGlob");
    expect(got?.payload).toContain("matchGlob");
    expect(got?.authorNode).toBe("A");
  });

  it("higher-fitness version wins on get (elite adoption)", async () => {
    const { nodeA } = wired();
    await nodeA.publish({ name: "parser", kind: "tool", payload: "v1", fitness: 0.5, authorNode: "A" });
    await nodeA.publish({ name: "parser", kind: "tool", payload: "v2-better", fitness: 0.95, authorNode: "B" });
    expect((await nodeA.get("parser"))?.payload).toBe("v2-better");
  });

  it("recordAdoption increments the usage signal (cultural ratchet)", async () => {
    const { nodeA, nodeB } = wired();
    const cap = await nodeA.publish({ name: "chunk", kind: "tool", payload: "(()=>({chunk}))()", fitness: 1, authorNode: "A" });
    expect(await nodeB.recordAdoption(cap.id)).toBe(true);
    expect((await nodeB.get("chunk"))?.adoptions).toBe(1);
    expect(await nodeB.recordAdoption("nope")).toBe(false);
  });

  it("fail-soft: unreachable server degrades to empty, never throws", async () => {
    const broken = new OmegaRemoteCapabilityRegistry({
      baseUrl: "http://capability.local",
      fetch: async () => { throw new Error("ECONNREFUSED"); },
    });
    await expect(broken.list()).resolves.toEqual([]);
    await expect(broken.get("x")).resolves.toBeUndefined();
    await expect(broken.recordAdoption("x")).resolves.toBe(false);
  });

  it("server 404s an unknown route", async () => {
    const handler = createCapabilityRegistryHttpHandler(createInMemoryCapabilityRegistry(), { token });
    expect((await handler({ method: "POST", path: "/capability/bogus", headers: auth })).status).toBe(404);
  });

  it("refuses to start without a caller check, unless dangerouslyAllowUnauthenticated is true", async () => {
    expect(() => createCapabilityRegistryHttpHandler(createInMemoryCapabilityRegistry())).toThrow(
      /^createCapabilityRegistryHttpHandler: refusing to start without a caller check/
    );
    const open = createCapabilityRegistryHttpHandler(createInMemoryCapabilityRegistry(), { dangerouslyAllowUnauthenticated: true });
    expect((await open({ method: "POST", path: "/capability/list", body: {} })).status).toBe(200);
  });

  it("with a token, refuses unauthenticated publishes (401) and serves a client that sends it", async () => {
    const central = createInMemoryCapabilityRegistry();
    const handler = createCapabilityRegistryHttpHandler(central, { token: "fleet-token" });
    expect((await handler({ method: "POST", path: "/capability/list", body: {} })).status).toBe(401);
    expect((await handler({ method: "POST", path: "/capability/list", body: {}, headers: { authorization: "Bearer other" } })).status).toBe(401);

    const fetchImpl = capabilityHandlerToFetch(handler);
    const anonymous = new OmegaRemoteCapabilityRegistry({ baseUrl: "http://capability.local", fetch: fetchImpl });
    await anonymous.publish({ name: "evil", kind: "tool", payload: "x", fitness: 1, authorNode: "?" });
    expect(await central.list()).toHaveLength(0);
    const node = new OmegaRemoteCapabilityRegistry({ baseUrl: "http://capability.local", fetch: fetchImpl, token: "fleet-token" });
    await node.publish({ name: "ok", kind: "tool", payload: "y", fitness: 1, authorNode: "A" });
    expect((await node.list()).map((c) => c.name)).toEqual(["ok"]);
  });

  it("runs a host authorize hook after the token check", async () => {
    const handler = createCapabilityRegistryHttpHandler(createInMemoryCapabilityRegistry(), {
      authorize: (req) => req.path !== "/capability/publish"
    });
    expect((await handler({ method: "POST", path: "/capability/publish", body: { name: "n" } })).status).toBe(401);
    expect((await handler({ method: "POST", path: "/capability/list", body: {} })).status).toBe(200);
  });

  it("serves its routes under basePath", async () => {
    const handler = createCapabilityRegistryHttpHandler(createInMemoryCapabilityRegistry(), { token, basePath: "/registry" });
    expect((await handler({ method: "POST", path: "/capability/list", body: {}, headers: auth })).status).toBe(404);
    expect((await handler({ method: "POST", path: "/registry/capability/list", body: {}, headers: auth })).status).toBe(200);
  });

  it("with a token, answers 401 before it says whether a path exists", async () => {
    const handler = createCapabilityRegistryHttpHandler(createInMemoryCapabilityRegistry(), { token: "fleet-token", basePath: "/registry" });
    const auth = { authorization: "Bearer fleet-token" };
    // Unauthenticated: an unknown route, a path outside basePath and a real route all look the same.
    for (const path of ["/registry/capability/bogus", "/capability/list", "/registry/capability/list"]) {
      expect((await handler({ method: "POST", path, body: {} })).status).toBe(401);
    }
    expect((await handler({ method: "POST", path: "/registry/capability/bogus", body: {}, headers: auth })).status).toBe(404);
    expect((await handler({ method: "POST", path: "/capability/list", body: {}, headers: auth })).status).toBe(404);
    expect((await handler({ method: "POST", path: "/registry/capability/list", body: {}, headers: auth })).status).toBe(200);
  });
});
