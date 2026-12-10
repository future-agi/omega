// Schema versions in code: plan what loading a saved spec would take, refuse to load it until
// every gate the plan names has evidence, stamp it with the current version, and refuse a spec
// written for a newer runtime whatever evidence is offered.
import { readFile } from "node:fs/promises";
import {
  OMEGA_SCHEMA_VERSION,
  evaluateOmegaSchemaMigrationReadiness,
  planOmegaSchemaMigration,
  stampOmegaSchemaVersion,
  type JsonObject
} from "@omega/core";

export async function main(file = "examples/docs/gaps/gap-os/portable/legacy-agent.json") {
  const spec = JSON.parse(await readFile(file, "utf8")) as JsonObject;
  const plan = planOmegaSchemaMigration({ artifactKind: "agent_spec", document: spec }); // (1)
  const gates = plan.requiredGates.map((gate) => gate.id);
  console.log(`saved spec: ${plan.status}, gates ${gates.join(", ")}`);

  const withoutEvidence = evaluateOmegaSchemaMigrationReadiness(plan);
  const withEvidence = evaluateOmegaSchemaMigrationReadiness(plan, {
    approvedGateIds: gates, // (2)
    evidenceRefs: ["ci://replay/support-bot/481"],
    approvedBy: "release-bot"
  });
  console.log(`readiness: ${withoutEvidence.status} -> ${withEvidence.status}`);
  console.log(`  ${withEvidence.message}`);

  const stamped = stampOmegaSchemaVersion(spec, { artifactKind: "agent_spec" }); // (3)
  const replanned = planOmegaSchemaMigration({ artifactKind: "agent_spec", document: stamped });
  console.log(`stamped ${OMEGA_SCHEMA_VERSION}: ${replanned.status}`);

  const future = stampOmegaSchemaVersion(spec, { version: "2027-01-01" });
  const blocked = planOmegaSchemaMigration({ artifactKind: "agent_spec", document: future }); // (4)
  const forced = evaluateOmegaSchemaMigrationReadiness(blocked, {
    approvedGateIds: ["runtime_upgrade"]
  });
  console.log(`written for 2027-01-01: ${blocked.status}, even with evidence: ${forced.status}`);
  return { plan, withoutEvidence, withEvidence, stamped, blocked, forced };
}

if (process.argv[1] === import.meta.filename) await main();
