#!/usr/bin/env node
// Build every shipped workspace package declared in release/distribution.json
// (ship.cli and all ship.libraries, plus their transitive workspace dependencies)
// in topological order before build-release.mjs stages npm tarballs.

import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DISTRIBUTION_FILE, REPO_ROOT, loadDistribution } from "../release/coordinates.mjs";

export function shippedPackageFilters(configPath = DISTRIBUTION_FILE) {
  const dist = loadDistribution(configPath);
  const packages = [dist.ship.cli, ...dist.ship.libraries];
  const unique = [...new Set(packages)];
  return unique.flatMap((name) => ["--filter", `${name}...`]);
}

export function buildShippedPackages({ configPath = DISTRIBUTION_FILE, cwd = REPO_ROOT } = {}) {
  const filters = shippedPackageFilters(configPath);
  const args = [...filters, "--sort", "build"];
  const res = spawnSync("pnpm", args, {
    cwd,
    stdio: "inherit",
    env: {
      ...process.env,
      NODE_OPTIONS: process.env.NODE_OPTIONS ?? "--max-old-space-size=6144"
    }
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`pnpm ${args.join(" ")} failed with exit code ${String(res.status)}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildShippedPackages();
}
