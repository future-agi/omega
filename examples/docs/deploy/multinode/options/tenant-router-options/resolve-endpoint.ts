// `resolveEndpoint` finds a node the router's list does not name, here from a registry, and
// `maxPeekBytes` caps how much of a `409` the router reads to learn the owner.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createTenantRouter } from "@omega/core";
import { standIn } from "./nodes.ts";

export async function main() {
  const nodeZ = await standIn(200, { nodeId: "node-z", token: 1 });
  const nodeB = await standIn(409, { error: "lease_held", currentOwnerId: "node-z" });
  const nodeC = await standIn(409, { error: "lease_held", currentOwnerId: "node-z", detail: "x".repeat(100) });
  const registry = new Map([["node-z", nodeZ.url]]); // e.g. filled from service discovery
  const router = createTenantRouter({
    nodes: [
      { name: "node-b", url: nodeB.url },
      { name: "node-c", url: nodeC.url }
    ],
    resolveEndpoint: (ownerId) => registry.get(ownerId), // (1)
    maxPeekBytes: 64, // (2)
    chooseInitialNode: (tenantId) => (tenantId === "acme" ? "node-b" : "node-c")
  });
  const server = createServer(router.handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (tenantId: string) => {
    const response = await fetch(`${base}/tenants/${tenantId}/work`, { method: "POST", body: "{}" });
    await response.arrayBuffer();
    const routedTo = response.headers.get("x-omega-routed-to");
    return `${response.status} from ${routedTo} in ${response.headers.get("x-omega-route-hops")} hop(s)`;
  };
  try {
    console.log(`acme, node-b's 409 names node-z: ${await post("acme")}`);
    console.log(`globex, node-c's 409 is over 64 bytes: ${await post("globex")}`);
    return { hitsZ: nodeZ.hits };
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await Promise.all([nodeZ.close(), nodeB.close(), nodeC.close()]);
  }
}

if (process.argv[1] === import.meta.filename) await main();
