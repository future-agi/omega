// RunSocietyTreeOptions: runId, idGen, clock, nowIso, signal, getWorkBlockReason and mesh.
// Identity and time for replay, the two ways to stop a tree, and one bus for the whole tree.
import { runSocietyTree, type RunSocietyTreeOptions, type SocietyTreeResult } from "@omega/core";
import { charter } from "../charter.ts";
import { base, CANDIDATES } from "../crew.ts";

const run = (options: Partial<RunSocietyTreeOptions>) =>
  runSocietyTree(charter("Choose a database", 2), CANDIDATES, { societyId: "db-choice" }, {
    runtimeOptions: base(),
    initialSubSocietyCharters: [charter("Research Postgres", 1), charter("Research SQLite", 1)],
    ...options
  });

export async function main() {
  let serial = 0;
  const pinned: SocietyTreeResult = await run({
    runId: "db-run-7", // (1)
    idGen: () => `team-${++serial}`,
    clock: () => Date.parse("2026-09-25T09:00:00.000Z"),
    nowIso: () => "2026-09-25T09:00:00.000Z"
  });

  let checks = 0;
  const blocked = await run({
    getWorkBlockReason: () => (++checks > 3 ? "nightly budget spent" : undefined) // (2)
  });

  const controller = new AbortController();
  controller.abort();
  const aborted = await run({ signal: controller.signal })
    .then(() => "ran", (error: Error) => error.name);

  const meshed = await run({ mesh: { enabled: true } }); // (3)
  const quiet = (_from: string, to: string) => (to === "cy" ? "cy reads no mesh mail" : undefined);
  const blockedToCy = await run({ mesh: { enabled: true, restrict: quiet } });

  return {
    pinned: {
      runId: pinned.runId,
      teams: [...pinned.rootResult.subResults.keys()],
      firstEventAt: pinned.events[0]?.timestamp
    },
    blocked: blocked.rootResult.terminationReason,
    aborted,
    mesh: meshed.mesh?.stats,
    meshRestricted: blockedToCy.mesh?.stats
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
