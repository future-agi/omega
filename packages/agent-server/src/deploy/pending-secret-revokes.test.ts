import { describe, expect, it } from "vitest";
import { parseDeploymentView } from "./protocol.js";

// The control plane's optional `pendingSecretRevokes` on every deployment view (fidep EE READY 4d4694e8; wire doc lines
// 180-198): how many earlier deploy-time secret credentials it is still revoking, a count only, absent when none.
const base = { id: "d1", name: "demo", revision: 2, status: "live", url: "http://127.0.0.1:4200", studioUrl: null, message: null };

describe("pendingSecretRevokes", () => {
  it("keeps a count of one or more", () => {
    expect(parseDeploymentView({ ...base, pendingSecretRevokes: 1 }).pendingSecretRevokes).toBe(1);
    expect(parseDeploymentView({ ...base, pendingSecretRevokes: 3200 }).pendingSecretRevokes).toBe(3200);
  });

  it("leaves out anything that is not a whole number of at least one, and an absent field stays absent", () => {
    for (const value of [0, -1, 1.5, "3", null, true, [2], { n: 2 }, Number.NaN, Number.MAX_SAFE_INTEGER + 2]) {
      expect(Object.hasOwn(parseDeploymentView({ ...base, pendingSecretRevokes: value }), "pendingSecretRevokes"), JSON.stringify(value)).toBe(false);
    }
    expect(Object.hasOwn(parseDeploymentView(base), "pendingSecretRevokes")).toBe(false);
  });

  it("never reads it from Object.prototype", () => {
    const proto = Object.prototype as Record<string, unknown>;
    proto.pendingSecretRevokes = 7;
    try {
      expect(Object.hasOwn(parseDeploymentView({ ...base }), "pendingSecretRevokes")).toBe(false);
    } finally {
      delete proto.pendingSecretRevokes;
    }
  });
});
