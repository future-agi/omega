#!/usr/bin/env node
// Builds @omega/studio-ui into the directory `--outDir` names: tsc compiles the Node side (where the page is),
// then the page is bundled into `<outDir>/app`. `scripts/build-package-dist.mjs` runs this with a staging
// directory and publishes it whole, so `dist/app` is never missing while a build runs.
//
//   node ../../scripts/build-package-dist.mjs node build/build.mjs

import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildStudioUiApp } from "./app-bundle.mjs";

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const at = process.argv.indexOf("--outDir");
const outDir = at > 0 ? process.argv[at + 1] : undefined;
if (outDir === undefined) {
  process.stderr.write("usage: build.mjs --outDir <dir>\n");
  process.exit(1);
}

const tsc = createRequire(path.join(packageRoot, "package.json")).resolve("typescript/bin/tsc");
const compiled = spawnSync(process.execPath, [tsc, "-p", "tsconfig.json", "--outDir", outDir], { cwd: packageRoot, stdio: "inherit" });
if (compiled.status !== 0) process.exit(compiled.status ?? 1);

try {
  const manifest = await buildStudioUiApp({ packageRoot, appDir: path.join(outDir, "app") });
  const kb = (bytes) => `${(bytes / 1024).toFixed(1)} KB`;
  process.stdout.write(
    `@omega/studio-ui: page built (${manifest.files.length} assets; initial ${kb(manifest.budgets.initialGzipBytes)} gz, agent ${kb(manifest.budgets.agentGzipBytes)} gz, ` +
      `total ${kb(manifest.budgets.totalGzipBytes)} gz)\n`
  );
} catch (error) {
  process.stderr.write(`@omega/studio-ui: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
