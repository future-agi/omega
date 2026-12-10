// OmegaTraceTrendLearningOptions: group failures that repeat across traces (`minOccurrences`,
// `maxGroups`, `generatedAt`), then capture one learning item per group.
import { supportApp } from "../OmegaTraceLearningOptions/support-app.ts";

export async function main() {
  const { app, traceIds } = await supportApp();
  const cases = {
    "defaults": {},
    "minOccurrences: 4": { minOccurrences: 4 }, // (1)
    "includePassedCases": { includePassedCases: true },
    "maxGroups: 1": { maxGroups: 1 } // (2)
  };
  const lines: string[] = [];
  for (const [label, options] of Object.entries(cases)) {
    const capture = await app.learnFromTraceTrend({ traceIds }, options); // (3)
    const groups = capture.traceLearningTrend?.groups ?? [];
    const found = groups.map((group) => `${group.key} x${group.occurrences} ${group.severity}`);
    const summary = `${found.join(", ") || "no groups"}; ${capture.items.length} items`;
    lines.push(`${label.padEnd(20)}${summary}`);
  }
  const dated = await app.learnFromTraceTrend(
    { traceIds },
    { generatedAt: "2026-09-25T06:00:00.000Z" }
  );
  lines.push(`generatedAt         ${dated.traceLearningTrend?.generatedAt}`);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
