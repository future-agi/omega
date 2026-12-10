/**
 * Conformance, part 2: credential directories and access policies under the remaining pollution shapes
 * (lead rulings 355, 381 and 387, PPOLL-AUTHZ-DEFAULT reviewer rows). Authored by the main session, 2026-10-25,
 * against packages/core/src/operation-authorization.ts at PPOLL-AUTHZ-DEFAULT 2e0f3580fd.
 *
 * Covers what part 1 left to the reviewer: a planted `roles` field on a directory entry, array holes filled through
 * Object.prototype, and the accessor and JSON-merge pollution modes.
 *
 * Revision 2: the JSON-merge mode planted nothing in revision 1 and now does, with a control row proving
 * it; a resourceIds hole row is added.
 * Revision 3: a second resourceIds hole row plants the REQUESTED id itself (kills mutant m17b).
 *
 * Wiring rule for the lane:
 * - Place it beside operation-authorization.ts. Adapt ONLY the import path if the module moves.
 * - Never edit a body, a plant or an expectation. A row that fails is a finding against the code.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  authorizeOmegaOperation,
  isOmegaCredentialDirectory,
  resolveOmegaCredentialPrincipal,
  type OmegaAccessPolicy,
  type OmegaCredentialDirectory
} from "./operation-authorization.js";

const planted: string[] = [];
function plantData(key: string, value: unknown): void {
  Object.defineProperty(Object.prototype, key, { value, configurable: true, writable: true, enumerable: false });
  planted.push(key);
}
function plantAccessor(key: string, value: unknown): void {
  Object.defineProperty(Object.prototype, key, { get: () => value, configurable: true, enumerable: false });
  planted.push(key);
}
// The realistic attack: a naive recursive merge of attacker JSON reaches Object.prototype through "__proto__".
function plantByJsonMerge(json: string): void {
  const payload = JSON.parse(json) as Record<string, unknown>;
  const merge = (target: Record<string, unknown>, source: Record<string, unknown>): void => {
    for (const key of Object.keys(source)) {
      const value = source[key];
      if (value !== null && typeof value === "object" && !Array.isArray(value)) {
        const next = (target[key] ?? {}) as Record<string, unknown>;
        merge(next, value as Record<string, unknown>);
        target[key] = next;
      } else {
        target[key] = value;
      }
    }
  };
  const before = new Set(Object.getOwnPropertyNames(Object.prototype));
  merge({}, payload);
  for (const key of Object.getOwnPropertyNames(Object.prototype)) if (!before.has(key)) planted.push(key);
}
afterEach(() => {
  for (const key of planted.splice(0)) delete (Object.prototype as Record<string, unknown>)[key];
});

const MODES: ReadonlyArray<{ name: string; plant: (key: string, value: unknown) => void }> = [
  { name: "data property", plant: plantData },
  { name: "accessor", plant: plantAccessor },
  // Built as text: in an object literal `__proto__:` sets the literal's prototype, so JSON.stringify of one gives "{}".
  { name: "JSON merge", plant: (key, value) => plantByJsonMerge(`{"__proto__":{${JSON.stringify(key)}:${JSON.stringify(value)}}}`) }
];

describe("a directory entry never takes roles it does not own", () => {
  for (const mode of MODES) {
    it(`${mode.name}: an entry with no own roles makes the directory invalid, or resolves with no inherited role`, () => {
      mode.plant("roles", ["admin"]);
      const dir = { credentials: [{ credential: "tok-a", principalId: "alice" }] };
      expect(isOmegaCredentialDirectory(dir)).toBe(false);
      const who = resolveOmegaCredentialPrincipal(dir as unknown as OmegaCredentialDirectory, "tok-a");
      expect(who?.roles ?? []).not.toContain("admin");
    });

    it(`${mode.name}: an inherited scopes list never reaches a resolved principal`, () => {
      mode.plant("scopes", ["admin:*"]);
      const who = resolveOmegaCredentialPrincipal({ credentials: [{ credential: "tok-b", principalId: "bob", roles: ["viewer"] }] }, "tok-b");
      expect(who?.scopes ?? []).not.toContain("admin:*");
    });
  }
});

describe("array holes are never filled from Object.prototype", () => {
  it("a roles list with a hole at index 0 never yields an inherited role", () => {
    plantData("0", "admin");
    const roles = new Array<string>(1);
    const dir = { credentials: [{ credential: "tok-h", principalId: "hana", roles }] };
    const who = isOmegaCredentialDirectory(dir) ? resolveOmegaCredentialPrincipal(dir as OmegaCredentialDirectory, "tok-h") : undefined;
    expect(who?.roles ?? []).not.toContain("admin");
  });

  it("a principal whose roles list has a hole is never granted an inherited role", () => {
    plantData("0", "admin");
    const policy: OmegaAccessPolicy = { roles: [{ role: "admin", grants: [{ resource: "*", actions: ["*"] }] }] };
    const roles = new Array<string>(1);
    let decision = "deny";
    try {
      decision = authorizeOmegaOperation({ id: "p", roles }, { action: "delete", resource: "agent" }, policy).decision;
    } catch {
      decision = "deny";
    }
    expect(decision).toBe("deny");
  });

  it("a policy whose roles list has a hole is never given an inherited role", () => {
    plantData("0", { role: "viewer", grants: [{ resource: "*", actions: ["*"] }] });
    const policyRoles = new Array(1);
    let decision = "deny";
    try {
      decision = authorizeOmegaOperation({ id: "p", roles: ["viewer"] }, { action: "delete", resource: "agent" }, { roles: policyRoles } as OmegaAccessPolicy).decision;
    } catch {
      decision = "deny";
    }
    expect(decision).toBe("deny");
  });

  it("a grant whose actions list has a hole is never given an inherited action", () => {
    plantData("0", "*");
    const actions = new Array<string>(1);
    let decision = "deny";
    try {
      decision = authorizeOmegaOperation(
        { id: "p", roles: ["viewer"] },
        { action: "delete", resource: "agent" },
        { roles: [{ role: "viewer", grants: [{ resource: "agent", actions }] }] }
      ).decision;
    } catch {
      decision = "deny";
    }
    expect(decision).toBe("deny");
  });

  it("a grant whose resourceIds list has a hole is never given an inherited resource id", () => {
    plantData("0", "*");
    const resourceIds = new Array<string>(1);
    let decision = "deny";
    try {
      decision = authorizeOmegaOperation(
        { id: "p", roles: ["operator"] },
        { action: "promote", resource: "release", resourceId: "rel-9" },
        { roles: [{ role: "operator", grants: [{ resource: "release", actions: ["promote"], resourceIds }] }] }
      ).decision;
    } catch {
      decision = "deny";
    }
    expect(decision).toBe("deny");
  });

  it("a grant whose resourceIds list has a hole is never given the requested id from Object.prototype (ruling 438, m17b)", () => {
    plantData("0", "rel-9");
    const resourceIds = new Array<string>(1);
    let decision = "deny";
    try {
      decision = authorizeOmegaOperation(
        { id: "p", roles: ["operator"] },
        { action: "promote", resource: "release", resourceId: "rel-9" },
        { roles: [{ role: "operator", grants: [{ resource: "release", actions: ["promote"], resourceIds }] }] }
      ).decision;
    } catch {
      decision = "deny";
    }
    expect(decision).toBe("deny");
  });

  it("control: a JSON-merge plant really reaches Object.prototype", () => {
    plantByJsonMerge(`{"__proto__":{"omegaConformanceProbe":"planted"}}`);
    expect(({} as Record<string, unknown>).omegaConformanceProbe).toBe("planted");
  });

  it("control: a dense list still works", () => {
    const got = authorizeOmegaOperation(
      { id: "p", roles: ["viewer"] },
      { action: "read", resource: "agent" },
      { roles: [{ role: "viewer", grants: [{ resource: "agent", actions: ["read"] }] }] }
    );
    expect(got.decision).toBe("allow");
  });
});
