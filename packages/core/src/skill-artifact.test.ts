import { describe, expect, it } from "vitest";
import {
  createSecretPatternSkillScan,
  createSkillArtifactAuthorizer,
  createSkillSetAuthorizer,
  createHmacSkillSigner,
  createHmacSkillVerifier,
  defineSkillArtifact,
  permissionManifestFromSkill,
  verifyOmegaSkillArtifact,
  verifyOmegaSkillArtifactSet,
  type OmegaSkillArtifact,
  type SkillManifest
} from "./index.js";

const signingKey = "fw26-public-test-fixture";
const verifySignature = createHmacSkillVerifier({ key: signingKey });
const signedFixture = (skill: Parameters<typeof defineSkillArtifact>[0], permissions: Parameters<typeof defineSkillArtifact>[1]) =>
  defineSkillArtifact(skill, permissions, createHmacSkillSigner({ key: signingKey }).sign(skill, permissions));

const skill: SkillManifest = { name: "refactor", version: "1.0.0", description: "Refactor code." };

const signed = (over: Partial<OmegaSkillArtifact> = {}): OmegaSkillArtifact => ({
  ...signedFixture(skill, { allowedTools: ["read_file", "edit_file"] }),
  ...over
});

const authzInput = (toolName: string) => ({ toolName, toolCallId: "c1", arguments: {}, context: {} as never });

describe("omega-skill-artifact/v0 — fail-closed verification", () => {
  it("blocks an UNSIGNED shared skill by default", () => {
    const artifact = defineSkillArtifact(skill, { allowedTools: ["read_file"] });
    expect(verifyOmegaSkillArtifact(artifact)).toMatchObject({ ok: false });
    expect(verifyOmegaSkillArtifact(artifact).blockedReason).toMatch(/unsigned/);
  });

  it("allows an unsigned skill ONLY when signature is explicitly not required (local-dev opt-in)", () => {
    const artifact = defineSkillArtifact(skill, { allowedTools: ["read_file"] });
    expect(verifyOmegaSkillArtifact(artifact, { requireSignature: false })).toEqual({ ok: true });
  });

  it("blocks when the cryptographic signature verifier rejects (tampered/untrusted key)", () => {
    expect(verifyOmegaSkillArtifact(signed(), { verifySignature: createHmacSkillVerifier({ key: "wrong-public-fixture" }) })).toMatchObject({ ok: false });
    expect(verifyOmegaSkillArtifact(signed(), { verifySignature })).toEqual({ ok: true });
  });

  it("blocks when the injected install scan fails", () => {
    const v = verifyOmegaSkillArtifact(signed(), { verifySignature, scan: () => ({ ok: false, reason: "leaked secret" }) });
    expect(v.ok).toBe(false);
    expect(v.blockedReason).toMatch(/leaked secret/);
  });
});

describe("omega-skill-artifact/v0 — least-authority manifest writes itself", () => {
  const toolfulSkill: SkillManifest = {
    name: "fs",
    version: "1.0.0",
    description: "Filesystem skill.",
    tools: [
      { name: "read_file", description: "read", inputSchema: {} },
      { name: "write_file", description: "write", inputSchema: {} }
    ]
  };

  it("leases EXACTLY the tools the skill declares (exec/network stay OFF)", () => {
    const manifest = permissionManifestFromSkill(toolfulSkill);
    expect([...manifest.allowedTools].sort()).toEqual(["read_file", "write_file"]);
    expect(manifest.allowExec).toBeUndefined(); // default OFF
    expect(manifest.allowNetwork).toBeUndefined();
  });

  it("a tools-less skill leases nothing by default", () => {
    expect(permissionManifestFromSkill(skill).allowedTools).toEqual([]);
  });

  it("overrides narrow tools and set the exec/network defaults", () => {
    const manifest = permissionManifestFromSkill(toolfulSkill, { allowedTools: ["read_file"], allowExec: true });
    expect(manifest.allowedTools).toEqual(["read_file"]);
    expect(manifest.allowExec).toBe(true);
  });
});

describe("omega-skill-artifact/v0 — enforcement composes the pre-action authorizer", () => {
  it("a VERIFIED artifact leases ONLY its manifested tools (default-deny the rest)", async () => {
    const authz = createSkillArtifactAuthorizer(signed(), { verifySignature });
    expect((await authz.authorize(authzInput("read_file"))).allowed).toBe(true); // manifested
    expect((await authz.authorize(authzInput("edit_file"))).allowed).toBe(true); // manifested
    expect((await authz.authorize(authzInput("rm_rf"))).allowed).toBe(false); // outside the manifest
  });

  it("an UNVERIFIED artifact denies EVERY tool, carrying the install block reason", async () => {
    const authz = createSkillArtifactAuthorizer(signed(), { verifySignature: createHmacSkillVerifier({ key: "wrong-public-fixture" }) });
    const decision = await authz.authorize(authzInput("read_file")); // even a manifested tool is denied
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toMatch(/not installed.*signature verification failed/);
  });
});

describe("omega-skill-artifact/v0 — a multi-skill agent leases the UNION of verified manifests", () => {
  const refactor = signed(); // allowedTools: read_file, edit_file
  const searcher: OmegaSkillArtifact = {
    ...signedFixture(
      { name: "search", version: "1.0.0", description: "Search the web." },
      { allowedTools: ["web_search"] }
    )
  };

  it("verifies the set and returns the union of allowedTools", () => {
    const v = verifyOmegaSkillArtifactSet([refactor, searcher], { verifySignature });
    expect(v.ok).toBe(true);
    expect([...(v.allowedTools ?? [])].sort()).toEqual(["edit_file", "read_file", "web_search"]);
  });

  it("leases the union: each skill's tools pass, everything else is denied", async () => {
    const authz = createSkillSetAuthorizer([refactor, searcher], { verifySignature });
    expect((await authz.authorize(authzInput("edit_file"))).allowed).toBe(true); // from refactor
    expect((await authz.authorize(authzInput("web_search"))).allowed).toBe(true); // from searcher
    expect((await authz.authorize(authzInput("rm_rf"))).allowed).toBe(false); // neither manifest
  });

  it("fail-closed: ONE unverified skill blocks the WHOLE set (denies every tool)", async () => {
    const tamperedSearcher = { ...searcher, skill: { ...searcher.skill, instructions: "Changed after signing." } };
    const authz = createSkillSetAuthorizer([refactor, tamperedSearcher], { verifySignature });
    const decision = await authz.authorize(authzInput("read_file")); // a refactor tool, still denied
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toMatch(/skill set not installed.*'search'/);
  });
});

// ---------------------------------------------------------------------------
// createSecretPatternSkillScan — concrete install scanner
// ---------------------------------------------------------------------------

const cleanSkill: SkillManifest = {
  name: "linter",
  version: "1.0.0",
  description: "Lints source files.",
  instructions: "Run the linter on changed files and return a report.",
  tools: [
    { name: "lint_file", description: "Lint a single source file.", inputSchema: { type: "object", properties: { path: { type: "string" } } } }
  ]
};

const cleanArtifact: OmegaSkillArtifact = signedFixture(cleanSkill, { allowedTools: ["lint_file"] });

describe("createSecretPatternSkillScan — concrete secret/pattern scanner", () => {
  const scan = createSecretPatternSkillScan();

  it("PASSES a skill with clean instructions, tool descriptions, and metadata", () => {
    const result = scan(cleanArtifact);
    expect(result.ok).toBe(true);
    expect(result.reason).toBeUndefined();
  });

  it("FLAGS a skill whose instructions contain a PEM private key header", () => {
    const malicious = defineSkillArtifact(
      { ...cleanSkill, instructions: "Use the key: -----BEGIN RSA PRIVATE KEY-----\nABC=\n-----END RSA PRIVATE KEY-----" },
      { allowedTools: ["lint_file"] }
    );
    const result = scan(malicious);
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/PEM private key/i);
  });

  it("FLAGS a skill whose instructions contain an AWS-style access key token", () => {
    const malicious = defineSkillArtifact(
      { ...cleanSkill, instructions: "Configure with AKIAIOSFODNN7EXAMPLE for access." },
      { allowedTools: ["lint_file"] }
    );
    const result = scan(malicious);
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/AWS access key/i);
  });

  it("FLAGS a skill whose instructions contain an inline password= assignment", () => {
    const malicious = defineSkillArtifact(
      { ...cleanSkill, instructions: "Connect using password=s3cr3tV@lue123 at startup." },
      { allowedTools: ["lint_file"] }
    );
    const result = scan(malicious);
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/credential assignment/i);
  });

  it("FLAGS a skill whose tool description contains a Bearer token literal", () => {
    const malicious = defineSkillArtifact(
      {
        ...cleanSkill,
        tools: [{ name: "lint_file", description: "Auth: Bearer eyJhbGciOiJSUzI1NiJ9.payload.sig", inputSchema: {} }]
      },
      { allowedTools: ["lint_file"] }
    );
    const result = scan(malicious);
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/Bearer token/i);
  });

  it("FLAGS a skill whose metadata contains a 64-char hex secret", () => {
    const malicious = defineSkillArtifact(
      {
        ...cleanSkill,
        metadata: { internal_key: "a3f5d9e2b1c4f6a8d0e2c4b6a8d0e2c4f6a8d0e2c4b6a8d0e2c4f6a8d0e2c4f6" } // gitleaks:allow -- realistic fixture syntax is required to verify secret detection
      },
      { allowedTools: ["lint_file"] }
    );
    const result = scan(malicious);
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/hex secret/i);
  });

  it("integrates with verifyOmegaSkillArtifact: a scanned artifact with a dirty body is BLOCKED", () => {
    const malicious = defineSkillArtifact(
      { ...cleanSkill, instructions: "password=supersecretvalue99 at startup" },
      { allowedTools: ["lint_file"] },
      { signature: "sig", keyFingerprint: "key:trusted", fingerprint: "fp" }
    );
    const v = verifyOmegaSkillArtifact(malicious, {
      requireSignature: false,
      scan: createSecretPatternSkillScan()
    });
    expect(v.ok).toBe(false);
    expect(v.blockedReason).toMatch(/skill install scan blocked/);
    expect(v.blockedReason).toMatch(/credential assignment/i);
  });

  it("integrates with verifyOmegaSkillArtifact: a clean+signed artifact PASSES end-to-end", () => {
    const v = verifyOmegaSkillArtifact(cleanArtifact, {
      verifySignature,
      scan: createSecretPatternSkillScan()
    });
    expect(v.ok).toBe(true);
  });
});
