// Trace the lineage: two loops promote shipping candidates a week apart, the second trained on top
// of the first. The genealogy marks the second as the head and the first as superseded; the
// retention report counts what was learned and what a later replay found forgotten.
import {
  buildLearningGenealogy,
  computeLifelongRetention,
  createOmegaSelfLearningLoopEchoEvaluator,
  runOmegaSelfLearningLoop
} from "@omega/core";
import { failedCase } from "./smallest.ts";

const week = (at: string, baseModel: string, cases: [string, string][]) =>
  runOmegaSelfLearningLoop({
    experiences: cases.map(([question, expected]) => failedCase(question, expected)),
    baseModel,
    policy: { minRowsPerCapability: 5, minTotalRows: 5 },
    holdoutRatio: 0.4,
    deps: { evaluate: createOmegaSelfLearningLoopEchoEvaluator(baseModel) },
    rowOptions: { createdAt: at },
    at
  });

export async function main() {
  const first = await week("2026-09-20T09:00:00.000Z", "gpt-4o-mini", [
    ["How fast is standard shipping?", "2 business days"], ["Do you ship abroad?", "EU only"],
    ["Do you ship on weekends?", "no"], ["Can I track my parcel?", "tracking link"],
    ["Is shipping free?", "over 50 dollars"]
  ]);
  const second = await week("2026-09-27T09:00:00.000Z", first.candidateModelId!, [ // (1)
    ["Can I change my address?", "before dispatch"], ["Do you ship to PO boxes?", "yes"],
    ["What if my parcel is lost?", "we resend it"], ["Who is the courier?", "DHL"],
    ["Can I pick a delivery day?", "at checkout"]
  ]);

  const genealogy = buildLearningGenealogy({ receipts: [first, second] }); // (2)
  const day = (id?: string) => genealogy.nodes.find((n) => n.nodeId === id)?.at.slice(0, 10);
  for (const node of genealogy.nodes) {
    console.log(`${node.at.slice(0, 10)} ${node.capability} ${node.outcome}` +
      (node.isHead ? ", head" : "") +
      (node.supersedes !== undefined ? `, supersedes ${day(node.supersedes)}` : "") +
      (node.supersededBy !== undefined ? `, superseded by ${day(node.supersededBy)}` : ""));
  }
  const retention = computeLifelongRetention({ receipts: [first, second] }); // (3)
  console.log(`retention: ${retention.totalLearnedCompetencies} learned, ` +
    `${retention.forgettingCount} forgotten, score ${retention.retentionScore}`);
  return { first, second, genealogy, retention };
}

if (process.argv[1] === import.meta.filename) await main();
