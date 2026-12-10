// Process helpers for conformance-report.ts, kept out of the page: run the built `omega` CLI, the
// repository's TypeScript compiler, and node, each in a directory you choose.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

// The docs snippet runner and the page's output-of command both run from the repository root.
const CLI = resolve("packages/cli/dist/index.js");
const TSC = createRequire(import.meta.url).resolve("typescript/bin/tsc");
const TYPES = resolve("node_modules/@types");

/** `omega <args>` with `cwd` as the working directory. */
export function omega(cwd: string, ...args: string[]) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8" });
}

/**
 * `tsc -p tsconfig.json` in `cwd`: what the generated package's `npm run build` runs. The package's
 * `@types/node` devDependency is linked from this repository's node_modules, standing in for
 * `npm install`.
 */
export function tsc(cwd: string) {
  mkdirSync(join(cwd, "node_modules"), { recursive: true });
  if (!existsSync(join(cwd, "node_modules", "@types"))) symlinkSync(TYPES, join(cwd, "node_modules", "@types"), "dir");
  return spawnSync(process.execPath, [TSC, "-p", "tsconfig.json"], { cwd, encoding: "utf8" });
}

/** `node <args>` in `cwd`, with extra environment variables. */
export function node(cwd: string, args: readonly string[], env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env }
  });
}
