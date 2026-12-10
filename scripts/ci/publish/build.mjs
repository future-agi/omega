#!/usr/bin/env node
// The build job of publish.yml: the release artifacts under their published names, from the tag's
// clean checkout, with no token and no write scope. It runs the release packaging's documented
// steps (scripts/release/README.md). No Python distribution is built.
//
//   node scripts/ci/publish/build.mjs --version <x.y.z> --out <dir>
//
// It fails closed when the release packaging (scripts/release/build-release.mjs and
// release/distribution.json) is not on this line. Exit 0 built; 1 a step failed; 2 usage or no packaging.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseFlags, REPO_ROOT } from "./lib.mjs";

/**
 * The shipped libraries (release/distribution.json ship.libraries). A library nothing in the CLI depends on, such as
 * @omega/sdk, is not built by `--filter @omega/cli...`, and build-release.mjs then refuses its missing dist.
 */
export function shippedLibraries(root = REPO_ROOT) {
  return JSON.parse(readFileSync(join(root, "release", "distribution.json"), "utf8")).ship.libraries;
}

/** The steps, in order, as [label, command, args]. Pure given `libraries`. */
export function buildSteps({ version, out, libraries = shippedLibraries() }) {
  return [
    ["build the CLI, every package it inlines and every shipped library", "pnpm",
      ["--filter", "@omega/cli...", ...libraries.flatMap((name) => ["--filter", `${name}...`]), "--sort", "build"]],
    ["bundle the CLI", "node", ["packages/cli/scripts/bundle.mjs"]],
    ["stage, pack, SBOM and the unsigned provenance statement", "node", ["scripts/release/build-release.mjs", "--out", out, "--version", version, "--public-registry"]],
  ];
}

export const REQUIRED = ["scripts/release/build-release.mjs", "release/distribution.json"];

function main() {
  let flags;
  try {
    flags = parseFlags(process.argv.slice(2), ["version", "out"]);
  } catch (error) {
    console.error(`publish build: ${error.message}`);
    process.exit(2);
  }
  const missing = REQUIRED.filter((path) => !existsSync(join(REPO_ROOT, path)));
  if (missing.length > 0) {
    console.error(`publish build: refused: the release packaging is not on this line (${missing.join(", ")} missing), so nothing can be built under the published names`);
    process.exit(2);
  }
  const out = resolve(flags.out);
  mkdirSync(out, { recursive: true });
  for (const [label, command, args] of buildSteps({ version: flags.version, out })) {
    if (args[0] === "scripts/release/build-release.mjs") {
      // The release is built only from the tag's exact bytes: name any file an earlier step changed or
      // left behind, instead of build-release.mjs's bare count.
      const status = spawnSync("git", ["status", "--porcelain", "--untracked-files=normal"], { cwd: REPO_ROOT, encoding: "utf8" });
      const changed = status.stdout.split("\n").filter((line) => line.trim());
      if (status.status !== 0 || changed.length > 0) {
        console.error(`publish build: refused: the checkout is not the tag's clean tree before packing (${status.status !== 0 ? status.stderr.trim() : changed.join("; ")})`);
        process.exit(1);
      }
    }
    console.log(`publish build: ${label}: ${command} ${args.join(" ")}`);
    const baseNodeOptions = process.env.NODE_OPTIONS ?? "";
    const nodeOptions = baseNodeOptions.includes("--max-old-space-size")
      ? baseNodeOptions
      : `${baseNodeOptions} --max-old-space-size=6144`.trim();
    const result = spawnSync(command, args, {
      cwd: REPO_ROOT,
      stdio: "inherit",
      env: { ...process.env, NODE_OPTIONS: nodeOptions, OMEGA_RELEASE_VERSION: flags.version }
    });
    if (result.status !== 0) {
      console.error(`publish build: ${label} failed (exit ${result.status ?? result.signal})`);
      process.exit(1);
    }
  }
  console.log(`publish build: release ${flags.version} in ${out}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
