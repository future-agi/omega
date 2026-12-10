// SimulationScenarioRecordCreateInput and SimulationScenarioRecordFilter: an eval registry keeps
// versions of a simulation scenario, and lists them by id, tag and count.
import { InMemoryEvalRegistry, simulationScenario } from "@omega/core";

const complaint = { input: "I was charged twice.", expectedOutputContains: "refund" };
const followUp = { input: "How long does it take?", expectedOutputContains: "days" };

export async function main() {
  const registry = new InMemoryEvalRegistry();
  const oneTurn = simulationScenario({ name: "Charged twice", turns: [complaint] }); // (1)
  const twoTurns = simulationScenario({ name: "Charged twice", turns: [complaint, followUp] });

  const v1 = await registry.saveSimulationScenario({
    scenario: oneTurn,
    authorId: "qa", // (2)
    tags: ["billing", "smoke"],
    metadata: { persona: "frustrated-customer" }
  });
  const unchanged = await registry.saveSimulationScenario({ scenario: oneTurn }); // (3)
  const v2 = await registry.saveSimulationScenario({ scenario: twoTurns, tags: ["billing"] });
  const v3 = await registry.saveSimulationScenario({ scenario: twoTurns, forceNewVersion: true });
  const eu = await registry.saveSimulationScenario({
    scenario: twoTurns,
    scenarioId: "Charged Twice (EU)", // (4)
    previousVersionId: v2.id // (5)
  });

  return {
    v1, unchanged, v2, v3, eu,
    latest: await registry.latestSimulationScenario("charged-twice"),
    smoke: await registry.listSimulationScenarios({ tag: "smoke" }),
    billing: await registry.listSimulationScenarios({ tags: ["billing"], limit: 1 }), // (6)
    shorthand: await registry.listSimulationScenarios("charged-twice-eu")
  };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
