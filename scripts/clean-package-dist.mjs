#!/usr/bin/env node

import { readFileSync, rmSync } from "node:fs";
import path from "node:path";

import { withFilesystemRetry } from "./lib/dist-publish.mjs";

const packageRoot = process.cwd();
const manifestPath = path.join(packageRoot, "package.json");

let manifest;
try {
  manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
} catch (error) {
  const detail = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Cannot clean package output without a valid package.json: ${detail}\n`);
  process.exit(1);
}

if (
  manifest === null ||
  typeof manifest !== "object" ||
  Array.isArray(manifest) ||
  typeof manifest.name !== "string" ||
  manifest.name.trim() === ""
) {
  process.stderr.write("Cannot clean package output without a named package.json.\n");
  process.exit(1);
}

const resolvedRoot = path.resolve(packageRoot);
const distPath = path.join(resolvedRoot, "dist");
// Fail closed: only ever delete `<pkg>/dist` — refuse if the package root is the filesystem
// root or the resolved dist path is not directly inside the package directory.
if (
  resolvedRoot === path.parse(resolvedRoot).root ||
  path.dirname(distPath) !== resolvedRoot
) {
  process.stderr.write(`Refusing to remove unexpected dist path: ${distPath}\n`);
  process.exit(1);
}

// A reader with the tree open makes removal report ENOTEMPTY/EBUSY rather than finishing, and dying
// there leaves a HALF-deleted dist — the worst of both states. Retry until the reader lets go
// (OMEGA-QA-022).
//
// Note what this script is and is not: it removes output, which is inherently destructive to anyone
// importing it. `build-package-dist.mjs` is what a build should use — it never takes `dist` away at
// all. This one stays for the cases that genuinely want the directory gone.
withFilesystemRetry(
  () => rmSync(distPath, { recursive: true, force: true }),
  `removing ${distPath}`
);
