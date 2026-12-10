// OmegaSkillPermissionManifest and OmegaSkillVerificationOptions: sign a skill with the tools it
// may call, verify it before install, and enforce the list at run time.
import {
  createHmacSkillSigner,
  createHmacSkillVerifier,
  createSecretPatternSkillScan,
  createSkillArtifactAuthorizer,
  defineSkillArtifact,
  permissionManifestFromSkill,
  verifyOmegaSkillArtifact,
  type OmegaSkillPermissionManifest
} from "@omega/core";
import { refunds } from "./skill-manifest.ts";

export function main(key: string) {
  const permissions: OmegaSkillPermissionManifest = {
    ...permissionManifestFromSkill(refunds), // (1)
    allowExec: false,
    allowNetwork: false,
    memoryScopes: ["agent"]
  };
  const signer = createHmacSkillSigner({ key, keyFingerprint: "support-2026" }); // (2)
  const artifact = defineSkillArtifact(refunds, permissions, signer.sign(refunds, permissions));

  const options = {
    requireSignature: true, // (3)
    verifySignature: createHmacSkillVerifier({ key }),
    scan: createSecretPatternSkillScan() // (4)
  };
  const tampered = { ...artifact, permissions: { ...permissions, allowedTools: ["refund_order"] } };
  const unsigned = defineSkillArtifact(refunds, permissions);

  const authorizer = createSkillArtifactAuthorizer(artifact, options); // (5)
  const refused = createSkillArtifactAuthorizer(tampered, options); // (6)
  return {
    signed: verifyOmegaSkillArtifact(artifact, options),
    tampered: verifyOmegaSkillArtifact(tampered, options),
    unsigned: verifyOmegaSkillArtifact(unsigned, options),
    artifact,
    authorizer,
    refused
  };
}

if (process.argv[1] === import.meta.filename) console.log(main(process.env.OMEGA_SKILL_SIGNING_KEY ?? ""));
