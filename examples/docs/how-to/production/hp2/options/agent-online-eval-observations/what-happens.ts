// What each option of createAgentOnlineEvalObservationsFromEvalSuiteResult does, and what the window's
// evaluatedAt changes: one eval suite result on the built-in echo model, turned into observations under
// each setting. The script prints the first observation's source, tags, time and metadata keys.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import {
  createAgentOnlineEvalObservationsFromEvalSuiteResult,
  createAgentReleaseRecord,
  createOmega,
  echoModel,
  evaluateAgentReleaseOnlineEvalWindow,
  parseAgentSpec,
  parseEvalSuite,
  type AgentOnlineEvalObservationsFromEvalSuiteResultOptions
} from "@omega/core";

const agent = parseAgentSpec({ id: "order-desk", name: "Order desk", instructions: "Answer.", model: "echo" });
const release = createAgentReleaseRecord({ agent, environment: "staging" });
const suite = parseEvalSuite({
  id: "sampled-questions",
  cases: [{
    id: "a-100", input: "Where is order A-100?", tags: ["orders"],
    judges: [{ id: "names-the-order", kind: "output.contains", params: { text: "A-100" } }]
  }]
});

export const CASES: readonly (readonly [string, AgentOnlineEvalObservationsFromEvalSuiteResultOptions])[] = [
  ["no options", {}],
  ["observedAt", { observedAt: "2026-09-25T11:50:00.000Z" }],
  ["tags: [sampled]", { tags: ["sampled"] }],
  ["source: manual", { source: "manual" }],
  ["metadata", { metadata: { batch: "2026-09-25" } }]
];

export async function main() {
  const result = await createOmega({ providers: [echoModel()], agents: [agent] }).evaluate(suite);
  const lines: string[] = [];
  for (const [label, options] of CASES) {
    const before = Date.now();
    const [observation] = createAgentOnlineEvalObservationsFromEvalSuiteResult(release, result, options);
    const stamped = Date.parse(observation!.observedAt) >= before ? "the time of the call" : observation!.observedAt;
    lines.push(
      label,
      `  source ${observation!.source}, tags ${JSON.stringify(observation!.tags)}, observed ${stamped}`,
      `  metadata keys: ${Object.keys(observation!.metadata ?? {}).join(", ")}`
    );
  }
  // The window measures freshness back from evaluatedAt: the same observation, ten minutes old.
  const observations = createAgentOnlineEvalObservationsFromEvalSuiteResult(release, result, {
    observedAt: "2026-09-25T11:50:00.000Z"
  });
  for (const evaluatedAt of ["2026-09-25T12:00:00.000Z", "2026-09-25T13:00:00.000Z"]) {
    const window = evaluateAgentReleaseOnlineEvalWindow(release, observations, {
      maxObservationAgeMs: 30 * 60 * 1000
    }, { evaluatedAt });
    lines.push(`evaluatedAt ${evaluatedAt}, maxObservationAgeMs 30 minutes`,
      `  ${window.status}: ${window.evaluatedObservations} fresh, ${window.staleObservations} stale`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
