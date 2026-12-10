// CapabilityPackInstallPolicy and CapabilityPackActivationEvidence: which gates an install needs,
// and the evidence that passes them.
import { createCapabilityPackInstallPlan, readCapabilityPackFromDirectory } from "@omega/core";

export async function main(root: string) {
  const pack = await readCapabilityPackFromDirectory({ root, sourceVersion: "2026.09.1" });

  const strict = createCapabilityPackInstallPlan(pack); // (1)
  const failed = strict.gates.filter((gate) => gate.required && !gate.passed);
  const names = failed.map((gate) => gate.name).join(", ");
  console.log(`default policy: ${strict.status} (${strict.activationMode}); failing: ${names}`);

  const reviewed = createCapabilityPackInstallPlan(
    pack,
    {
      provenanceVerified: true, // (2)
      permissionDiffReviewed: true,
      memorySeedDiffReviewed: true,
      doctorPassed: true,
      evalPassed: true,
      rollbackRef: "skills@2026.09.0" // (3)
    }
  );
  console.log(`with evidence: ${reviewed.status} (${reviewed.activationMode})`);

  const relaxed = createCapabilityPackInstallPlan(pack, { permissionDiffReviewed: true }, {
    requireProvenance: false, // (4)
    requireMemoryReview: false,
    requireDoctorPass: false,
    requireEvalPass: false,
    requireRollbackRef: false
  });
  console.log(`relaxed policy: ${relaxed.status}`);
  return { strict, reviewed, relaxed };
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2] ?? ".");
