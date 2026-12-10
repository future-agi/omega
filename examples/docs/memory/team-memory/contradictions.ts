// Two approved rules disagree. The queue writes the conflict up for a person, the person decides
// that the rule changed and from when, and both rules stay stored with the decision as a link.
import { setTimeout as later } from "node:timers/promises";
import {
  InMemoryMemoryStore,
  applyMemoryContradictionResolution,
  buildMemoryContradictionQueue,
  formatContradictionBrief,
  memoryRecordsAsOfResolutions,
  resolveMemoryContradiction
} from "@omega/memory";

export async function main() {
  const knowledge = new InMemoryMemoryStore();
  const org = { scope: "org" as const, orgId: "acme", tags: ["institutional"], importance: 0.95 };
  const rule = (content: string) => knowledge.put({ ...org, content });
  await rule("Vendor invoices above 10,000 USD need a second approver.");
  await later(5); // (1)
  await rule("Vendor invoices above 50,000 USD need a second approver.");

  const [brief] = buildMemoryContradictionQueue(await knowledge.list("org")); // (2)
  if (brief === undefined) throw new Error("expected one contradiction");
  const forReviewer = formatContradictionBrief(brief); // (3)
  console.log(`basis ${brief.basis}, overlap ${brief.overlap}`);
  console.log(`machine can decide: ${brief.machineCanDecide}`);
  console.log(`differs: [${brief.onlyInOlder}] vs [${brief.onlyInNewer}]`);

  const result = resolveMemoryContradiction({
    brief,
    reviewer: { kind: "human", id: "dana@acme" }, // (4)
    resolution: "newer_supersedes_older",
    validFrom: "2026-07-01T00:00:00.000Z", // (5)
    note: "The threshold was raised at the July board meeting.",
  authenticatedCaller: { id: "dana@acme" } });
  const applied = await applyMemoryContradictionResolution(knowledge, result); // (6)

  const asOf = async (at: string) =>
    memoryRecordsAsOfResolutions(await knowledge.list("org"), await knowledge.listLinks(), at)
      .map((record) => record.content);
  console.log(`links written: ${applied.applied.length}`);
  console.log(`believed on 2026-06-01: ${await asOf("2026-06-01T00:00:00.000Z")}`);
  console.log(`believed on 2026-08-01: ${await asOf("2026-08-01T00:00:00.000Z")}`);
  return { brief, forReviewer, result, stored: (await knowledge.list("org")).length };
}

if (process.argv[1] === import.meta.filename) await main();
