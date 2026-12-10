// @omega/core - publish-readiness metadata gate.
//
// Status: publish-ready, not published (same contract as
// @omega/sdk — see docs/maintainers/SDK-PUBLISHING.md). This suite locks both
// halves of that contract:
//   1. Static publish hygiene that must hold forever: license file present + referenced, a strict
//      files whitelist (no src/tests/docs ship), every exports entry resolving to real built
//      artifacts in dist, and repository/homepage/engines metadata for provenance-ready
//      publication.
//   2. The fail-closed gate: while the registry coordinates are not publishable — the npm name
//      `@omega/core` is held by an unrelated third party (`@omega/core@0.0.1-alpha.7` on the
//      public registry, verified 2026-08-06) — the package MUST stay "private": true so
//      `npm publish` refuses to run. The owner's rename/publish step deliberately updates this
//      test together with the manifest.

import { existsSync, readFileSync, readdirSync } from "node:fs";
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

  it("ships only dist, the reference provisioner, README.md and LICENSE — no source, tests or docs", () => {
    // The reference provisioner joined this whitelist deliberately in 709c1d77, for the
    // agent-in-machine plane. `omega-machine-provisioner/v1` is an EXECUTABLE protocol: the machine
    // plane never imports a cloud SDK, it runs a provisioner binary over a stdin/stdout JSON contract.
    // `src/` does not resolve this path programmatically — the machine-plane module headers
    // (`harness-os/machine/index.ts`, `harness-os/machine/machine-exec-provider.ts`) promise
    // operators the working reference ships WITH the package, and a published protocol whose only
    // runnable example is missing is a protocol nobody can adopt. Only the script ships, named as a
    // file (2f09c1c09): the machine-image Dockerfile beside it builds from the monorepo and cannot
    // work from an install, and the script takes its image from the spec, not from that file.
    // Nothing else may join this list.
    expect(manifest.files).toEqual(["dist", "provisioners/docker-machine.mjs", "README.md", "LICENSE"]);
  });

  it("ships each provisioner entry as one existing runtime file, never the directory or its machine images", () => {
    const entries = (manifest.files ?? []).filter((entry) => entry === "provisioners" || entry.startsWith("provisioners/"));
    expect(entries).toEqual(["provisioners/docker-machine.mjs"]);
    for (const entry of entries) {
      expect(entry, `${entry} must name one runtime script, not a directory or an image`).toMatch(/^provisioners\/[\w-]+\.mjs$/);
      expect(existsSync(new URL(entry, PACKAGE_ROOT)), `${entry} must exist`).toBe(true);
    }
  });

  it("keeps the provisioners directory to runtime files only — no tests, docs or fixtures", () => {
    // Only `provisioners/docker-machine.mjs` ships (above); the rest of the directory is the
    // monorepo's reference machine image. This allowlist keeps a stray `.test.ts`, a scratch `.md`
    // or a captured fixture out of the directory, so widening `files` back to the whole directory
    // can never publish one. Adding a genuinely new provisioner asset is a deliberate edit here.
    const SHIPPED_PROVISIONER_FILES = [
      "docker-machine.mjs",
      "machine-images/omega-agent.Dockerfile",
      "machine-images/omega-agent.Dockerfile.dockerignore"
    ];
    const walk = (relative: string): string[] => {
      const found: string[] = [];
      for (const entry of readdirSync(new URL(relative, PACKAGE_ROOT), { withFileTypes: true })) {
        const child = `${relative}/${entry.name}`;
        if (entry.isDirectory()) found.push(...walk(child));
        else found.push(child);
      }
      return found;
    };
    const shipped = walk("provisioners")
      .map((entry) => entry.slice("provisioners/".length))
      .sort();
    expect(shipped).toEqual([...SHIPPED_PROVISIONER_FILES].sort());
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
          `${subpath} target ${target} is missing — run \`pnpm --filter @omega/core build\` (dist must exist before pack/publish)`
        ).toBe(true);
      }
    }
  });

  it("carries provenance-ready repository metadata", () => {
    expect(manifest.repository?.type).toBe("git");
    expect(manifest.repository?.url).toBe("git+https://github.com/future-agi/omega.git");
    expect(manifest.repository?.directory).toBe("packages/core");
    expect(manifest.homepage).toContain("github.com/future-agi/omega");
    expect(manifest.bugs).toContain("github.com/future-agi/omega");
  });

  it("declares a node engine floor and public scoped access for the eventual publish", () => {
    expect(manifest.engines?.node).toBeDefined();
    expect(manifest.publishConfig?.access).toBe("public");
  });

  it("never carries a workspace: protocol dependency on anything outside this workspace", () => {
    // The hygiene rule is unchanged for EXTERNAL dependencies: a range only this repo can resolve
    // must never ship. A `workspace:` dep on a sibling package IN this monorepo is a different
    // class — pnpm rewrites it to the sibling's real version at pack/publish time, so consumers
    // receive an ordinary semver range. `@omega/memory` joined as `workspace:*` with the 2026-08
    // package extraction; pin the allowance to "the sibling exists in this workspace and carries
    // that name", so a typo'd or genuinely external workspace: dep still fails here.
    const packagesDir = new URL("../", PACKAGE_ROOT);
    const workspaceNames = new Set(
      readdirSync(packagesDir)
        .map((entry) => {
          try {
            return (JSON.parse(readFileSync(new URL(`${entry}/package.json`, packagesDir), "utf8")) as { name?: string }).name;
          } catch {
            return undefined;
          }
        })
        .filter((name): name is string => typeof name === "string"),
    );
    for (const [dep, range] of Object.entries(manifest.dependencies ?? {})) {
      if (!range.startsWith("workspace:")) continue;
      expect(
        workspaceNames.has(dep),
        `dependency ${dep} uses the workspace: protocol but is not a package in this workspace — ` +
          `publishing would ship a range consumers cannot resolve`,
      ).toBe(true);
    }
  });

  it("uses a semver version", () => {
    expect(manifest.version).toMatch(/^\d+\.\d+\.\d+(?:-.+)?$/);
  });
});

describe("fail-closed gate (owner removes these together at publish time)", () => {
  it("stays private while the registry coordinates are not publishable", () => {
    const nameIsThirdPartyHeld = manifest.name === "@omega/core" || manifest.name.startsWith("@omega/");
    if (nameIsThirdPartyHeld) {
      expect(
        manifest.private,
        "name is still the third-party-held @omega/core — the package MUST stay private so " +
          "`npm publish` fails closed. See docs/maintainers/SDK-PUBLISHING.md."
      ).toBe(true);
    }
  });

  it("still carries the pre-rename registry name the owner must change", () => {
    // Tripwire: the npm @omega/core name is published by an unrelated third party, so publishing
    // under it is impossible. The owner's namespace decision updates this value AND this
    // assertion (same atomic rename step as @omega/sdk).
    expect(manifest.name).toBe("@omega/core");
  });
});
