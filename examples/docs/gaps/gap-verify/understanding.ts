// Verification options, understanding and plan coverage: what each prompt option adds, how tolerant
// the parser is, and how the plan matcher's overlap threshold changes coverage.
import {
  alignPlan,
  buildUnderstandingPrompt,
  createKeywordOverlapMatcher,
  parseUnderstanding
} from "@omega/core";

export const TASK = "Export users.csv sorted by signup date, with emails lowercased.";

export async function main() {
  const lines: string[] = [];
  const has = (messages: { content: string }[], text: string) =>
    messages[1]!.content.includes(text);
  const plain = buildUnderstandingPrompt(TASK, { metaDoubt: false }); // (1)
  const full = buildUnderstandingPrompt(TASK, {
    observed: "users.csv: id,Email,signup (dates like 03/04/2024)",
    prior: "Sorted by id. The check failed: rows out of date order."
  });
  lines.push(`meta-doubt: ${has(plain, "META-DOUBT")} -> ${has(full, "META-DOUBT")}; ` +
    `observed ${has(full, "OBSERVED ENVIRONMENT")}; ` +
    `prior ${has(full, "YOUR PRIOR UNDERSTANDING")}`);

  const fromJson =
    parseUnderstanding('Sure. {"Requirements": ["sort by signup"], "edge cases": ["ties"]}');
  const fromText = parseUnderstanding( // (2)
    "1. REQUIREMENTS\n- sort by signup date\n- lowercase emails\n" +
    "ASSUMPTIONS TO TEST\n- dates are US");
  const { requirements: found, edgeCases } = fromJson;
  const counts = `${found.length} requirement, ${edgeCases.length} edge case`;
  lines.push(`parsed JSON: ${counts}`);
  lines.push(`parsed text: ${fromText.requirements.join("; ")}`);

  const requirements = ["sort rows by signup date", "lowercase every email address"];
  const planSteps = ["Sort the rows by the signup column", "Lowercase emails"];
  for (const minOverlap of [0.5, 0.25]) { // (3)
    const match = createKeywordOverlapMatcher({ minOverlap });
    const plan = alignPlan({ requirements, planSteps, match });
    const gaps = plan.gaps.join("; ") || "none";
    lines.push(`overlap ${minOverlap}: coverage ${plan.coverageRatio}, gaps ${gaps}`);
  }
  const verbFirst = (requirement: string, step: string) => // (4)
    requirement.toLowerCase().includes(step.split(" ")[0]!.toLowerCase());
  const own = alignPlan({ requirements, planSteps, match: verbFirst });
  lines.push(`own matcher: coverage ${own.coverageRatio}`);
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
