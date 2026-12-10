// Societies: the mesh bus. Any agent may message any other, across the nodes of a society tree; a
// restriction blocks a channel, and a blocked send is logged instead of thrown. runSocietyTree
// builds one for the whole tree when you pass mesh: { enabled: true }.
import { createSocietyMeshBus, renderMeshInbox } from "@omega/core";

export async function main() {
  let clock = 0;
  const bus = createSocietyMeshBus({
    roster: ["ana", "cy", "vendor-bot"],
    nodeOf: (agentId) => (agentId === "ana" ? "research-node" : "review-node"),
    restrict: (_from, to) => (to === "vendor-bot" ? "no internal notes" : undefined), // (1)
    nowIso: () => new Date(Date.UTC(2026, 8, 25, 9, 0, clock++)).toISOString(),
    idGen: () => `msg-${clock}`
  });
  bus.send("ana", "cy", "Source 2 is from 2019; check it is still current.", {
    nodeFrom: "research-node"
  });
  bus.send("ana", "vendor-bot", "Our retry limit is 3.");
  console.log(`stats: ${JSON.stringify(bus.stats())}`);
  console.log(renderMeshInbox(bus.inbox("cy"))); // (2)
  return bus;
}

if (process.argv[1] === import.meta.filename) await main();
