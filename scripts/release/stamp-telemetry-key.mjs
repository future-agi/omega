#!/usr/bin/env node
// Apply the telemetry build defines to the compiled tsc output. tsc output gets no esbuild `define`, so this
// applies the same define the CLI bundle uses (packages/cli/scripts/bundle.mjs) to the compiled modules that read
// it: the @omega/core telemetry defaults (the published libraries) and the CLI telemetry config (the container
// images run the CLI from its tsc output, not from the bundle).
//
//   OMEGA_POSTHOG_KEY=... OMEGA_POSTHOG_HOST=... node scripts/release/stamp-telemetry-key.mjs
//
// The values come from the environment only (a release workflow passes repository variables). They are never
// printed and never written to a tracked file: dist/ is git-ignored. Unset values bake in empty strings, which
// keeps telemetry a no-op unless the user sets OMEGA_POSTHOG_KEY at run time.
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** The compiled modules whose two build-time identifiers this replaces, relative to the repository root. */
export const COMPILED_FILES = [
  // packages/core/src/oss-telemetry/build-defaults.ts
  path.join("packages", "core", "dist", "oss-telemetry", "build-defaults.js"),
  // packages/cli/src/telemetry/config.ts
  path.join("packages", "cli", "dist", "telemetry", "config.js"),
];

/** The esbuild `define` map for the given environment. Pure. */
export function telemetryDefines(env) {
  return {
    __OMEGA_BUILD_POSTHOG_KEY__: JSON.stringify((env.OMEGA_POSTHOG_KEY ?? "").trim()),
    __OMEGA_BUILD_POSTHOG_HOST__: JSON.stringify((env.OMEGA_POSTHOG_HOST ?? "").trim()),
    // Set by scripts/ci/publish/build.mjs. Unset, core reads the version from its own package.json.
    __OMEGA_BUILD_VERSION__: JSON.stringify((env.OMEGA_RELEASE_VERSION ?? "").trim()),
  };
}

/** Rewrite every compiled module in place. Returns whether a non-empty key was set. */
export async function stampTelemetryDefaults({
  repoRoot = REPO_ROOT,
  env = process.env,
  esbuild,
  files = COMPILED_FILES,
} = {}) {
  const targets = files.map((relative) => ({ relative, file: path.join(repoRoot, relative) }));
  for (const { relative, file } of targets) {
    if (!existsSync(file)) throw new Error(`${relative} is not built; build its package first`);
  }
  for (const { relative, file } of targets) {
    const source = await readFile(file, "utf8");
    const { code } = await esbuild.transform(source, {
      loader: "js",
      format: "esm",
      target: "node22",
      define: telemetryDefines(env),
    });
    if (/__OMEGA_BUILD_(?:POSTHOG_KEY|POSTHOG_HOST|VERSION)__/.test(code))
      throw new Error(`${relative} still names a build-time identifier after the define`);
    await writeFile(file, code);
  }
  return { keyBaked: (env.OMEGA_POSTHOG_KEY ?? "").trim().length > 0 };
}

/** esbuild from @omega/cli's declared devDependency, as the CLI bundle resolves it. */
export async function loadEsbuild(repoRoot = REPO_ROOT) {
  const resolved = createRequire(path.join(repoRoot, "packages", "cli", "package.json")).resolve(
    "esbuild",
  );
  return import(pathToFileURL(resolved).href);
}

async function main() {
  const { keyBaked } = await stampTelemetryDefaults({ esbuild: await loadEsbuild() });
  console.log(
    `stamp-telemetry-key: stamped ${COMPILED_FILES.length} compiled telemetry modules (key set: ${keyBaked ? "yes" : "no"})`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`stamp-telemetry-key: ${error.message}`);
    process.exit(1);
  });
}
