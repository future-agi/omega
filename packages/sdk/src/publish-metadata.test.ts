// @omega/sdk - publish-readiness metadata gate.
//
// Status: publish-ready, not published. This suite locks both halves
// of that contract:
//   1. Static publish hygiene that must hold forever: license file present + referenced, a strict
//      files whitelist (no src/tests/examples ship), exports entries whose types + JS targets all
//      exist in dist, and repository/homepage/engines metadata for provenance-ready publication.
//   2. The fail-closed gate: while the registry coordinates are not publishable — the @omega/* npm
//      names belong to third parties and the @omega/core dependency is the workspace: protocol —
//      the package MUST stay "private": true so `npm publish` refuses to run. The owner's
//      rename/publish step deliberately updates this test together with the manifest.
//      See docs/maintainers/SDK-PUBLISHING.md.

import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const PACKAGE_ROOT = new URL("../", import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("package.json", PACKAGE_ROOT), "utf8")) as {
  name: string;
  version: string;
  private?: boolean;
  license?: string;
  files?: string[];
  exports?: Record<string, Record<string, string>>;
  dependencies?: Record<string, string>;
  engines?: Record<string, string>;
  publishConfig?: Record<string, string>;
  repository?: { type?: string; url?: string; directory?: string };
  homepage?: string;
  bugs?: string;
};

const inPackage = (path: string): boolean => existsSync(new URL(path, PACKAGE_ROOT));

describe("publish hygiene (must hold before and after publication)", () => {
  it("declares Apache-2.0 and ships the license file it references", () => {
    expect(manifest.license).toBe("Apache-2.0");
    expect(inPackage("LICENSE")).toBe(true);
    const licenseText = readFileSync(new URL("LICENSE", PACKAGE_ROOT), "utf8");
    expect(licenseText).toContain("Apache License");
    expect(manifest.files).toContain("LICENSE");
  });

  it("ships only dist, README.md and LICENSE — no source, tests or examples", () => {
    expect(manifest.files).toEqual(["dist", "README.md", "LICENSE"]);
  });

  it("resolves every exports entry to real built artifacts (types + runtime)", () => {
    const entries = Object.entries(manifest.exports ?? {});
    expect(entries.length).toBeGreaterThan(0);
    for (const [subpath, conditions] of entries) {
      expect(conditions.types, `${subpath} must expose a types condition`).toBeDefined();
      const jsConditions = Object.keys(conditions).filter((key) => key !== "types");
      expect(jsConditions.length, `${subpath} must expose exactly one JS condition`).toBe(1);
      for (const target of Object.values(conditions)) {
        expect(
          inPackage(target),
          `${subpath} target ${target} is missing — run \`pnpm --filter @omega/sdk build\` (dist must exist before pack/publish)`
        ).toBe(true);
      }
    }
  });

  it("carries provenance-ready repository metadata", () => {
    expect(manifest.repository?.type).toBe("git");
    expect(manifest.repository?.url).toBe("git+https://github.com/future-agi/omega.git");
    expect(manifest.repository?.directory).toBe("packages/sdk");
    expect(manifest.homepage).toContain("github.com/future-agi/omega");
    expect(manifest.bugs).toContain("github.com/future-agi/omega");
  });

  it("declares a node engine floor and public scoped access for the eventual publish", () => {
    expect(manifest.engines?.node).toBeDefined();
    expect(manifest.publishConfig?.access).toBe("public");
  });

  it("uses a semver version", () => {
    expect(manifest.version).toMatch(/^\d+\.\d+\.\d+(?:-.+)?$/);
  });
});

describe("fail-closed gate (owner removes these together at publish time)", () => {
  it("stays private while the registry coordinates are not publishable", () => {
    const nameIsThirdPartyScope = manifest.name.startsWith("@omega/");
    const depIsWorkspaceProtocol = manifest.dependencies?.["@omega/core"] === "workspace:*";
    if (nameIsThirdPartyScope || depIsWorkspaceProtocol) {
      expect(
        manifest.private,
        "name still uses the third-party-held @omega/* scope or the workspace:* dep — " +
          "the package MUST stay private so `npm publish` fails closed. " +
          "See docs/maintainers/SDK-PUBLISHING.md."
      ).toBe(true);
    }
  });

  it("still carries the pre-rename workspace coordinates the owner must change", () => {
    // Tripwire: the npm @omega/* names are held by third parties, so publishing under them is
    // impossible. The owner's namespace decision updates these values AND this assertion.
    expect(manifest.name).toBe("@omega/sdk");
    expect(manifest.dependencies?.["@omega/core"]).toBe("workspace:*");
  });
});
