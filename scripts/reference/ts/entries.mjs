/**
 * Package discovery: which packages exist and which source file each `exports` subpath resolves to.
 * Generic over any workspace (Omega's `packages/*`, a platform repo's `typescript/packages/*`).
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { moduleSlug, packageSlug } from "../model/ids.mjs";
import { isInternalPackageDir } from "../../lib/internal-packages.mjs";

const SOURCE_EXT = /\.(ts|tsx|mts|cts)$/;

/** The condition target of an `exports` value (string or conditions object). */
function targetOf(value) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    for (const key of ["types", "import", "node", "default"]) {
      const t = targetOf(value[key]);
      if (t) return t;
    }
  }
  return undefined;
}

/** All `target` candidates in priority order: a hand-written `.d.ts` that exists, then dist -> src. */
function sourceFor(pkgDir, value) {
  const candidates = [];
  if (value && typeof value === "object") {
    if (typeof value.types === "string") candidates.push(value.types);
    for (const key of ["import", "node", "default"]) {
      const t = targetOf(value[key]);
      if (t) candidates.push(t);
    }
  } else if (typeof value === "string") candidates.push(value);
  for (const target of candidates) {
    const direct = path.join(pkgDir, target);
    if (/\.d\.ts$/.test(target) && !/^\.\/dist\//.test(target) && existsSync(direct)) return direct;
    if (!/\.(m?js|d\.ts)$/.test(target)) continue;
    const rel = target.replace(/^\.\//, "").replace(/^dist\//, "src/").replace(/\.d\.ts$/, ".ts").replace(/\.m?js$/, ".ts");
    for (const c of [rel, rel.replace(/\.ts$/, ".tsx"), rel.replace(/\.ts$/, "/index.ts")]) {
      const abs = path.join(pkgDir, c);
      if (existsSync(abs) && statSync(abs).isFile()) return abs;
    }
  }
  return undefined;
}

export function listPackageDirs(repoRoot, packageDirs) {
  if (packageDirs) return packageDirs.map((d) => path.resolve(repoRoot, d));
  const base = path.join(repoRoot, "packages");
  if (!existsSync(base)) return [];
  // The internal, unpublished packages (scripts/lib/internal-packages.mjs) have no public reference.
  return readdirSync(base)
    .filter((d) => !isInternalPackageDir(d))
    .sort()
    .map((d) => path.join(base, d))
    .filter((d) => existsSync(path.join(d, "package.json")));
}

/**
 * Read one package. Returns `{ name, slug, dir, manifest, entries, assets, diagnostics }` where each
 * entry is `{ subpath, slug, importPath, file }`. A subpath that does not resolve to TypeScript source
 * and is not a data file is reported as an `unresolved-entry` diagnostic.
 */
export function readPackage(pkgDir) {
  const manifest = JSON.parse(readFileSync(path.join(pkgDir, "package.json"), "utf8"));
  const exportsMap = typeof manifest.exports === "string" ? { ".": manifest.exports } : (manifest.exports ?? {});
  const entries = [];
  const assets = [];
  const diagnostics = [];
  for (const subpath of Object.keys(exportsMap).sort()) {
    const value = exportsMap[subpath];
    const importPath = subpath === "." ? manifest.name : `${manifest.name}/${subpath.replace(/^\.\//, "")}`;
    if (subpath.includes("*")) {
      diagnostics.push({ code: "wildcard-export", message: `Export pattern ${subpath} is not enumerated.`, path: importPath });
      continue;
    }
    const file = sourceFor(pkgDir, value);
    if (file && SOURCE_EXT.test(file)) {
      entries.push({ subpath, slug: moduleSlug(subpath), importPath, file });
      continue;
    }
    const target = targetOf(value);
    if (typeof target === "string" && /\.(json|css|txt|md|wasm)$/.test(target)) {
      assets.push({ exportPath: subpath, path: target.replace(/^\.\//, ""), mediaType: target.endsWith(".json") ? "application/json" : undefined });
    } else {
      diagnostics.push({ code: "unresolved-entry", message: `Export ${subpath} does not resolve to TypeScript source.`, path: importPath });
    }
  }
  return { name: manifest.name, slug: packageSlug(manifest.name), dir: pkgDir, manifest, entries, assets, diagnostics };
}
