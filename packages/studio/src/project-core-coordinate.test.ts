import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Same source and exact derivation as scripts/release/coordinates.mjs:178-181. Reading the literal
// also makes this regression apply cleanly on the base: an absent contract is an assertion failure,
// not a missing named export / module-import setup failure.
const resolver = readFileSync(new URL("./module-scope.ts", import.meta.url), "utf8");
const distribution = JSON.parse(readFileSync(new URL("../../../release/distribution.json", import.meta.url), "utf8")) as { names: { npm: string } };

describe("reviewed project-core coordinate", () => {
  it("the exact source literal equals the release coordinate", () => {
    const literal = /export const PUBLISHED_CORE = ("[^"\n]+");/.exec(resolver)?.[1];
    expect(literal === undefined ? undefined : JSON.parse(literal)).toBe(`${distribution.names.npm}-core`);
  });
  it("the resolver does not depend on findPackageJSON or require resolution", () => {
    const start = resolver.indexOf("export const PUBLISHED_CORE = ");
    expect(start).toBeGreaterThanOrEqual(0);
    // The final project-core section includes selection helpers, not just the exported bridge.
    const projectCore = resolver.slice(start);
    expect(projectCore).not.toMatch(/\bfindPackageJSON\b|\bcreateRequire\b|\brequire\s*\.\s*resolve\b/);
    expect(projectCore).toContain('["import"]');
    const bridgeStart = projectCore.indexOf("export async function importProjectDependency(");
    expect(bridgeStart).toBeGreaterThanOrEqual(0);
    const bridge = projectCore.slice(bridgeStart);
    expect(bridge).toContain("selectedCoreSlot(root, workspaceRoot, file, PUBLISHED_CORE)");
    expect(bridge).toContain("selectedCoreSlot(root, workspaceRoot, file, WORKSPACE_CORE)");
    expect(bridge).toContain("projectCoreRootExport(");
  });
});
