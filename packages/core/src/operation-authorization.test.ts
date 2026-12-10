import { describe, expect, it } from "vitest";
import {
  OMEGA_OPERATION_AUTHORIZATION_PROTOCOL,
  OmegaAuthorizationError,
  assertOmegaOperationAuthorized,
  authorizeOmegaOperation,
  isOmegaAccessPolicy,
  isOmegaCredentialDirectory,
  isOmegaOperationAuthorization,
  parseOmegaAccessPolicy,
  parseOmegaCredentialDirectory,
  parseOmegaOperationAuthorization,
  resolveOmegaCredentialPrincipal,
  summarizeOmegaOperationAuthorization,
  type OmegaAccessPolicy,
  type OmegaCredentialDirectory
} from "./index.js";

const POLICY: OmegaAccessPolicy = {
  roles: [
    { role: "viewer", grants: [{ resource: "*", actions: ["read"] }] },
    { role: "operator", grants: [{ resource: "agent", actions: ["read", "run"] }, { resource: "run", actions: ["read", "cancel"] }] },
    { role: "release-manager", grants: [{ resource: "release", actions: ["promote", "rollback"], resourceIds: ["rel-1", "rel-2"] }] },
    { role: "admin", grants: [{ resource: "*", actions: ["*"] }] }
  ]
};

describe("authorizeOmegaOperation", () => {
  it("allows via a role grant and denies by default", () => {
    const allow = authorizeOmegaOperation({ id: "u1", roles: ["operator"] }, { action: "run", resource: "agent", resourceId: "a-1" }, POLICY);
    expect(allow.protocol).toBe(OMEGA_OPERATION_AUTHORIZATION_PROTOCOL);
    expect(allow.decision).toBe("allow");
    expect(allow.matchedRole).toBe("operator");

    const deny = authorizeOmegaOperation({ id: "u1", roles: ["operator"] }, { action: "promote", resource: "release" }, POLICY);
    expect(deny.decision).toBe("deny");
    expect(deny.matchedRole).toBeUndefined();
    expect(deny.reasons.join(" ")).toContain("default deny");
  });

  it("honors wildcard resource and action grants (viewer read-any, admin all)", () => {
    expect(authorizeOmegaOperation({ id: "v", roles: ["viewer"] }, { action: "read", resource: "release" }, POLICY).decision).toBe("allow");
    expect(authorizeOmegaOperation({ id: "v", roles: ["viewer"] }, { action: "promote", resource: "release" }, POLICY).decision).toBe("deny");
    expect(authorizeOmegaOperation({ id: "a", roles: ["admin"] }, { action: "anything", resource: "whatever" }, POLICY).decision).toBe("allow");
  });

  it("enforces resource-id scoping on grants", () => {
    const principal = { id: "rm", roles: ["release-manager"] };
    expect(authorizeOmegaOperation(principal, { action: "promote", resource: "release", resourceId: "rel-1" }, POLICY).decision).toBe("allow");
    expect(authorizeOmegaOperation(principal, { action: "promote", resource: "release", resourceId: "rel-9" }, POLICY).decision).toBe("deny");
    // id-scoped grant but no id supplied -> deny
    expect(authorizeOmegaOperation(principal, { action: "promote", resource: "release" }, POLICY).decision).toBe("deny");
  });

  it("unions grants across multiple roles", () => {
    const principal = { id: "multi", roles: ["viewer", "release-manager"] };
    expect(authorizeOmegaOperation(principal, { action: "read", resource: "agent" }, POLICY).decision).toBe("allow"); // viewer
    expect(authorizeOmegaOperation(principal, { action: "rollback", resource: "release", resourceId: "rel-2" }, POLICY).decision).toBe("allow"); // release-manager
  });

  it("respects a policy-level allow default", () => {
    const openPolicy: OmegaAccessPolicy = { roles: [], defaultDecision: "allow" };
    expect(authorizeOmegaOperation({ id: "x", roles: [] }, { action: "read", resource: "agent" }, openPolicy).decision).toBe("allow");
  });

  it("assertOmegaOperationAuthorized throws OmegaAuthorizationError on deny, returns on allow", () => {
    const principal = { id: "u1", roles: ["operator"] };
    expect(assertOmegaOperationAuthorized(principal, { action: "run", resource: "agent" }, POLICY).decision).toBe("allow");
    try {
      assertOmegaOperationAuthorized(principal, { action: "promote", resource: "release", resourceId: "rel-1" }, POLICY);
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(OmegaAuthorizationError);
      expect((error as OmegaAuthorizationError).authorization.decision).toBe("deny");
    }
  });

  it("is deterministic and round-trips guard/parse + summary", () => {
    const principal = { id: "u1", roles: ["operator"] };
    const req = { action: "run", resource: "agent", resourceId: "a-1" } as const;
    const a = authorizeOmegaOperation(principal, req, POLICY, { at: "2026-06-02T00:00:00.000Z" });
    const b = authorizeOmegaOperation(principal, req, POLICY, { at: "2026-06-02T00:00:00.000Z" });
    expect(b.fingerprint).toBe(a.fingerprint);
    expect(b.authorizationId).toBe(a.authorizationId);
    expect(isOmegaOperationAuthorization(a)).toBe(true);
    expect(parseOmegaOperationAuthorization(a)).toBe(a);
    expect(summarizeOmegaOperationAuthorization(a)).toMatchObject({ decision: "allow", matchedRole: "operator" });
    expect(() => parseOmegaOperationAuthorization({ protocol: "nope" })).toThrow();
  });
});

describe("access-policy file validation (parse/isOmegaAccessPolicy)", () => {
  it("accepts a well-formed policy (the shape an operator hands `omega serve --access-policy`)", () => {
    expect(isOmegaAccessPolicy(POLICY)).toBe(true);
    expect(parseOmegaAccessPolicy(POLICY)).toBe(POLICY);
    // round-trips through JSON exactly as a file would
    const fromFile = JSON.parse(JSON.stringify(POLICY)) as unknown;
    expect(isOmegaAccessPolicy(fromFile)).toBe(true);
    const parsed = parseOmegaAccessPolicy(fromFile);
    // the parsed policy actually authorizes correctly (proves it is usable, not just shaped)
    expect(authorizeOmegaOperation({ id: "u", roles: ["viewer"] }, { action: "read", resource: "agent" }, parsed).decision).toBe("allow");
  });

  it("accepts an explicit defaultDecision and resourceId-scoped grants", () => {
    expect(isOmegaAccessPolicy({ roles: [], defaultDecision: "allow" })).toBe(true);
    expect(isOmegaAccessPolicy({ roles: [{ role: "rm", grants: [{ resource: "release", actions: ["promote"], resourceIds: ["rel-1"] }] }] })).toBe(true);
  });

  it("rejects malformed policies with a descriptive error", () => {
    expect(isOmegaAccessPolicy(null)).toBe(false);
    expect(isOmegaAccessPolicy({})).toBe(false); // no roles array
    expect(isOmegaAccessPolicy({ roles: "nope" })).toBe(false);
    expect(isOmegaAccessPolicy({ roles: [{ role: "x" }] })).toBe(false); // grants missing
    expect(isOmegaAccessPolicy({ roles: [{ role: "x", grants: [{ resource: "agent" }] }] })).toBe(false); // actions missing
    expect(isOmegaAccessPolicy({ roles: [{ role: "x", grants: [{ resource: "agent", actions: [] }] }] })).toBe(false); // empty actions
    expect(isOmegaAccessPolicy({ roles: [{ role: "x", grants: [{ resource: "agent", actions: ["read"], resourceIds: [1] }] }] })).toBe(false); // bad resourceIds
    expect(isOmegaAccessPolicy({ roles: [], defaultDecision: "maybe" })).toBe(false); // bad default
    expect(() => parseOmegaAccessPolicy({ roles: [{ role: "x" }] })).toThrow(/valid access policy/);
  });
});

describe("credential directory (server-trusted principal resolution)", () => {
  const DIRECTORY: OmegaCredentialDirectory = {
    credentials: [
      { credential: "sk-viewer-aaa", principalId: "alice", roles: ["viewer"] },
      { credential: "sk-admin-zzz", principalId: "root", roles: ["admin"], scopes: ["all"] }
    ]
  };

  it("resolves a known credential to its TRUSTED principal (roles come from the directory, not the caller)", () => {
    expect(resolveOmegaCredentialPrincipal(DIRECTORY, "sk-viewer-aaa")).toEqual({ id: "alice", roles: ["viewer"] });
    expect(resolveOmegaCredentialPrincipal(DIRECTORY, "sk-admin-zzz")).toEqual({ id: "root", roles: ["admin"], scopes: ["all"] });
  });

  it("returns undefined for an absent/empty/unknown credential (fail closed — no forged-role path)", () => {
    expect(resolveOmegaCredentialPrincipal(DIRECTORY, undefined)).toBeUndefined();
    expect(resolveOmegaCredentialPrincipal(DIRECTORY, "")).toBeUndefined();
    expect(resolveOmegaCredentialPrincipal(DIRECTORY, "sk-admin-zz")).toBeUndefined(); // near-miss, prefix of a real key
    expect(resolveOmegaCredentialPrincipal(DIRECTORY, "viewer")).toBeUndefined(); // a role name is NOT a credential
  });

  it("does not let the resolved principal alias the directory entry's arrays", () => {
    const principal = resolveOmegaCredentialPrincipal(DIRECTORY, "sk-viewer-aaa");
    expect(principal?.roles).toEqual(["viewer"]);
    expect(principal?.roles).not.toBe(DIRECTORY.credentials[0]?.roles); // defensive copy
  });

  it("validates directory shape and rejects empty/duplicate/malformed entries", () => {
    expect(isOmegaCredentialDirectory(DIRECTORY)).toBe(true);
    expect(isOmegaCredentialDirectory({ credentials: [] })).toBe(false); // must have >=1
    expect(isOmegaCredentialDirectory({ credentials: [{ credential: "k", principalId: "p", roles: [] }] })).toBe(true); // 0 roles is allowed (authenticated, unprivileged)
    expect(isOmegaCredentialDirectory({ credentials: [{ credential: "", principalId: "p", roles: ["x"] }] })).toBe(false); // empty credential
    expect(isOmegaCredentialDirectory({ credentials: [{ credential: "k", principalId: "", roles: ["x"] }] })).toBe(false); // empty principalId
    expect(isOmegaCredentialDirectory({ credentials: [{ credential: "k", principalId: "p", roles: [1] }] })).toBe(false); // non-string role
    expect(
      isOmegaCredentialDirectory({
        credentials: [
          { credential: "dup", principalId: "a", roles: ["viewer"] },
          { credential: "dup", principalId: "b", roles: ["admin"] }
        ]
      })
    ).toBe(false); // duplicate credential = ambiguous mapping
    expect(() => parseOmegaCredentialDirectory({ credentials: [] })).toThrow(/valid credential directory/);
  });
});
