// The Postgres provisioning (postgres-provision.ts) is server-only: it is reachable through the subpath export
// @omega/studio-adapter-bridge/postgres-provision alone, so no bundle that takes the package root (the CLI, serve) carries it.
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as root from "./index.js";

const PACKAGE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGES = path.resolve(PACKAGE, "..");

function sources(directory: string, found: string[] = []): string[] {
  for (const name of readdirSync(directory)) {
    if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
    const file = path.join(directory, name);
    if (statSync(file).isDirectory()) sources(file, found);
    else if (/\.(c|m)?(t|j)sx?$/.test(name)) found.push(file);
  }
  return found;
}

describe("postgres-provision is a server-only subpath", () => {
  it("PROVISION-SUBPATH-EXPORT: package.json exports ./postgres-provision like ./ambient-configurable", () => {
    const manifest = JSON.parse(readFileSync(path.join(PACKAGE, "package.json"), "utf8")) as { exports: Record<string, unknown> };
    expect(manifest.exports["./postgres-provision"]).toEqual({ types: "./dist/postgres-provision.d.ts", import: "./dist/postgres-provision.js" });
  });

  it("PROVISION-NOT-IN-ROOT: the package root re-exports nothing from postgres-provision", () => {
    for (const name of ["provisionDeploymentPostgres", "eraseDeploymentPostgres", "DeploymentPostgresError"]) expect(Object.hasOwn(root, name), name).toBe(false);
    expect(readFileSync(path.join(PACKAGE, "src", "index.ts"), "utf8")).not.toMatch(/postgres-provision/);
  });

  it("PROVISION-NO-OTHER-IMPORTER: nothing under packages/ imports postgres-provision except tests (its own and the ones that act as the platform)", () => {
    const importers = sources(PACKAGES)
      .filter((file) => !/[\\/]studio-adapter-bridge[\\/]src[\\/]postgres-provision[^\\/]*\.test\.ts$/.test(file) && !file.endsWith(path.join("src", "postgres-provision-subpath.test.ts")))
      .filter((file) => file !== path.join(PACKAGE, "src", "postgres-provision.ts"))
      .filter((file) => /(from\s+|import\s*\(\s*|require\s*\(\s*)["'][^"']*postgres-provision(\.js)?["']/.test(readFileSync(file, "utf8")))
      .map((file) => path.relative(PACKAGES, file));
    // Tests in other packages that act as the platform take the subpath export, never a relative path into this package.
    const relative = importers.filter((file) => !file.startsWith(path.join("studio-adapter-bridge", "src") + path.sep)
      && /["']\.{1,2}\/[^"']*postgres-provision(\.js)?["']/.test(readFileSync(path.join(PACKAGES, file), "utf8")));
    expect(relative).toEqual([]);
    for (const file of importers) expect(file, file).toMatch(/\.test\.ts$/);
  });
});
