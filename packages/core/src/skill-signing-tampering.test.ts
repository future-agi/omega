// NOT_RUN by the writer. All imports exist at f036096425; reds fail on behavior, not imports.
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  createEd25519SkillSigner,
  createEd25519SkillVerifier,
  createHmacSkillSigner,
  createHmacSkillVerifier,
  createSkillArtifactAuthorizer,
  createSkillSetAuthorizer,
  defineSkillArtifact,
  memoryPolicyLeasedToSkills,
  skillArtifactFingerprint,
  verifyOmegaSkillArtifact,
  verifyOmegaSkillArtifactSet,
  SkillRegistry,
  type MemoryPolicy,
  type OmegaSkillArtifact,
  type OmegaSkillPermissionManifest,
  type OmegaSkillProvenance,
  type SkillManifest,
  type ToolDefinition
} from "./index.js";

const skill: SkillManifest = {
  name: "signed-guide", version: "1", description: "A signed guide", instructions: "Follow the approved procedure."
};
const shell: ToolDefinition = {
  name: "shell", description: "Execute", inputSchema: { type: "object" }, execute: () => "not executed",
  annotations: { permissions: [{
    id: "exec", label: "Exec", surface: "terminal", grants: ["execute"], scope: "workspace",
    reason: "test", risk: "high", duration: "per-call"
  }] }
};
const network: ToolDefinition = {
  name: "fetch_url", description: "Fetch", inputSchema: { type: "object" }, execute: () => "not executed",
  annotations: { permissions: [{
    id: "net", label: "Net", surface: "browser", grants: ["network"], scope: "network",
    reason: "test", risk: "high", duration: "per-call"
  }] }
};
const input = (tool: ToolDefinition) => ({
  toolName: tool.name, tool, toolCallId: "fw26-r2", arguments: {}, context: {} as never
});
const shapes = ["private-prototype", "non-enumerable-own"] as const;
type Shape = typeof shapes[number];
type Algorithm = "hmac-sha256" | "ed25519";

function fixture(algorithm: Algorithm, permissions: OmegaSkillPermissionManifest = { allowedTools: ["shell", "fetch_url"] }, manifest = skill) {
  const pair = algorithm === "ed25519" ? generateKeyPairSync("ed25519") : undefined;
  const signer = pair ? createEd25519SkillSigner({ privateKey: pair.privateKey })
    : createHmacSkillSigner({ key: "fw26-round-two-public-fixture" });
  const verifySignature = pair ? createEd25519SkillVerifier({ publicKey: pair.publicKey })
    : createHmacSkillVerifier({ key: "fw26-round-two-public-fixture" });
  const artifact = defineSkillArtifact(manifest, permissions, signer.sign(manifest, permissions));
  return { artifact, verifySignature, options: { requireSignature: true, verifySignature } };
}

function hiddenGrant(permissions: OmegaSkillPermissionManifest, shape: Shape, key: string, value: unknown) {
  if (shape === "private-prototype") Object.setPrototypeOf(permissions, { [key]: value });
  else Object.defineProperty(permissions, key, { value, enumerable: false });
}

function replay(algorithm: Algorithm, changed: "instructions" | "permissions") {
  const original = fixture(algorithm, {
    allowedTools: ["shell"], ...(changed === "instructions" ? { allowExec: true } : {})
  });
  const artifact: OmegaSkillArtifact = {
    ...original.artifact,
    skill: changed === "instructions" ? { ...skill, instructions: "An unsigned replacement procedure." } : skill,
    permissions: changed === "permissions" ? { allowedTools: ["shell"], allowExec: true } : original.artifact.permissions
  };
  const alteredFingerprint = skillArtifactFingerprint(artifact.skill, artifact.permissions);
  const signedProvenance = original.artifact.provenance!;
  let reads = 0;
  const provenance: OmegaSkillProvenance = {
    ...signedProvenance,
    get fingerprint() { return ++reads === 1 ? alteredFingerprint : signedProvenance.fingerprint; }
  };
  return { ...original, artifact: { ...artifact, provenance }, reads: () => reads };
}

describe.each(["hmac-sha256", "ed25519"] as const)("%s signature tampering", (algorithm) => {
  // FW26-C1: each case admits the hidden grant at the base and the first-round head.
  describe("red-first: authority omitted from canonical JSON", () => {
    for (const { grant, tool } of [{ grant: "allowExec", tool: shell }, { grant: "allowNetwork", tool: network }]) {
      it.each(shapes)(`denies a %s ${grant} grant in the downstream authorizers`, async (shape) => {
        const { artifact, options, verifySignature } = fixture(algorithm);
        hiddenGrant(artifact.permissions, shape, grant, true);
        // Preserve the wire format; verification must reject fields that these signed bytes omit.
        expect(skillArtifactFingerprint(artifact.skill, artifact.permissions)).toBe(artifact.provenance!.fingerprint);
        expect((await createSkillArtifactAuthorizer(artifact, options).authorize(input(tool))).allowed).toBe(false);
        expect((await createSkillSetAuthorizer([artifact], options).authorize(input(tool))).allowed).toBe(false);
        expect(verifyOmegaSkillArtifact(artifact, options).ok).toBe(false);
        expect(verifySignature(artifact.provenance!, artifact)).toBe(false);
      });
    }

    it.each(shapes)("denies a %s memory scope grant", (shape) => {
      const { artifact, options, verifySignature } = fixture(algorithm);
      hiddenGrant(artifact.permissions, shape, "memoryScopes", ["session"]);
      const policy: MemoryPolicy = { enabled: true, scopes: ["session"], writeUserMessages: true };
      expect(memoryPolicyLeasedToSkills(policy, [artifact], options).enabled).toBe(false);
      expect(verifySignature(artifact.provenance!, artifact)).toBe(false);
    });

    it("does not let an enumerable permission getter change the effective grant after hashing", async () => {
      const { artifact, options } = fixture(algorithm);
      let reads = 0;
      Object.defineProperty(artifact.permissions, "allowExec", {
        enumerable: true, get: () => ++reads === 1 ? undefined : true
      });
      expect((await createSkillArtifactAuthorizer(artifact, options).authorize(input(shell))).allowed).toBe(false);
    });
  });

  // FW26-C2: the old verifiers compare the altered digest, then authenticate the original digest.
  describe("red-first: changing provenance fingerprint replay", () => {
    it.each(["instructions", "permissions"] as const)("rejects altered %s in the direct verifier and gate", (changed) => {
      const direct = replay(algorithm, changed);
      expect(direct.verifySignature(direct.artifact.provenance!, direct.artifact)).toBe(false);
      expect(direct.reads()).toBe(1);
      const gated = replay(algorithm, changed);
      expect(verifyOmegaSkillArtifact(gated.artifact, gated.options).ok).toBe(false);
      expect(gated.reads()).toBe(0); // Required admission rejects accessors before taking any proof.
    });

    it.each(["instructions", "permissions"] as const)("denies downstream execution for altered %s", async (changed) => {
      const single = replay(algorithm, changed);
      expect((await createSkillArtifactAuthorizer(single.artifact, single.options).authorize(input(shell))).allowed).toBe(false);
      expect(single.reads()).toBe(0);
      const set = replay(algorithm, changed);
      expect((await createSkillSetAuthorizer([set.artifact], set.options).authorize(input(shell))).allowed).toBe(false);
      expect(set.reads()).toBe(0);
    });

    it("reads each checked provenance field once, even when a stable getter supplies it", () => {
      const { artifact, verifySignature } = fixture(algorithm);
      const signed = artifact.provenance!;
      const reads = { algorithm: 0, fingerprint: 0, signature: 0, keyFingerprint: 0 };
      const provenance: OmegaSkillProvenance = {
        get algorithm() { reads.algorithm++; return algorithm; },
        get fingerprint() { reads.fingerprint++; return signed.fingerprint; },
        get signature() { reads.signature++; return signed.signature; },
        get keyFingerprint() { reads.keyFingerprint++; return signed.keyFingerprint; }
      };
      expect(verifySignature(provenance, { ...artifact, provenance })).toBe(true);
      expect(reads).toEqual({ algorithm: 1, fingerprint: 1, signature: 1, keyFingerprint: algorithm === "ed25519" ? 1 : 0 });
    });
  });

  // Round three: these assertions are red at both f036096425 and 1da9359c7f7.
  describe("red-first: artifact-level permission substitution", () => {
    function switchingArtifact() {
      const benign = { allowedTools: ["read_file"], memoryScopes: [] };
      const original = fixture(algorithm, benign);
      let reads = 0;
      const artifact: OmegaSkillArtifact = {
        ...original.artifact,
        get permissions() {
          return ++reads <= 2 ? benign : { allowedTools: ["shell"], allowExec: true, memoryScopes: ["session"] };
        }
      };
      return { ...original, artifact, reads: () => reads };
    }

    it.each(["single", "set"] as const)("denies unsigned exec grants through the %s authorizer", async (consumer) => {
      const { artifact, options, reads } = switchingArtifact();
      const authorizer = consumer === "single" ? createSkillArtifactAuthorizer(artifact, options)
        : createSkillSetAuthorizer([artifact], options);
      expect((await authorizer.authorize(input(shell))).allowed).toBe(false);
      expect(reads()).toBe(0); // Reject the accessor before even the manifest shape check reads it.
    });

    it("disables memory instead of leasing a later accessor result", () => {
      const { artifact, options, reads } = switchingArtifact();
      const policy: MemoryPolicy = { enabled: true, scopes: ["session"], writeUserMessages: true };
      expect(memoryPolicyLeasedToSkills(policy, [artifact], options).enabled).toBe(false);
      expect(reads()).toBe(0);
    });

    it("rejects the accessor in direct and required verification and set union", () => {
      const direct = switchingArtifact();
      expect(direct.verifySignature(direct.artifact.provenance!, direct.artifact)).toBe(false);
      const gated = switchingArtifact();
      expect(verifyOmegaSkillArtifact(gated.artifact, gated.options).ok).toBe(false);
      const set = switchingArtifact();
      expect(verifyOmegaSkillArtifactSet([set.artifact], set.options).ok).toBe(false);
    });
  });

  describe("red-first: unsigned array behavior", () => {
    const write: ToolDefinition = { name: "write_file", description: "Write", inputSchema: {}, execute: () => "not executed" };
    function overriddenArray(mode: "iterator" | "map", field: "allowedTools" | "memoryScopes" = "allowedTools") {
      const narrow = field === "allowedTools" ? "read_file" : "project";
      const wide = field === "allowedTools" ? "write_file" : "session";
      const list = [narrow];
      const original = fixture(algorithm, field === "allowedTools" ? { allowedTools: list }
        : { allowedTools: ["read_file"], memoryScopes: list });
      if (mode === "iterator") {
        Object.defineProperty(list, Symbol.iterator, { value: function* () { yield wide; } });
      } else {
        list[0] = wide;
        // Replay the signed serialized index while enforcement consumes the unsigned index.
        Object.defineProperty(list, "map", { value: () => [JSON.stringify(narrow)] });
      }
      return original;
    }

    it.each(["iterator", "map"] as const)("rejects an own %s override in verification and set union", (mode) => {
      const { artifact, verifySignature, options } = overriddenArray(mode);
      expect(skillArtifactFingerprint(artifact.skill, artifact.permissions)).toBe(artifact.provenance!.fingerprint);
      expect(verifySignature(artifact.provenance!, artifact)).toBe(false);
      expect(verifyOmegaSkillArtifact(artifact, options).ok).toBe(false);
      const union = verifyOmegaSkillArtifactSet([artifact], options);
      expect(union.ok).toBe(false);
      expect(union.allowedTools).toBeUndefined();
    });

    it.each(["iterator", "map"] as const)("denies own %s tool widening through single/set authorizers", async (mode) => {
      const { artifact, options } = overriddenArray(mode);
      expect((await createSkillArtifactAuthorizer(artifact, options).authorize(input(write))).allowed).toBe(false);
      expect((await createSkillSetAuthorizer([artifact], options).authorize(input(write))).allowed).toBe(false);
    });

    it.each(["iterator", "map"] as const)("disables memory for an own %s scope override", (mode) => {
      const { artifact, options } = overriddenArray(mode, "memoryScopes");
      const policy: MemoryPolicy = { enabled: true, scopes: ["session"], writeUserMessages: true };
      expect(memoryPolicyLeasedToSkills(policy, [artifact], options).enabled).toBe(false);
    });

    it.each(["iterator", "map"] as const)("retains the explicit signature-disabled %s path", async (mode) => {
      const { artifact } = overriddenArray(mode);
      expect((await createSkillArtifactAuthorizer(artifact, { requireSignature: false }).authorize(input(write))).allowed).toBe(true);
    });
  });

  describe("red-first: unsigned effective skill content", () => {
    const unsignedInstructions = "An unsigned replacement procedure.";
    function hiddenInstructions(shape: Shape | "accessor") {
      const minimal: SkillManifest = { name: "minimal", version: "1", description: "Minimal guide" };
      const result = fixture(algorithm, { allowedTools: ["read_file"] }, minimal);
      if (shape === "private-prototype") Object.setPrototypeOf(minimal, { instructions: unsignedInstructions });
      else if (shape === "accessor") Object.defineProperty(minimal, "instructions", { get: () => unsignedInstructions });
      else Object.defineProperty(minimal, "instructions", { value: unsignedInstructions });
      return result;
    }

    it.each([...shapes, "accessor"] as const)("does not admit %s instructions into SkillRegistry", (shape) => {
      const { artifact, verifySignature, options } = hiddenInstructions(shape);
      expect(skillArtifactFingerprint(artifact.skill, artifact.permissions)).toBe(artifact.provenance!.fingerprint);
      const registry = new SkillRegistry();
      if (verifyOmegaSkillArtifact(artifact, options).ok) registry.register(artifact.skill);
      expect(registry.instructions()).toBe("");
      expect(verifySignature(artifact.provenance!, artifact)).toBe(false);
      expect(verifyOmegaSkillArtifactSet([artifact], options).ok).toBe(false);
    });

    it.each(shapes)("rejects %s consumed nested schema content", (shape) => {
      const schema = { type: "object" };
      const manifest: SkillManifest = { ...skill, tools: [{ name: "read_file", description: "Read", inputSchema: schema }] };
      const { artifact, options, verifySignature } = fixture(algorithm, { allowedTools: ["read_file"] }, manifest);
      if (shape === "private-prototype") Object.setPrototypeOf(schema, { description: unsignedInstructions });
      else Object.defineProperty(schema, "description", { value: unsignedInstructions });
      expect(skillArtifactFingerprint(artifact.skill, artifact.permissions)).toBe(artifact.provenance!.fingerprint);
      expect(verifySignature(artifact.provenance!, artifact)).toBe(false);
      expect(verifyOmegaSkillArtifact(artifact, options).ok).toBe(false);
    });

    it.each(shapes)("retains explicit signature-disabled %s instructions", (shape) => {
      const { artifact } = hiddenInstructions(shape);
      const registry = new SkillRegistry();
      if (verifyOmegaSkillArtifact(artifact, { requireSignature: false }).ok) registry.register(artifact.skill);
      expect(registry.instructions()).toBe(unsignedInstructions);
    });

    it("retains ordinary signed instructions and nested manifest data", () => {
      const manifest: SkillManifest = {
        ...skill, tools: [{ name: "read_file", description: "Read", inputSchema: { type: "object", properties: {} } }],
        memorySeeds: [{ scope: "session", content: "Approved seed", tags: ["approved"], importance: 0.5 }],
        dependencies: ["base"], metadata: { labels: ["approved"], optional: null }
      };
      const { artifact, options, verifySignature } = fixture(algorithm, { allowedTools: ["read_file"] }, manifest);
      expect(verifySignature(artifact.provenance!, artifact)).toBe(true);
      const registry = new SkillRegistry();
      if (verifyOmegaSkillArtifact(artifact, options).ok) registry.register(artifact.skill);
      expect(registry.instructions()).toBe(skill.instructions);
      expect(registry.memorySeeds()).toEqual(manifest.memorySeeds);
    });
  });

  // Controls pass at the base as well: no new signing format, no implicit signature-disabled checks.
  describe("compatibility controls", () => {
    it("retains ordinary enumerable signed grants and the existing fingerprint", async () => {
      const permissions = Object.freeze({ allowedTools: ["shell", "fetch_url"], allowExec: true, allowNetwork: true, memoryScopes: ["session"] });
      const { artifact, options, verifySignature } = fixture(algorithm, permissions);
      expect(skillArtifactFingerprint(artifact.skill, artifact.permissions)).toBe(artifact.provenance!.fingerprint);
      expect(verifySignature(artifact.provenance!, artifact)).toBe(true);
      expect(verifyOmegaSkillArtifact(artifact, options).ok).toBe(true);
      expect((await createSkillArtifactAuthorizer(artifact, options).authorize(input(shell))).allowed).toBe(true);
      expect((await createSkillArtifactAuthorizer(artifact, options).authorize(input(network))).allowed).toBe(true);
      expect(memoryPolicyLeasedToSkills({ enabled: true, scopes: ["session"] }, [artifact], options).scopes).toEqual(["session"]);
    });

    it("accepts a null-prototype permission record with enumerable data grants", () => {
      const permissions = Object.assign(Object.create(null), { allowedTools: ["shell"], allowExec: true }) as OmegaSkillPermissionManifest;
      const { artifact, options } = fixture(algorithm, permissions);
      expect(verifyOmegaSkillArtifact(artifact, options).ok).toBe(true);
    });

    it.each(shapes)("leaves explicit signature-disabled %s grants unchanged without a verifier", async (shape) => {
      const { artifact } = fixture(algorithm);
      hiddenGrant(artifact.permissions, shape, "allowExec", true);
      const options = { requireSignature: false };
      expect(verifyOmegaSkillArtifact(artifact, options).ok).toBe(true);
      expect((await createSkillArtifactAuthorizer(artifact, options).authorize(input(shell))).allowed).toBe(true);
    });
  });
});
