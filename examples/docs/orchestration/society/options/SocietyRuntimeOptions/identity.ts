// SocietyRuntimeOptions: clock, nowIso and idGen, and the policy argument of runSociety (societyId,
// tenantId, quorum). A run with no societyId, an injected clock and a counter for ids.
import { runSociety } from "@omega/core";
import { base, CANDIDATES, GOAL } from "../crew.ts";

export async function main() {
  let tick = 0;
  let serial = 0;
  const result = await runSociety(GOAL, CANDIDATES, {}, { // (1)
    ...base(),
    clock: () => Date.parse("2026-09-25T09:00:00.000Z") + 1_000 * tick++, // (2)
    idGen: () => `id-${++serial}` // (3)
  });
  const formed = result.trace.events.find((event) => event.kind === "agent.society.formed");

  const labelled = await runSociety(GOAL, CANDIDATES, { societyId: "sqlite-desk", quorum: 1 }, {
    ...base(),
    nowIso: () => "2026-09-25T00:00:00.000Z" // (4)
  });
  const labelledFormed = labelled.trace.events.find((e) => e.kind === "agent.society.formed");
  const quorumOf = (event: typeof formed) =>
    (event as { society?: { policy?: { quorum?: number } } }).society?.policy?.quorum;

  return {
    generated: {
      societyId: result.societyId,
      traceId: result.trace.id,
      formedAt: formed?.timestamp,
      quorum: quorumOf(formed)
    },
    labelled: {
      societyId: labelled.societyId,
      formedAt: labelledFormed?.timestamp,
      quorum: quorumOf(labelledFormed)
    }
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
