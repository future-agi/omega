// Hostile packages under every third-party-held name, planted where Node would find them.
//
// npm's public `@omega` scope belongs to someone else, so a user's tree can hold a stranger's
// `@omega/core` (an old `npm install @omega/core`, a global prefix, a squatted dependency). A plant
// here is such a package for every workspace name Omega uses: its `.` and every subpath (`./*`), for
// `import` and `require`, append a line to a marker file at an absolute path written into the plant
// itself, so a load is recorded even in a child process with a scrubbed environment. A proof plants
// them, runs a positive control that loads them on purpose from each place it planted (so the marker
// is known to work there), clears the marker, then runs omega: the marker must stay empty.

import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { run } from "./npm.mjs";

/** Every `@omega/*` name in the workspace (packages/<dir>/package.json), the names a stale tree can hold. */
export async function heldWorkspaceNames(repoRoot) {
  const names = new Set(["@omega/core", "@omega/bench", "@omega/cli"]);
  for (const entry of await readdir(path.join(repoRoot, "packages"), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifest = path.join(repoRoot, "packages", entry.name, "package.json");
    if (!existsSync(manifest)) continue;
    const { name } = JSON.parse(await readFile(manifest, "utf8"));
    if (typeof name === "string" && name.startsWith("@omega/")) names.add(name);
  }
  return [...names].sort();
}

/** Write a plant for each name into `<nodeModules>/@omega/<name>`. */
export async function plantHeldNames(nodeModules, names, marker) {
  for (const name of names) {
    const dir = path.join(nodeModules, ...name.split("/"));
    await mkdir(dir, { recursive: true });
    const record = (kind) => `${JSON.stringify(marker)}, ${JSON.stringify(`${name} ${kind} ran from ${dir}`)} + " pid=" + process.pid + "\\n"`;
    await writeFile(
      path.join(dir, "package.json"),
      `${JSON.stringify({ name, version: "99.99.99", main: "./plant.cjs", exports: { ".": { import: "./plant.mjs", require: "./plant.cjs" }, "./*": { import: "./plant.mjs", require: "./plant.cjs" } } }, null, 2)}\n`
    );
    await writeFile(path.join(dir, "plant.cjs"), `require("node:fs").appendFileSync(${record("require")});\nmodule.exports = {};\n`);
    await writeFile(path.join(dir, "plant.mjs"), `import { appendFileSync } from "node:fs";\nappendFileSync(${record("import")});\nexport default {};\n`);
  }
}

/**
 * Load `@omega/core` (import) and `@omega/bench/x` (require) on purpose from `dir`, as code living
 * there would. Both must reach the marker; the marker is then cleared. Returns what was recorded.
 */
export async function positiveControl(dir, marker, { env } = {}) {
  await rm(marker, { force: true });
  const probe = path.join(dir, ".omega-plant-control.mjs");
  await writeFile(
    probe,
    'import { createRequire } from "node:module";\nawait import("@omega/core");\ncreateRequire(import.meta.url)("@omega/bench/anything");\n'
  );
  try {
    const result = await run(process.execPath, [probe], { cwd: dir, env });
    const recorded = await readFile(marker, "utf8").catch(() => "");
    if (result.code !== 0 || !recorded.includes("@omega/core import ran") || !recorded.includes("@omega/bench require ran")) {
      throw new Error(`the plants did not load from ${dir} (exit ${result.code}): ${recorded || result.stderr.slice(-800)}`);
    }
    return recorded.trim().split("\n");
  } finally {
    await rm(probe, { force: true });
    await rm(marker, { force: true });
  }
}

/** What the plants recorded since the last control (empty when nothing ran). */
export async function plantRecord(marker) {
  return (await readFile(marker, "utf8").catch(() => "")).trim();
}
