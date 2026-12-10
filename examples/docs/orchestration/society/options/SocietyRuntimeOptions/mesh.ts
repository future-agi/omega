// SocietyRuntimeOptions: meshBus and meshRoster. runSocietyTree sets both for every node; set by
// hand, they connect a flat society to agents outside it. Zed belongs to another team.
import { createSocietyMeshBus, runSociety } from "@omega/core";
import { base, CANDIDATES, GOAL } from "../crew.ts";

async function withBus(zedWaiting: boolean, meshRoster?: string[]) {
  const bus = createSocietyMeshBus({ roster: ["ana", "cy", "zed"] });
  bus.send("zed", "cy", "The 2019 source was replaced in 2024."); // (1)
  if (zedWaiting) bus.seat("launch-team", [{ memberId: "zed", subtaskId: "launch-plan" }]); // (2)
  let reviewInbox = "";
  await runSociety(GOAL, CANDIDATES, { societyId: "sqlite-desk" }, {
    ...base(),
    meshBus: bus, // (3)
    ...(meshRoster ? { meshRoster } : {}), // (4)
    workerExecutor: async ({ subtaskId, context }) => {
      if (subtaskId === "review") reviewInbox = context.meshInbox;
      return `finished ${subtaskId}`;
    }
  });
  return {
    reviewInbox,
    sentToZed: bus.log().filter((message) => message.to === "zed").map((message) => message.from),
    unread: bus.stats().unread
  };
}

export async function main() {
  return {
    nobodyWaiting: await withBus(false),
    zedWaiting: await withBus(true),
    rosterWithoutZed: await withBus(true, ["ana", "cy"])
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
