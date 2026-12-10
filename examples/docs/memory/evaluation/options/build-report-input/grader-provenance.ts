/**
 * `GraderProvenance`: every report names its grader, and the obligations depend on the kind.
 */
import {
  LONGMEMEVAL_OFFICIAL_JUDGE,
  LOCOMO_OFFICIAL_GRADER,
  assertGraderProvenance,
  type GraderProvenance
} from "@omega/memory/eval";

function check(grader: GraderProvenance): string {
  try {
    assertGraderProvenance(grader);
    return "ok";
  } catch (error) {
    return (error as Error).message.split(". ")[0]!;
  }
}

export async function main() {
  const results = {
    locomoPort: check(LOCOMO_OFFICIAL_GRADER), // (1)
    judge: check(LONGMEMEVAL_OFFICIAL_JUDGE("gpt-judge-model", 0, 3)), // (2)
    judgeWithoutRuns: check({
      kind: "llm-judge",
      name: "my judge",
      source: "prompt.txt",
      judgeModel: "m",
      judgeTemperature: 0
    }),
    portWithoutVersion: check({ kind: "official-port", name: "my port", source: "eval.py" }),
    substitute: check({ kind: "labelled-substitute", name: "my scorer", source: "mine.ts" }) // (3)
  };
  for (const [name, verdict] of Object.entries(results)) console.log(`${name}: ${verdict}`);
  return { results, locomo: LOCOMO_OFFICIAL_GRADER };
}

if (process.argv[1] === import.meta.filename) await main();
