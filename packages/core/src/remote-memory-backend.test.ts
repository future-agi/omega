import { describe, expect, it } from "vitest";
import { Bm25MemoryBackend } from "@omega/memory/machinery";
import {
  createMemoryBackendHttpHandler,
  memoryHandlerToFetch,
  OmegaRemoteMemoryBackend,
} from "@omega/memory/machinery";

// Wire the remote CLIENT to the SERVER handler over a real backend, in-process (no network). This proves
// two nodes pointed at one server share ONE memory — the distributed-consciousness substrate. The handler
// refuses to start without a caller check, so the fleet shares one bearer token.
const FLEET_TOKEN = "fleet-shared-token";

function wired() {
  const central = new Bm25MemoryBackend();
  const handler = createMemoryBackendHttpHandler(central, { token: FLEET_TOKEN });
  const fetchImpl = memoryHandlerToFetch(handler);
  const nodeA = new OmegaRemoteMemoryBackend({ baseUrl: "http://memory.local", fetch: fetchImpl, token: FLEET_TOKEN });
  const nodeB = new OmegaRemoteMemoryBackend({ baseUrl: "http://memory.local", fetch: fetchImpl, token: FLEET_TOKEN });
  return { central, nodeA, nodeB };
}

describe("OmegaRemoteMemoryBackend (shared distributed memory)", () => {
  it("node A writes, node B reads the SAME memory through the central server", async () => {
    const { nodeA, nodeB } = wired();
    const rec = await nodeA.store({ content: "the deploy key rotates every 24h" });
    expect(rec.id).toBeTruthy();
    const hits = await nodeB.retrieve("deploy key rotation", 5);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]?.content).toContain("deploy key");
  });

  it("conforms to OmegaMemoryBackend: reinforce / forget / decay / stats roundtrip", async () => {
    const { nodeA } = wired();
    const rec = await nodeA.store({ content: "shared learning: validate inputs up front" });
    expect(await nodeA.reinforce(rec.id)).toBe(true);
    const stats = await nodeA.stats();
    expect(stats.backend).toBeTruthy();
    expect(await nodeA.forget(rec.id)).toBe(true);
    expect(await nodeA.forget(rec.id)).toBe(false); // already gone
    expect(Array.isArray(await nodeA.decay())).toBe(true);
  });

  it("fail-soft: a broken/unreachable server degrades to empty, never throws", async () => {
    const broken = new OmegaRemoteMemoryBackend({
      baseUrl: "http://memory.local",
      fetch: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    await expect(broken.retrieve("x", 5)).resolves.toEqual([]);
    await expect(broken.reinforce("x")).resolves.toBe(false);
    await expect(broken.store({ content: "x" })).resolves.toBeTruthy(); // fallback record, no throw
  });

  it("server returns 404 for an unknown route", async () => {
    const handler = createMemoryBackendHttpHandler(new Bm25MemoryBackend(), { token: FLEET_TOKEN });
    const headers = { authorization: `Bearer ${FLEET_TOKEN}` };
    const res = await handler({ method: "POST", path: "/memory/bogus", body: {}, headers });
    expect(res.status).toBe(404);
  });

  it("refuses to start without a caller check", () => {
    expect(() => createMemoryBackendHttpHandler(new Bm25MemoryBackend())).toThrow(/refusing to start without a caller check/);
  });
});
