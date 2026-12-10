// "Run an experiment", in code: `runExperiment` calls your evaluator on each version, so the
// evaluator can run the eval suite itself instead of reading a score from a file.
import { readFileSync } from "node:fs";
import {
  createOmega,
  createProviderFromModel,
  parseAgentSpec,
  parseEvalSuite,
  runExperiment,
  type ExperimentVariant
} from "@omega/core";

const read = (path: string) =>
  JSON.parse(readFileSync(new URL(`./project/${path}`, import.meta.url), "utf8"));

/** Score one version: run the eval suite against its spec. */
async function scoreVersion(variant: ExperimentVariant) {
  const spec = parseAgentSpec(read(String(variant.descriptor.spec)));
  const app = createOmega({ providers: [createProviderFromModel(spec.model)], agents: [spec] });
  const result = await app.evaluate(parseEvalSuite(read("omega.eval.json"))); // (1)
  const notes = `${result.passedCases}/${result.caseResults.length} cases passed`;
  return { variant, score: result.score, passed: result.passed, notes };
}

const version = (id: string): ExperimentVariant => ({
  id,
  descriptor: { spec: `specs/${id}.agent.json` }
});

export async function main() {
  const outcome = await runExperiment({
    goal: "Answer returns questions the way support needs",
    variants: [version("photo-rule"), version("short-policy")],
    baseline: version("current"),
    evaluator: scoreVersion, // (2)
    baselineMargin: 0.1
  });
  for (const result of outcome.variantResults ?? []) {
    console.log(`${result.variant.id}: ${result.score.toFixed(3)} (${result.notes})`);
  }
  console.log(`baseline: ${outcome.baselineScore?.toFixed(3)}`);
  const proposal = outcome.retainProposal; // (3)
  console.log(proposal === undefined
    ? "no proposal"
    : `propose ${proposal.winner.descriptor.spec}; roll back to ${proposal.rollbackRef}`);
  return outcome;
}

if (process.argv[1] === import.meta.filename) await main();
