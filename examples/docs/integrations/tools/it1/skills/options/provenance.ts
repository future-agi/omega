// CapabilityPackActivationEvidence: a publisher's signed provenance attestation passes the
// provenance gate once you verify it with their key, an unsigned one never does, and
// `sourceVersionPinned` passes the pin gate for a pack read without a version.
import {
  createCapabilityPackInstallPlan,
  createCapabilityPackProvenanceAttestation,
  readCapabilityPackFromDirectory,
  verifyCapabilityPackProvenanceAttestation
} from "@omega/core";

const reviewed = {
  permissionDiffReviewed: true,
  memorySeedDiffReviewed: true,
  doctorPassed: true,
  evalPassed: true,
  rollbackRef: "skills@2026.09.0"
};

export async function main(root: string, publisherKey: string) {
  const pack = await readCapabilityPackFromDirectory({ root, sourceVersion: "2026.09.1" });
  const attestation = createCapabilityPackProvenanceAttestation(pack, {
    issuer: "acme-skills-ci", // (1)
    signingKey: publisherKey,
    keyId: "acme-2026"
  });

  for (const key of [publisherKey, "another-key"]) {
    const verification = verifyCapabilityPackProvenanceAttestation(pack, attestation, {
      signingKeys: { "acme-2026": key }, // (2)
      requireSignature: true
    });
    const plan = createCapabilityPackInstallPlan(pack, {
      ...reviewed,
      provenanceAttestation: attestation,
      provenanceAttestationVerification: verification // (3)
    });
    const issues = verification.issues.map((issue) => issue.code).join(", ") || "none";
    const which = key === publisherKey ? "publisher's key" : "another key";
    console.log(`${which}: ${plan.status} (issues: ${issues})`);
  }

  const unsigned = createCapabilityPackProvenanceAttestation(pack, { issuer: "acme-skills-ci" });
  const lenient = verifyCapabilityPackProvenanceAttestation(pack, unsigned, {
    signingKey: publisherKey // (4)
  });
  const lenientPlan = createCapabilityPackInstallPlan(pack, {
    ...reviewed,
    provenanceAttestation: unsigned,
    provenanceAttestationVerification: lenient
  });
  console.log(`unsigned: ok=${lenient.ok}, signatureVerified=${lenient.signatureVerified}, ` +
    `plan ${lenientPlan.status}`);

  const unversioned = await readCapabilityPackFromDirectory({ root });
  const pinned = createCapabilityPackInstallPlan(unversioned, {
    ...reviewed,
    provenanceVerified: true,
    sourceVersionPinned: true // (5)
  });
  console.log(`unversioned pack, sourceVersionPinned: ${pinned.status}`);
  return { attestation, unsigned, lenient, pinned };
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2] ?? ".", "demo-publisher-key");
