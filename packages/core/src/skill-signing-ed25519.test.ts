import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createEd25519SkillSigner,
  createEd25519SkillVerifier,
  createHmacSkillSigner,
  createHmacSkillVerifier,
  defineSkillArtifact,
  permissionManifestFromSkill,
  verifyOmegaSkillArtifact,
  type SkillManifest
} from "./index.js";

// Ed25519 signing: the publisher keeps the private key, and anyone holding only the public key can
// verify, so verifying a skill no longer means being able to sign one (HMAC's shared secret).

const skill: SkillManifest = {
  name: "formatter",
  version: "1.0.0",
  description: "Formats source files.",
  tools: [{ name: "format_file", description: "Format a file.", inputSchema: { type: "object" } }]
};
const permissions = permissionManifestFromSkill(skill);

function keyPair() {
  return generateKeyPairSync("ed25519");
}

describe("Ed25519 skill signing", () => {
  it("signs with the private key and verifies with the public key alone", () => {
    const { privateKey, publicKey } = keyPair();
    const provenance = createEd25519SkillSigner({ privateKey }).sign(skill, permissions);
    expect(provenance.algorithm).toBe("ed25519");
    const artifact = defineSkillArtifact(skill, permissions, provenance);
    const verifySignature = createEd25519SkillVerifier({ publicKey: publicKey.export({ type: "spki", format: "pem" }).toString() });
    expect(verifyOmegaSkillArtifact(artifact, { verifySignature })).toEqual({ ok: true });
  });

  it("accepts PEM strings for both keys, and names the key by a fingerprint of the public key", () => {
    const { privateKey, publicKey } = keyPair();
    const privatePem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const signer = createEd25519SkillSigner({ privateKey: privatePem });
    const verifier = createEd25519SkillVerifier({ publicKey: publicPem });
    expect(signer.keyFingerprint).toBe(verifier.keyFingerprint);
    expect(signer.keyFingerprint).toMatch(/^[0-9a-f]{32}$/);
    const artifact = defineSkillArtifact(skill, permissions, signer.sign(skill, permissions));
    expect(verifyOmegaSkillArtifact(artifact, { verifySignature: verifier })).toEqual({ ok: true });
  });

  it("blocks content changed after signing, another key, and a forged signature", () => {
    const { privateKey, publicKey } = keyPair();
    const provenance = createEd25519SkillSigner({ privateKey }).sign(skill, permissions);
    const verifySignature = createEd25519SkillVerifier({ publicKey });

    const widened = defineSkillArtifact(skill, { ...permissions, allowedTools: [...permissions.allowedTools, "shell"] }, provenance);
    expect(verifyOmegaSkillArtifact(widened, { verifySignature }).ok).toBe(false);

    const other = createEd25519SkillVerifier({ publicKey: keyPair().publicKey });
    expect(verifyOmegaSkillArtifact(defineSkillArtifact(skill, permissions, provenance), { verifySignature: other }).ok).toBe(false);

    const forged = { ...provenance, signature: Buffer.alloc(64, 7).toString("base64") };
    expect(verifyOmegaSkillArtifact(defineSkillArtifact(skill, permissions, forged), { verifySignature }).ok).toBe(false);
  });

  it("never accepts the other algorithm: an HMAC signature fails Ed25519 and the reverse", () => {
    const { privateKey, publicKey } = keyPair();
    const hmacSigned = defineSkillArtifact(skill, permissions, createHmacSkillSigner({ key: "k" }).sign(skill, permissions));
    expect(verifyOmegaSkillArtifact(hmacSigned, { verifySignature: createEd25519SkillVerifier({ publicKey }) }).ok).toBe(false);
    const edSigned = defineSkillArtifact(skill, permissions, createEd25519SkillSigner({ privateKey }).sign(skill, permissions));
    expect(verifyOmegaSkillArtifact(edSigned, { verifySignature: createHmacSkillVerifier({ key: "k" }) }).ok).toBe(false);
  });

  it("refuses a key that is not Ed25519", () => {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    expect(() => createEd25519SkillSigner({ privateKey })).toThrow(/Ed25519/);
    expect(() => createEd25519SkillVerifier({ publicKey })).toThrow(/Ed25519/);
  });
});
