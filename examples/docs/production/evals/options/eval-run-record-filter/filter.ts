// EvalRunRecordInput and EvalRunRecordFilter: record runs of two suites by two agents, then list
// them by suite, suite version, agent and outcome. The agents run on the offline echo model, which
// repeats the question, so only a case that expects the order id passes.
import { InMemoryEvalRegistry, agent, createOmega, echoModel, evalSuite } from "@omega/core";

const triage = agent({ id: "triage", name: "Triage", instructions: "Route.", model: "echo" });
const billing = agent({ id: "billing", name: "Billing", instructions: "Bill.", model: "echo" });

export async function main() {
  const registry = new InMemoryEvalRegistry();
  const app = createOmega({ providers: [echoModel()], agents: [triage, billing] });
  const input = "Order A-100";
  const echoes = evalSuite({ name: "Echoes", cases: [{ input, expectedOutputContains: "A-100" }] });
  const ships = evalSuite({ name: "Ships", cases: [{ input, expectedOutputContains: "shipped" }] });
  const echoesV1 = await registry.saveSuite({ suite: echoes });

  const record = async (suite: typeof echoes, spec: typeof triage.spec, label: string) =>
    registry.recordRun({
      suite,
      ...(suite === echoes ? { suiteRecord: echoesV1 } : {}), // (1)
      agent: spec,
      result: await app.evaluate(suite, { agentId: spec.id }),
      label,
      metadata: { build: "2026.09.25" } // (2)
    });
  await record(echoes, triage.spec, "triage-echoes");
  await record(ships, triage.spec, "triage-ships");
  await record(echoes, billing.spec, "billing-echoes");
  await record(ships, billing.spec, "billing-ships");

  const labels = async (filter: Parameters<typeof registry.listRuns>[0]) =>
    (await registry.listRuns(filter)).map((run) => run.label);
  return {
    all: await registry.listRuns(),
    bySuite: await labels({ suiteId: "ships" }), // (3)
    byVersion: await labels({ suiteRecordId: echoesV1.id }),
    byAgent: await labels({ agentId: "billing", passed: false }), // (4)
    lastOne: await labels({ suiteId: "echoes", limit: 1 }), // (5)
    shorthand: await labels("Ships")
  };
}
