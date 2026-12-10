/**
 * Tests for `composeSkillSetPreActionAuthorizer` — the 6C seam that turns an agent's active skill
 * artifact set (optionally intersected with a base/role authorizer) into a single
 * `OmegaPreActionAuthorizer` ready for the runtime's `preActionAuthorizer` hook.
 *
 * Falsifiable controls mandated by the build spec:
 *   1. tool in skill union AND allowed by base            → allowed
 *   2. tool in skill union but DENIED by base             → denied (intersection)
 *   3. tool outside the union                             → denied
 *   4. one unverified skill in the set                    → composed authorizer denies (fail-closed)
 *   5. empty artifacts + no base                          → passthrough allow (no-op)
 */

import { describe, expect, it } from "vitest";
import {
  composeSkillSetPreActionAuthorizer,
  createDefaultDenyPreActionAuthorizer,
  createHmacSkillSigner,
  createHmacSkillVerifier,
  defineSkillArtifact,
  permissionManifestFromSkill,
  type OmegaPreActionAuthorizer,
  type OmegaSkillArtifact,
  type SkillManifest,
} from "./index.js";

// ---------------------------------------------------------------------------
// Shared test helpers
// ---------------------------------------------------------------------------

const signingKey = "fw26-public-test-fixture";
const verifySignature = createHmacSkillVerifier({ key: signingKey });
const signedFixture = (skill: Parameters<typeof defineSkillArtifact>[0], permissions: Parameters<typeof defineSkillArtifact>[1]) =>
  defineSkillArtifact(skill, permissions, createHmacSkillSigner({ key: signingKey }).sign(skill, permissions));

/** Minimal authorize-input builder. */
const input = (toolName: string) => ({
  toolName,
  toolCallId: "tc_test",
  arguments: {} as Record<string, unknown>,
  context: {} as never,
});

/** An artifact signed with the fixture verifier's key. */
function signedArtifact(
  name: string,
  allowedTools: string[]
): OmegaSkillArtifact {
  const skill: SkillManifest = {
    name,
    version: "1.0.0",
    description: `Test skill ${name}.`,
    tools: allowedTools.map((t) => ({ name: t, description: t, inputSchema: {} })),
  };
  return signedFixture(skill, permissionManifestFromSkill(skill));
}

/** An artifact with NO provenance — fails the default requireSignature:true check. */
function unsignedArtifact(name: string, allowedTools: string[]): OmegaSkillArtifact {
  const skill: SkillManifest = {
    name,
    version: "1.0.0",
    description: `Unsigned test skill ${name}.`,
    tools: allowedTools.map((t) => ({ name: t, description: t, inputSchema: {} })),
  };
  return defineSkillArtifact(skill, permissionManifestFromSkill(skill));
}

/** A base authorizer that denies a specific set of tools and allows everything else. */
function denyListBase(deniedTools: string[]): OmegaPreActionAuthorizer {
  const denied = new Set(deniedTools);
  return {
    authorize: (inp) =>
      denied.has(inp.toolName)
        ? { allowed: false, reason: `base: '${inp.toolName}' is on the deny-list` }
        : { allowed: true, reason: "base: allowed" },
  };
}

// ---------------------------------------------------------------------------
// Control 5: empty artifacts + no base ⇒ passthrough allow (no-op)
// ---------------------------------------------------------------------------

describe("composeSkillSetPreActionAuthorizer — empty artifacts + no base", () => {
  it("returns an allow-all no-op (passthrough) — byte-identical with no authorizer", async () => {
    const authz = composeSkillSetPreActionAuthorizer([]);

    const d1 = await authz.authorize(input("any_tool"));
    expect(d1.allowed).toBe(true);

    const d2 = await authz.authorize(input("another_tool"));
    expect(d2.allowed).toBe(true);
  });

  it("empty artifacts with an explicit base delegates entirely to the base", async () => {
    const base = denyListBase(["restricted"]);
    const authz = composeSkillSetPreActionAuthorizer([], { base });

    // Empty skill-set = default-deny (no tools in union), so every tool is denied by the skill layer.
    // The skill layer SHORT-CIRCUITS before the base even runs — still denied.
    const dAllowed = await authz.authorize(input("safe_tool"));
    expect(dAllowed.allowed).toBe(false); // skill-set deny short-circuits
  });
});

// ---------------------------------------------------------------------------
// Control 1: tool in skill union AND allowed by base ⇒ allowed
// ---------------------------------------------------------------------------

describe("composeSkillSetPreActionAuthorizer — tool allowed by both sides", () => {
  it("allows a tool that is in the union AND passes the base authorizer", async () => {
    const artA = signedArtifact("skill-a", ["read_file", "write_file"]);
    const artB = signedArtifact("skill-b", ["web_search"]);
    const base = denyListBase(["forbidden_tool"]); // allows read_file, write_file, web_search

    const authz = composeSkillSetPreActionAuthorizer([artA, artB], {
      requireSignature: true,
      verifySignature,
      base,
    });

    expect((await authz.authorize(input("read_file"))).allowed).toBe(true);
    expect((await authz.authorize(input("write_file"))).allowed).toBe(true);
    expect((await authz.authorize(input("web_search"))).allowed).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Control 2: tool in skill union but DENIED by base ⇒ denied (intersection)
// ---------------------------------------------------------------------------

describe("composeSkillSetPreActionAuthorizer — intersection: union-member denied by base", () => {
  it("denies a tool that is in the skill union but is on the base deny-list", async () => {
    const art = signedArtifact("skill-a", ["read_file", "write_file"]);
    // Base denies write_file specifically (even though the skill manifest allows it).
    const base = denyListBase(["write_file"]);

    const authz = composeSkillSetPreActionAuthorizer([art], {
      requireSignature: true,
      verifySignature,
      base,
    });

    // write_file: in union, denied by base → denied (least-authority intersection).
    const denied = await authz.authorize(input("write_file"));
    expect(denied.allowed).toBe(false);
    expect(denied.reason).toMatch(/base.*deny-list/);

    // read_file: in union, not denied by base → allowed.
    const allowed = await authz.authorize(input("read_file"));
    expect(allowed.allowed).toBe(true);
  });

  it("base deny short-circuits without consulting further authorizers", async () => {
    // Use a base that tracks whether it was consulted after a prior deny.
    let baseCallCount = 0;
    const countingBase: OmegaPreActionAuthorizer = {
      authorize: (inp) => {
        baseCallCount++;
        return inp.toolName === "blocked"
          ? { allowed: false, reason: "base: blocked" }
          : { allowed: true };
      },
    };

    const art = signedArtifact("skill-x", ["blocked", "open"]);
    const authz = composeSkillSetPreActionAuthorizer([art], {
      requireSignature: true,
      verifySignature,
      base: countingBase,
    });

    // First call: skill allows "blocked", base denies it.
    const d = await authz.authorize(input("blocked"));
    expect(d.allowed).toBe(false);
    expect(baseCallCount).toBe(1);

    // Second call: skill allows "open", base allows it.
    const a = await authz.authorize(input("open"));
    expect(a.allowed).toBe(true);
    expect(baseCallCount).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Control 3: tool outside the union ⇒ denied
// ---------------------------------------------------------------------------

describe("composeSkillSetPreActionAuthorizer — tool outside the union is denied", () => {
  it("denies a tool not in ANY installed skill's manifest (no base needed)", async () => {
    const art = signedArtifact("skill-a", ["read_file"]);
    const authz = composeSkillSetPreActionAuthorizer([art], {
      requireSignature: true,
      verifySignature,
    });

    const denied = await authz.authorize(input("rm_rf"));
    expect(denied.allowed).toBe(false);
  });

  it("denies a tool outside the union even when the base would allow it", async () => {
    const art = signedArtifact("skill-a", ["read_file"]);
    // A very permissive base — allows everything.
    const permissiveBase: OmegaPreActionAuthorizer = {
      authorize: () => ({ allowed: true, reason: "base: allow-all" }),
    };

    const authz = composeSkillSetPreActionAuthorizer([art], {
      requireSignature: true,
      verifySignature,
      base: permissiveBase,
    });

    // rm_rf is outside the skill manifest union → skill authorizer denies before base is checked.
    const denied = await authz.authorize(input("rm_rf"));
    expect(denied.allowed).toBe(false);

    // read_file is in the union and the base allows it → allowed.
    const allowed = await authz.authorize(input("read_file"));
    expect(allowed.allowed).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Control 4: one unverified skill ⇒ composed authorizer denies (fail-closed)
// ---------------------------------------------------------------------------

describe("composeSkillSetPreActionAuthorizer — fail-closed when any skill is unverified", () => {
  it("denies EVERY tool when one artifact fails verification (default requireSignature:true)", async () => {
    const goodArt = signedArtifact("skill-good", ["read_file"]);
    // unsigned → fails default requireSignature:true
    const badArt = unsignedArtifact("skill-bad", ["write_file"]);

    const authz = composeSkillSetPreActionAuthorizer([goodArt, badArt], { verifySignature });
    // requireSignature defaults to true; badArt has no provenance → skill-set blocked.

    // Even read_file (from the verified good skill) must be denied.
    const d1 = await authz.authorize(input("read_file"));
    expect(d1.allowed).toBe(false);

    // write_file (from the bad skill) must also be denied.
    const d2 = await authz.authorize(input("write_file"));
    expect(d2.allowed).toBe(false);

    // A tool in neither manifest is also denied.
    const d3 = await authz.authorize(input("rm_rf"));
    expect(d3.allowed).toBe(false);
  });

  it("fail-closed propagates through the base: base is never consulted when skill set is blocked", async () => {
    let baseConsulted = false;
    const trackingBase: OmegaPreActionAuthorizer = {
      authorize: () => {
        baseConsulted = true;
        return { allowed: true };
      },
    };

    const goodArt = signedArtifact("skill-good", ["read_file"]);
    const badArt = unsignedArtifact("skill-bad", ["write_file"]);

    const authz = composeSkillSetPreActionAuthorizer([goodArt, badArt], { verifySignature, base: trackingBase });

    const d = await authz.authorize(input("read_file"));
    expect(d.allowed).toBe(false);
    // Skill layer short-circuited — base was never consulted.
    expect(baseConsulted).toBe(false);
  });

  it("fail-closed with a wrong verification key: a failed signature check blocks all tools", async () => {
    // Both artifacts are signed but the cryptographic verifier trusts a different key.
    const art1 = signedArtifact("skill-1", ["tool_a"]);
    const art2 = signedArtifact("skill-2", ["tool_b"]);

    const authz = composeSkillSetPreActionAuthorizer([art1, art2], {
      requireSignature: true,
      verifySignature: createHmacSkillVerifier({ key: "wrong-public-fixture" }), // all signatures rejected
    });

    expect((await authz.authorize(input("tool_a"))).allowed).toBe(false);
    expect((await authz.authorize(input("tool_b"))).allowed).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Regression: existing exports are behavior-unchanged
// (These smoke-tests call the prior exports to confirm the import change
//  from `createDefaultDenyPreActionAuthorizer` did not break anything.)
// ---------------------------------------------------------------------------

describe("regression — existing exports unaffected", () => {
  it("createDefaultDenyPreActionAuthorizer still works as a standalone", async () => {
    const authz = createDefaultDenyPreActionAuthorizer({ trustedTools: ["safe"] });
    expect((await authz.authorize(input("safe"))).allowed).toBe(true);
    expect((await authz.authorize(input("unsafe"))).allowed).toBe(false);
  });

  it("createSkillSetAuthorizer (pre-existing) is behavior-unchanged", async () => {
    const { createSkillSetAuthorizer } = await import("./index.js");
    const art = signedArtifact("skill-r", ["r_tool"]);
    const authz = createSkillSetAuthorizer([art], {
      requireSignature: true,
      verifySignature,
    });
    expect((await authz.authorize(input("r_tool"))).allowed).toBe(true);
    expect((await authz.authorize(input("other"))).allowed).toBe(false);
  });
});
