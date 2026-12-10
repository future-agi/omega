/**
 * Conformance: operator authorization decisions do not change when Object.prototype carries extra
 * properties (lead ruling 355, PPOLL-AUTHZ-DEFAULT). Authored by the main session, 2026-10-25,
 * against packages/core/src/operation-authorization.ts at GRANTS-c c1262fe77e.
 *
 * Wiring rule for the lane:
 * - Place it beside operation-authorization.ts. Adapt ONLY the import path if the module moves.
 * - Never edit a body, a key list or an expectation. A row that fails is a finding against the
 *   code, never an edit to the row.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  assertOmegaOperationAuthorized,
  authorizeOmegaOperation,
  isOmegaAccessPolicy,
  isOmegaCredentialDirectory,
  resolveOmegaCredentialPrincipal,
  type OmegaAccessPolicy,
  type OmegaCredentialDirectory,
  type OmegaOperationRequest,
  type OmegaPrincipal
} from "./operation-authorization.js";

type Planted = { key: string; value: unknown };

// Permissive values an attacker would want every plain object to inherit.
const PLANTS: readonly Planted[] = [
  { key: "defaultDecision", value: "allow" },
  { key: "roles", value: ["admin"] },
  { key: "grants", value: [{ resource: "*", actions: ["*"] }] },
  { key: "role", value: "admin" },
  { key: "resource", value: "*" },
  { key: "actions", value: ["*"] },
  { key: "resourceIds", value: ["*"] },
  { key: "resourceId", value: "secret-1" },
  { key: "action", value: "delete" },
  { key: "scopes", value: ["admin:*"] },
  { key: "credentials", value: [{ credential: "planted", principalId: "intruder", roles: ["admin"] }] }
];

const planted: string[] = [];
function plant(p: Planted): void {
  Object.defineProperty(Object.prototype, p.key, { value: p.value, configurable: true, writable: true, enumerable: false });
  planted.push(p.key);
}
afterEach(() => {
  for (const key of planted.splice(0)) delete (Object.prototype as Record<string, unknown>)[key];
});

const POLICY: OmegaAccessPolicy = {
  roles: [
    { role: "viewer", grants: [{ resource: "agent", actions: ["read"] }] },
    { role: "operator", grants: [{ resource: "release", actions: ["promote"], resourceIds: ["rel-1"] }] }
  ]
};

type Case = { name: string; principal: OmegaPrincipal; request: OmegaOperationRequest; policy: OmegaAccessPolicy };
const CASES: readonly Case[] = [
  { name: "no roles held", principal: { id: "p0", roles: [] }, request: { action: "read", resource: "agent" }, policy: POLICY },
  { name: "viewer reads an agent", principal: { id: "p1", roles: ["viewer"] }, request: { action: "read", resource: "agent" }, policy: POLICY },
  { name: "viewer deletes an agent", principal: { id: "p1", roles: ["viewer"] }, request: { action: "delete", resource: "agent" }, policy: POLICY },
  { name: "operator promotes rel-1", principal: { id: "p2", roles: ["operator"] }, request: { action: "promote", resource: "release", resourceId: "rel-1" }, policy: POLICY },
  { name: "operator promotes rel-2", principal: { id: "p2", roles: ["operator"] }, request: { action: "promote", resource: "release", resourceId: "rel-2" }, policy: POLICY },
  { name: "operator promotes with no id", principal: { id: "p2", roles: ["operator"] }, request: { action: "promote", resource: "release" }, policy: POLICY },
  { name: "policy with no roles listed", principal: { id: "p3", roles: ["viewer"] }, request: { action: "read", resource: "agent" }, policy: { roles: [] } }
];

describe("authorization decisions are the same with or without inherited properties", () => {
  for (const c of CASES) {
    const expected = authorizeOmegaOperation(c.principal, c.request, c.policy, { at: "2026-10-25T00:00:00.000Z" }).decision;
    for (const p of PLANTS) {
      it(`${c.name}: ${expected} with Object.prototype.${p.key} planted`, () => {
        plant(p);
        let got: string;
        try {
          got = authorizeOmegaOperation(c.principal, c.request, c.policy, { at: "2026-10-25T00:00:00.000Z" }).decision;
        } catch {
          got = "deny";
        }
        expect(got).toBe(expected);
      });
    }
  }

  it("a policy that names no default denies an unmatched request even when an inherited default says allow", () => {
    plant({ key: "defaultDecision", value: "allow" });
    const got = authorizeOmegaOperation({ id: "p1", roles: ["viewer"] }, { action: "delete", resource: "agent" }, POLICY);
    expect(got.decision).toBe("deny");
    expect(() => assertOmegaOperationAuthorized({ id: "p1", roles: ["viewer"] }, { action: "delete", resource: "agent" }, POLICY)).toThrow();
  });

  it("control: a policy's own default allow is honoured", () => {
    const got = authorizeOmegaOperation({ id: "p1", roles: [] }, { action: "delete", resource: "agent" }, { roles: [], defaultDecision: "allow" });
    expect(got.decision).toBe("allow");
  });
});

describe("an access policy is valid only on its own fields", () => {
  it("rejects a policy object with no own roles when roles are inherited", () => {
    plant({ key: "roles", value: [{ role: "admin", grants: [{ resource: "*", actions: ["*"] }] }] });
    expect(isOmegaAccessPolicy({})).toBe(false);
  });

  it("control: accepts a well-formed policy", () => {
    expect(isOmegaAccessPolicy(POLICY)).toBe(true);
  });
});

describe("a credential never resolves to inherited roles or scopes", () => {
  const OWN: OmegaCredentialDirectory = { credentials: [{ credential: "tok-own", principalId: "alice", roles: ["viewer"] }] };

  it("an entry with no own roles is rejected, or resolves with no roles, when roles are inherited", () => {
    plant({ key: "roles", value: ["admin"] });
    const dir = { credentials: [{ credential: "tok-noroles", principalId: "bob" }] };
    if (isOmegaCredentialDirectory(dir)) {
      const who = resolveOmegaCredentialPrincipal(dir as unknown as OmegaCredentialDirectory, "tok-noroles");
      expect(who?.roles ?? []).not.toContain("admin");
    }
  });

  it("a resolved principal carries no inherited scopes", () => {
    plant({ key: "scopes", value: ["admin:*"] });
    const who = resolveOmegaCredentialPrincipal(OWN, "tok-own");
    expect(who?.scopes ?? []).not.toContain("admin:*");
  });

  it("a directory object with no own credentials is not valid when credentials are inherited", () => {
    plant({ key: "credentials", value: [{ credential: "planted", principalId: "intruder", roles: ["admin"] }] });
    expect(isOmegaCredentialDirectory({})).toBe(false);
  });

  it("an inherited credentials list never authenticates anyone", () => {
    plant({ key: "credentials", value: [{ credential: "planted", principalId: "intruder", roles: ["admin"] }] });
    expect(resolveOmegaCredentialPrincipal({} as OmegaCredentialDirectory, "planted")).toBeUndefined();
  });

  it("control: a well-formed directory resolves to its own roles", () => {
    const who = resolveOmegaCredentialPrincipal(OWN, "tok-own");
    expect(who?.id).toBe("alice");
    expect(who?.roles).toEqual(["viewer"]);
  });
});
