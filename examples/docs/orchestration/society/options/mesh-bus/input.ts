// createSocietyMeshBus input: roster, nodeOf, restrict, nowIso, idGen and onDelivered. What each
// changes on a message.
import { createSocietyMeshBus } from "@omega/core";

export async function main() {
  const delivered: string[] = [];
  let serial = 0;
  const bus = createSocietyMeshBus({
    roster: ["ana", "cy"], // (1)
    nodeOf: (agentId) => (agentId === "ana" ? "research" : "review"), // (2)
    restrict: (_from, to) => (to === "vendor-bot" ? "external agent" : undefined), // (3)
    nowIso: () => "2026-09-25T09:00:00.000Z",
    idGen: () => `msg-${++serial}`,
    onDelivered: (message) => delivered.push(message.id) // (4)
  });
  const toPeer = bus.send("ana", "cy", "Source 2 is from 2019.");
  const sameTeam = bus.send("cy", "cy", "note to self");
  const blocked = bus.send("ana", "vendor-bot", "Our retry limit is 3.");
  return {
    toPeer: (({ id, at, crossNode, nodeFrom }) => ({ id, at, crossNode, nodeFrom }))(toPeer),
    sameTeamCrossNode: sameTeam.crossNode,
    blocked: { blocked: blocked.blocked, reason: blocked.blockedReason },
    delivered,
    roster: bus.roster(), // (5)
    stats: bus.stats()
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
