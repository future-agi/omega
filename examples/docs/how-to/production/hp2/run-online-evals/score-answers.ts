// "Run online evals", variation "Score the answers too": run questions sampled from production as an
// eval suite on the release's own spec, and judge the release by what it answered.
// Run from the project directory, which holds sampled.eval.json.
import { readFileSync } from "node:fs";
import {
  createAgentOnlineEvalObservationsFromEvalSuiteResult,
  createOmega,
  createProviderFromModel,
  evaluateAgentReleaseOnlineEvalWindow,
  parseEvalSuite,
  type AgentReleaseRecord
} from "@omega/core";

export async function scoreAnswers(release: AgentReleaseRecord) {
  const sampled = parseEvalSuite(JSON.parse(readFileSync("sampled.eval.json", "utf8")));
  const app = createOmega({
    providers: [createProviderFromModel(release.agent.model)],
    agents: [release.agent] // (1)
  });
  const result = await app.evaluate(sampled);
  const observations = createAgentOnlineEvalObservationsFromEvalSuiteResult(release, result); // (2)
  return evaluateAgentReleaseOnlineEvalWindow(release, observations, {
    minObservations: 3,
    minPassRate: 0.9
  }); // (3)
}
