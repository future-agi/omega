// Imports only the key builder so it runs without building workspace packages.
import { describe, expect, it } from "vitest";
import { runtimeKey, type RuntimeIdentity } from "./revision-ownership.js";

describe("persisted runtime key bytes", () => {
  it("keeps runtimeKey byte-identical to JSON.stringify of the identity, so stored lease and owner keys still match", () => {
    const identities: RuntimeIdentity[] = [
      { deploymentId: "deployment-a", revision: 1, runtimeId: "runtime-a", incarnation: "incarnation-a" },
      { deploymentId: "déplöy-日本-\u{1f680}", revision: 42, runtimeId: "line sep para", incarnation: "tab\tnl\nnul\u0000" },
      { deploymentId: "quote\"inside", revision: Number.MAX_SAFE_INTEGER - 1, runtimeId: "back\\slash\\\\", incarnation: "{\"key\":\"value\"}" },
      { deploymentId: "lone\ud800surrogate", revision: 7, runtimeId: "__proto__", incarnation: "x".repeat(256) }
    ];
    for (const identity of identities) {
      const { deploymentId, revision, runtimeId, incarnation } = identity;
      expect(runtimeKey(identity)).toBe(JSON.stringify({ deploymentId, revision, runtimeId, incarnation }));
    }
    expect(runtimeKey(undefined)).toBeNull();
  });
});
