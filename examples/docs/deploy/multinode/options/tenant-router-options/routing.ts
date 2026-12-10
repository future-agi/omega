// The router's options: which nodes it knows, where it sends a tenant first, how long it remembers
// an owner it learned, and how much of a request it will buffer.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createTenantRouter } from "@omega/core";
import { standIn } from "./nodes.ts";

export async function main() {
  const nodeA = await standIn(200, { nodeId: "node-a", token: 1 });
  const nodeB = await standIn(409, { error: "lease_held", currentOwnerId: "node-a" });
  const router = createTenantRouter({
    nodes: [
      { name: "node-a", url: nodeA.url }, // (1)
      { name: "node-b", url: nodeB.url }
    ],
    chooseInitialNode: () => "node-b", // (2)
    ownerCache: { ttlMs: 60_000, maxEntries: 1_000 }, // (3)
    maxBodyBytes: 64, // (4)
    upstreamTimeoutMs: 5_000 // (5)
  });
  const server = createServer(router.handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (body: string) => {
    const response = await fetch(`${base}/tenants/acme/work`, { method: "POST", body });
    const reply = (await response.json()) as Record<string, unknown>;
    const routedTo = response.headers.get("x-omega-routed-to");
    const via = `from ${routedTo} in ${response.headers.get("x-omega-route-hops")} hop(s)`;
    return `${response.status} ${response.status === 200 ? via : String(reply.error)}`;
  };
  try {
    console.log(`request 1: ${await post("{}")}; owners remembered: ${router.ownerCacheSize()}`);
    console.log(`request 2: ${await post("{}")}`);
    console.log(`a 100-byte body: ${await post(JSON.stringify({ note: "x".repeat(88) }))}`);
    return { hitsA: nodeA.hits, hitsB: nodeB.hits };
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await Promise.all([nodeA.close(), nodeB.close()]);
  }
}

if (process.argv[1] === import.meta.filename) await main();
