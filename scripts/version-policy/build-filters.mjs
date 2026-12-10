#!/usr/bin/env node
// The pnpm filters that build every library the API reports cover: one `--filter <name>...` per package in
// release/export-stability.json, so each library is built together with its workspace dependencies and
// `api-reports.mjs --check` finds every declaration on a fresh checkout. The workflow and the maintainers guide run
//
//   node scripts/version-policy/build-filters.mjs --build
//
// which runs `pnpm <filters> --sort build` with an argument list (no shell, so nothing is word-split or expanded).
// Without --build it prints the filters on one line.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { REPO_ROOT, STABILITY_FILE, readJson } from "./lib/policy.mjs";

/** `["--filter", "<name>...", ...]` for every package in the stability file, in its order. */
export function buildFilters(root = REPO_ROOT) {
  const config = readJson(root, STABILITY_FILE);
  return Object.keys(config.packages ?? {}).flatMap((name) => ["--filter", `${name}...`]);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const filters = buildFilters();
  if (filters.length === 0) {
    process.stderr.write(`build-filters: ${STABILITY_FILE} names no package\n`);
    process.exit(2);
  }
  if (process.argv.slice(2).includes("--build")) {
    const result = spawnSync("pnpm", [...filters, "--sort", "build"], { cwd: REPO_ROOT, stdio: "inherit" });
    if (result.error) process.stderr.write(`build-filters: could not run pnpm: ${result.error.message}\n`);
    process.exit(result.status ?? 1);
  }
  process.stdout.write(`${filters.join(" ")}\n`);
}
