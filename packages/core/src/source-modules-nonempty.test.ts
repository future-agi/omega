import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

/**
 * Every module `tsc -p tsconfig.json` compiles from `src` must hold at least one statement.
 *
 * An empty `.ts` file is not a no-op: tsc still emits `dist/<name>.js` (`export {};`), its `.d.ts`
 * and both maps, and `"files": ["dist"]` puts all four into the published tarball. That is how a
 * 0-byte `src/eb-research.ts` (added by accident in ca72da672) shipped as four files in
 * `npm pack --dry-run ./packages/core` with nothing behind them.
 *
 * The walk mirrors `tsconfig.json`: `include` is `src/**\/*.ts`, `exclude` is `*.test.ts`,
 * `*.child.ts` and `*.fixture.ts`. Declaration files are skipped (tsc emits nothing for them).
 */
const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
const NOT_COMPILED = [".test.ts", ".child.ts", ".fixture.ts", ".d.ts"];

function compiledModules(): string[] {
  return readdirSync(SRC_DIR, { recursive: true, encoding: "utf8" })
    .map((relative) => relative.split(path.sep).join("/"))
    .filter((relative) => relative.endsWith(".ts") && !NOT_COMPILED.some((suffix) => relative.endsWith(suffix)))
    .sort();
}

/** The text left once comments and whitespace are gone: empty means tsc emits only `export {};`. */
function codeOf(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .trim();
}

describe("core source modules", () => {
  it("finds the modules tsc compiles (the walk is not vacuous)", () => {
    const modules = compiledModules();
    expect(modules).toContain("index.ts");
    expect(modules).not.toContain("source-modules-nonempty.test.ts");
    expect(modules.length).toBeGreaterThan(100);
  });

  it("has no empty or comment-only module that would ship as an empty dist file", () => {
    const empty = compiledModules().filter(
      (relative) => codeOf(readFileSync(path.join(SRC_DIR, relative), "utf8")) === ""
    );
    expect(empty).toEqual([]);
  });
});
