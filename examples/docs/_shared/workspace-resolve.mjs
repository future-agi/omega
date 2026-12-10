/**
 * Resolve the workspace packages that the repo root does not link.
 *
 * The root `package.json` depends on five `@omega/*` packages, so only those are in the root
 * `node_modules`. A snippet shows `import { runAgent } from "@omega/sdk"`, exactly as a user writes
 * it, and `@omega/sdk` is not one of the five. This module has two consumers:
 *
 * - The snippet runner registers it as a Node module hook (`resolveSync` below with
 *   `module.registerHooks`, or `resolve` with `module.register` on a Node without it). When Node cannot find
 *   an `@omega/*` specifier, the hook resolves it through that package's own `exports` map in
 *   `packages/<dir>/package.json`, to the built file under `dist/`. Linked packages resolve the
 *   normal way, so the hook never changes a specifier that already works.
 * - `scripts/docs/run-snippets.mjs` calls `workspaceExports()` to check that
 *   `examples/docs/tsconfig.json` maps every unlinked export to its `.d.ts`, which is what `tsc`
 *   type-checks against.
 *
 * The internal packages (scripts/lib/internal-packages.mjs) are left out of both: no docs snippet may
 * import one, so their specifiers stay unresolved and the tsconfig maps none of them.
 *
 * Plain JavaScript on purpose: Node loads hook modules on its hooks thread.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isInternalPackageDir } from "../../../scripts/lib/internal-packages.mjs";

const DEFAULT_REPO = fileURLToPath(new URL("../../../", import.meta.url));
const cache = new Map();

function exportTarget(value, conditions) {
  if (typeof value === "string") return value;
  if (value === null || typeof value !== "object") return undefined;
  for (const condition of conditions) {
    if (condition in value) {
      const found = exportTarget(value[condition], conditions);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

/**
 * Every export of every workspace package, keyed by the specifier a user imports.
 *
 * Each value is `{ packageName, packageDir, runtimeFile, typesFile, linked }`, with absolute paths.
 * `linked` is true when the repo root's `node_modules` holds the package, so Node resolves it
 * without help.
 */
export function workspaceExports(repo = DEFAULT_REPO) {
  const cached = cache.get(repo);
  if (cached !== undefined) return cached;
  const map = new Map();
  const packagesDir = join(repo, "packages");
  const dirs = existsSync(packagesDir)
    ? readdirSync(packagesDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !isInternalPackageDir(entry.name))
        .map((entry) => entry.name)
        .sort()
    : [];
  for (const dir of dirs) {
    const manifestPath = join(packagesDir, dir, "package.json");
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (typeof manifest.name !== "string" || !manifest.name.startsWith("@omega/")) continue;
    const exportsField = manifest.exports;
    if (exportsField === null || typeof exportsField !== "object") continue;
    const linked = existsSync(join(repo, "node_modules", ...manifest.name.split("/")));
    for (const [subpath, value] of Object.entries(exportsField)) {
      if (!subpath.startsWith(".") || subpath.includes("*")) continue;
      const runtime = exportTarget(value, ["import", "node", "default"]);
      const types = exportTarget(value, ["types"]);
      if (runtime === undefined) continue;
      const specifier = subpath === "." ? manifest.name : `${manifest.name}${subpath.slice(1)}`;
      map.set(specifier, {
        packageName: manifest.name,
        packageDir: join(packagesDir, dir),
        runtimeFile: join(packagesDir, dir, runtime),
        typesFile: types === undefined ? undefined : join(packagesDir, dir, types),
        linked
      });
    }
  }
  cache.set(repo, map);
  return map;
}

/**
 * The `paths` block `examples/docs/tsconfig.json` must hold: one entry per export of every unlinked
 * package, pointing at its `.d.ts` relative to the tsconfig's directory.
 */
export function expectedTsconfigPaths(repo = DEFAULT_REPO, tsconfigDir = join(DEFAULT_REPO, "examples/docs")) {
  const paths = {};
  for (const [specifier, entry] of workspaceExports(repo)) {
    if (entry.linked || entry.typesFile === undefined) continue;
    paths[specifier] = [relative(tsconfigDir, entry.typesFile).split("\\").join("/")];
  }
  return paths;
}

const PUBLIC_CLI_SPECIFIER = "@future-agi/omega";
const PUBLIC_PACKAGE_PREFIX = "@future-agi/omega-";

function toWorkspaceSpecifier(specifier) {
  if (specifier.startsWith("@omega/")) return specifier;
  if (specifier === PUBLIC_CLI_SPECIFIER) return "@omega/cli";
  if (specifier.startsWith(`${PUBLIC_CLI_SPECIFIER}/`)) return `@omega/cli${specifier.slice(PUBLIC_CLI_SPECIFIER.length)}`;
  if (specifier.startsWith(PUBLIC_PACKAGE_PREFIX)) return `@omega/${specifier.slice(PUBLIC_PACKAGE_PREFIX.length)}`;
  return undefined;
}

/** Where an unlinked `@omega/*` or published `@future-agi/omega*` specifier resolves after Node could not find it; rethrows `error` otherwise. */
function fallback(specifier, error) {
  if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
  const workspaceSpecifier = toWorkspaceSpecifier(specifier);
  if (workspaceSpecifier === undefined) throw error;
  const entry = workspaceExports().get(workspaceSpecifier);
  if (entry === undefined) throw error;
  if (!existsSync(entry.runtimeFile)) {
    throw new Error(
      `${specifier} resolves to ${relative(DEFAULT_REPO, entry.runtimeFile)}, which does not exist. ` +
        "Build the packages first (pnpm build)."
    );
  }
  return { url: pathToFileURL(entry.runtimeFile).href, shortCircuit: true };
}

/** Node module hook (`module.register`, off-thread): resolve an unlinked `@omega/*` specifier through its package's exports. */
export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context);
  } catch (error) {
    return fallback(specifier, error);
  }
}

/** The same hook for `module.registerHooks`, which runs in-thread and resolves synchronously. */
export function resolveSync(specifier, context, nextResolve) {
  try {
    return nextResolve(specifier, context);
  } catch (error) {
    return fallback(specifier, error);
  }
}
