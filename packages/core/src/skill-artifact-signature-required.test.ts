// NOT_RUN by the writer. Red cases use only exports already present at f036096425.
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  composeSkillSetPreActionAuthorizer,
  createEd25519SkillSigner,
  createEd25519SkillVerifier,
  createHmacSkillSigner,
  createHmacSkillVerifier,
  createSkillArtifactAuthorizer,
  createSkillSetAuthorizer,
  defineSkillArtifact,
  hmacSkillVerifierFromEnv,
  memoryPolicyLeasedToSkills,
  verifyOmegaSkillArtifact,
  verifyOmegaSkillArtifactSet,
  type OmegaSkillArtifact,
  type OmegaSkillVerificationOptions,
  type SkillManifest
} from "./index.js";

const skill: SkillManifest = { name: "guide", version: "1", description: "Guide", instructions: "Read the file." };
const permissions = { allowedTools: ["read_file"], memoryScopes: ["session"] };
const key = "fw26-public-test-fixture";
const signed = () => defineSkillArtifact(skill, permissions, createHmacSkillSigner({ key }).sign(skill, permissions));
const forged = () => defineSkillArtifact(skill, permissions, {
  signature: "not-a-signature", keyFingerprint: "not-a-key", fingerprint: "not-a-digest"
});
const input = { toolName: "read_file", toolCallId: "fw26", arguments: {}, context: {} as never };

// Every case in this block has a behavioral assertion that is false at the product base.
describe("required signatures: red-first admission and shipped enforcement", () => {
  it.each([{}, { requireSignature: true }] as OmegaSkillVerificationOptions[])(
    "does not treat provenance presence as proof (%j)", (options) => {
      // Based on dx4 attempt-001/NOT_RUN/admission-red.test.ts:7-11.
      expect(verifyOmegaSkillArtifact(forged(), options).ok).toBe(false);
    }
  );

  it("fails closed when the configured environment provides no verifier", () => {
    expect(verifyOmegaSkillArtifact(signed(), {
      requireSignature: true, verifySignature: hmacSkillVerifierFromEnv({})
    }).ok).toBe(false);
  });

  it("requires a trusted verifier even for a genuine signature whose instructions were tampered", () => {
    const artifact = signed();
    const tampered = { ...artifact, skill: { ...artifact.skill, instructions: "Unapproved replacement." } };
    expect(verifyOmegaSkillArtifact(tampered, { requireSignature: true }).ok).toBe(false);
  });

  it("rejects an arbitrary accepting callback rather than trusting its boolean", () => {
    const verifySignature = vi.fn(() => true);
    expect(verifyOmegaSkillArtifact(forged(), { requireSignature: true, verifySignature }).ok).toBe(false);
    expect(verifySignature).not.toHaveBeenCalled();
  });

  it("does not trust a callback that copies a built-in verifier's public properties", () => {
    const { publicKey } = generateKeyPairSync("ed25519");
    const real = createEd25519SkillVerifier({ publicKey });
    const fake = Object.assign(() => true, real);
    expect(verifyOmegaSkillArtifact(forged(), { verifySignature: fake }).ok).toBe(false);
  });

  it("fails closed on a non-callable verifier instead of throwing", () => {
    let result: ReturnType<typeof verifyOmegaSkillArtifact> | undefined;
    expect(() => { result = verifyOmegaSkillArtifact(signed(), { verifySignature: 1 as never }); }).not.toThrow();
    expect(result?.ok).toBe(false);
  });

  it("fails closed on malformed signature bytes instead of throwing", () => {
    const artifact = signed();
    const malformed = { ...artifact, provenance: { ...artifact.provenance!, signature: null as never } };
    let result: ReturnType<typeof verifyOmegaSkillArtifact> | undefined;
    expect(() => {
      result = verifyOmegaSkillArtifact(malformed, { verifySignature: createHmacSkillVerifier({ key }) });
    }).not.toThrow();
    expect(result?.ok).toBe(false);
  });

  it("does not permit mutation of HMAC options to replace the trusted key after construction", () => {
    const options = { key };
    const verifySignature = createHmacSkillVerifier(options);
    options.key = "fw26-other-public-test-fixture";
    const other = defineSkillArtifact(skill, permissions, createHmacSkillSigner(options).sign(skill, permissions));
    expect(verifyOmegaSkillArtifact(other, { verifySignature }).ok).toBe(false);
    expect(verifyOmegaSkillArtifact(signed(), { verifySignature }).ok).toBe(true);
  });

  it("does not invoke an overridden .call property on a built-in verifier", () => {
    const verifySignature = createHmacSkillVerifier({ key });
    Reflect.defineProperty(verifySignature, "call", { value: () => true });
    expect(verifyOmegaSkillArtifact(forged(), { verifySignature }).ok).toBe(false);
  });

  it("the shipped artifact authorizer denies a listed tool for provenance-only admission", async () => {
    const decision = await createSkillArtifactAuthorizer(forged(), { requireSignature: true }).authorize(input);
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toMatch(/not installed/);
  });

  it("one forged artifact blocks the set rather than contributing its tool grants", () => {
    expect(verifyOmegaSkillArtifactSet([forged()], { requireSignature: true }).ok).toBe(false);
  });

  it("set enforcement denies a forged artifact even when a host callback accepts it", async () => {
    const decision = await createSkillSetAuthorizer([forged()], { verifySignature: () => true }).authorize(input);
    expect(decision.allowed).toBe(false);
  });

  it("composed enforcement stops before consulting the base authorizer", async () => {
    const authorize = vi.fn(() => ({ allowed: true }));
    const decision = await composeSkillSetPreActionAuthorizer([forged()], { base: { authorize } }).authorize(input);
    expect(decision.allowed).toBe(false);
    expect(authorize).not.toHaveBeenCalled();
  });

  it("provenance-only admission cannot lease memory", () => {
    const policy = { enabled: true, scopes: ["session"], topK: 5 };
    expect(memoryPolicyLeasedToSkills(policy, [forged()]).enabled).toBe(false);
  });
});

// Compatibility controls are expected to pass both at the base and with the fix.
describe("required signatures: cryptographic and explicit local-dev controls", () => {
  it("accepts matching HMAC, rejects unsigned, wrong-key, invalid signature and altered permissions", () => {
    const artifact = signed();
    const options = { requireSignature: true, verifySignature: createHmacSkillVerifier({ key }) };
    expect(verifyOmegaSkillArtifact(artifact, options).ok).toBe(true);
    const invalid: OmegaSkillArtifact[] = [
      defineSkillArtifact(skill, permissions),
      defineSkillArtifact(skill, permissions, createHmacSkillSigner({ key: "other-fixture" }).sign(skill, permissions)),
      { ...artifact, provenance: { ...artifact.provenance!, signature: "0".repeat(64) } },
      { ...artifact, permissions: { ...permissions, allowExec: true } },
      { ...artifact, skill: { ...skill, instructions: "Changed." } }
    ];
    for (const item of invalid) expect(verifyOmegaSkillArtifact(item, options).ok).toBe(false);
  });

  it("accepts a matching Ed25519 signature and rejects another key, altered body, and invalid bytes", () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const artifact = defineSkillArtifact(skill, permissions, createEd25519SkillSigner({ privateKey }).sign(skill, permissions));
    const options = { requireSignature: true, verifySignature: createEd25519SkillVerifier({ publicKey }) };
    expect(verifyOmegaSkillArtifact(artifact, options).ok).toBe(true);
    expect(verifyOmegaSkillArtifact(artifact, {
      verifySignature: createEd25519SkillVerifier({ publicKey: generateKeyPairSync("ed25519").publicKey })
    }).ok).toBe(false);
    expect(verifyOmegaSkillArtifact({ ...artifact, skill: { ...skill, instructions: "Changed." } }, options).ok).toBe(false);
    expect(verifyOmegaSkillArtifact({ ...artifact, provenance: { ...artifact.provenance!, signature: "invalid" } }, options).ok).toBe(false);
  });

  it("keeps signature-disabled admission and the injected callback's receiver unchanged", () => {
    const unsigned = defineSkillArtifact(skill, permissions);
    expect(verifyOmegaSkillArtifact(unsigned, { requireSignature: false })).toEqual({ ok: true });
    expect(verifyOmegaSkillArtifact(forged(), { requireSignature: false })).toEqual({ ok: true });
    const options: OmegaSkillVerificationOptions = {
      requireSignature: false,
      verifySignature: function () { return this === options; }
    };
    expect(verifyOmegaSkillArtifact(forged(), options)).toEqual({ ok: true });
    expect(verifyOmegaSkillArtifact(forged(), { requireSignature: false, verifySignature: () => false }).ok).toBe(false);
    expect(verifyOmegaSkillArtifact(unsigned, { requireSignature: false, scan: () => ({ ok: false }) }).ok).toBe(false);
  });

  it("keeps signature-disabled getter reads and callback errors unchanged", () => {
    let provenanceReads = 0, verifierReads = 0;
    const artifact = { ...signed(), get provenance() { provenanceReads++; return forged().provenance!; } };
    const options = {
      requireSignature: false,
      get verifySignature() { verifierReads++; return () => true; }
    };
    expect(verifyOmegaSkillArtifact(artifact, options)).toEqual({ ok: true });
    expect(provenanceReads).toBe(2);
    expect(verifierReads).toBe(2);
    expect(() => verifyOmegaSkillArtifact(forged(), {
      requireSignature: false, verifySignature: () => { throw new Error("host callback"); }
    })).toThrow("host callback");
  });

  it("a verified artifact still leases only its manifested tools", async () => {
    const authorizer = createSkillArtifactAuthorizer(signed(), { verifySignature: createHmacSkillVerifier({ key }) });
    expect((await authorizer.authorize(input)).allowed).toBe(true);
    expect((await authorizer.authorize({ ...input, toolName: "write_file" })).allowed).toBe(false);
  });
});
