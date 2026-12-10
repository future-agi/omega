import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { isThirdPartyHeldNpmName, parseReleaseIdentity, readReleaseIdentity } from "./release-identity.js";

const STAGED = {
  name: "@futureagi/omega",
  version: "0.1.0",
  omegaRelease: { schemaVersion: 1, published: { cli: "@futureagi/omega", core: "@futureagi/omega-core" } }
};

describe("release identity (the omegaRelease field scripts/release/stage-npm.mjs writes)", () => {
  it("reads the published CLI and core names and the release version", () => {
    expect(parseReleaseIdentity(STAGED)).toEqual({ name: "@futureagi/omega", version: "0.1.0", corePackage: "@futureagi/omega-core" });
  });
  it("fails closed: no field, a malformed field, a bad version, a name mismatch or a held name all read as none", () => {
    expect(parseReleaseIdentity({ name: "@omega/cli", version: "0.1.0" })).toBeUndefined();
    expect(parseReleaseIdentity({ ...STAGED, omegaRelease: "yes" })).toBeUndefined();
    expect(parseReleaseIdentity({ ...STAGED, version: "latest" })).toBeUndefined();
    expect(parseReleaseIdentity({ ...STAGED, name: "@futureagi/other" })).toBeUndefined();
    expect(parseReleaseIdentity({ ...STAGED, omegaRelease: { published: { cli: "@futureagi/omega", sdk: "@omega/sdk" } } })).toBeUndefined();
    expect(parseReleaseIdentity({ ...STAGED, name: "@omega/cli", omegaRelease: { published: { cli: "@omega/cli" } } })).toBeUndefined();
    expect(parseReleaseIdentity(null)).toBeUndefined();
  });
  it("the @omega scope is the third party's", () => {
    expect(isThirdPartyHeldNpmName("@omega/core")).toBe(true);
    expect(isThirdPartyHeldNpmName("@futureagi/omega-core")).toBe(false);
  });
  it("reads only the nearest package.json, so a checkout's manifest stops the walk", () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-release-identity-"));
    try {
      writeFileSync(path.join(root, "package.json"), JSON.stringify(STAGED));
      mkdirSync(path.join(root, "chunks"));
      expect(readReleaseIdentity(path.join(root, "chunks"))?.name).toBe("@futureagi/omega");
      mkdirSync(path.join(root, "inner", "dist"), { recursive: true });
      writeFileSync(path.join(root, "inner", "package.json"), JSON.stringify({ name: "@omega/cli", version: "0.1.0" }));
      expect(readReleaseIdentity(path.join(root, "inner", "dist"))).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
