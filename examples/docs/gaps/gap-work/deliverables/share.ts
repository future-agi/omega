// Share a deliverable so anyone who holds its id can check it offline: the receipt carries the spec,
// its content address, and an attestation that names the previous share and is signed with a secret.
import {
  OMEGA_ARTIFACT_ATTESTATION_GENESIS,
  buildArtifactShareAttestation,
  buildArtifactShareReceipt,
  computeDeliverableId,
  verifyArtifactShareReceipt,
  type ArtifactSharePayload
} from "@omega/core";

const SECRET = "replace-with-a-long-random-secret";

export async function main() {
  const spec = { version: "omega-doc-spec/v1", title: "Launch checklist", blocks: [] };
  const artifact: ArtifactSharePayload = {
    id: computeDeliverableId("doc", spec), // (1)
    kind: "doc",
    title: spec.title,
    spec
  };

  const share = (sequence: number, previousHash: string, sharedAt: string) =>
    buildArtifactShareAttestation({
      shareId: `share-${sequence + 1}`, artifactId: artifact.id, kind: "doc", title: artifact.title,
      sharedAt, expiresAt: "2026-12-31T00:00:00.000Z", sequence, previousHash, secret: SECRET // (2)
    });
  const first = share(0, OMEGA_ARTIFACT_ATTESTATION_GENESIS, "2026-09-27T09:00:00.000Z");
  const second = share(1, first.hash, "2026-09-28T09:00:00.000Z"); // (3)
  const linked = second.previousHash === first.hash;
  console.log(`chain: ${linked ? "second share links to the first" : "broken"}`);

  const receipt = buildArtifactShareReceipt({
    artifact, attestation: second, sharedAt: second.sharedAt, expiresAt: second.expiresAt
  });
  const onDisk = JSON.stringify(receipt); // (4)

  const offline = verifyArtifactShareReceipt(JSON.parse(onDisk));
  const signed = verifyArtifactShareReceipt(JSON.parse(onDisk), { secret: SECRET });
  const wrongKey = verifyArtifactShareReceipt(JSON.parse(onDisk), { secret: "not-the-secret" });
  const forged = JSON.parse(onDisk);
  forged.attestation.sharedAt = "2026-01-01T00:00:00.000Z";
  const forgedCheck = verifyArtifactShareReceipt(forged);

  console.log(`offline check:        ok=${offline.ok}`);
  console.log(`with the secret:      ok=${signed.ok}, signature ${signed.signatureVerified}`);
  console.log(`with the wrong key:   ${wrongKey.violations.map((v) => v.code)}`);
  console.log(`edited share date:    ${forgedCheck.violations.map((v) => v.code)}`);
  return { first, second, receipt, offline, signed, wrongKey, forgedCheck };
}

if (process.argv[1] === import.meta.filename) await main();
