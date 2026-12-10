// The released CLI inlines `pg` into its bundle (postgres-connection.ts imports it by a static literal), so the
// Postgres run store needs the driver whenever Studio is installed. Studio's manifest therefore lists `pg` as a hard
// dependency, with the same range the lockfile resolves, and never under optionalDependencies.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STUDIO = path.resolve(HERE, "..");
const REPO = path.resolve(STUDIO, "..", "..");

interface Manifest {
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly optionalDependencies?: Readonly<Record<string, string>>;
}

const manifest = JSON.parse(readFileSync(path.join(STUDIO, "package.json"), "utf8")) as Manifest;

/** The lines of one importer's block in pnpm-lock.yaml (two-space indented key, up to the next importer). */
function importerBlock(lockfile: string, importer: string): string {
  const lines = lockfile.split("\n");
  const start = lines.indexOf(`  ${importer}:`);
  if (start < 0) throw new Error(`pnpm-lock.yaml has no importer ${importer}`);
  const end = lines.findIndex((line, index) => index > start && /^ {2}\S/u.test(line));
  return lines.slice(start, end < 0 ? undefined : end).join("\n");
}

/** The lines of one dependency field inside an importer block (four-space indented key, up to the next field). */
function fieldBlock(block: string, field: string): string {
  const lines = block.split("\n");
  const start = lines.indexOf(`    ${field}:`);
  if (start < 0) return "";
  const end = lines.findIndex((line, index) => index > start && /^ {4}\S/u.test(line));
  return lines.slice(start, end < 0 ? undefined : end).join("\n");
}

describe("Studio's manifest declares pg as a hard dependency", () => {
  it("lists pg under dependencies, at the range the lockfile resolves", () => {
    expect(manifest.dependencies?.pg).toBe("^8.23.1");
  });

  it("does not list pg under optionalDependencies", () => {
    expect(manifest.optionalDependencies?.pg).toBeUndefined();
  });

  it("is locked as a dependency of packages/studio, not an optional one, at the same version", () => {
    const block = importerBlock(readFileSync(path.join(REPO, "pnpm-lock.yaml"), "utf8"), "packages/studio");
    expect(fieldBlock(block, "dependencies")).toMatch(/^ {6}pg:\n {8}specifier: \^8\.23\.1\n {8}version: 8\.23\.1$/mu);
    expect(fieldBlock(block, "optionalDependencies")).not.toMatch(/\bpg:/u);
  });
});
