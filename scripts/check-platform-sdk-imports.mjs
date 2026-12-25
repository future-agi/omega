// Fails when Omega imports or depends on the Future AGI platform SDK (`fi` from PyPI `futureagi`, npm
// `@future-agi/sdk`). Omega is the framework; the platform's clients (deployments, sandboxes, runs,
// connectors, keys, datasets) live in that SDK, and Omega reaches the platform only by pointing at it
// (docs/public-docs/deploy/managed-offering.md), never by importing it.
//
// Every tracked file is read, so there is no hand-picked list:
//   - JavaScript and TypeScript: import, export-from, dynamic import() and require() specifiers, from the
//     TypeScript parser, so a name in a string or a comment is not an import;
//   - Python: `import fi`, `import fi.x`, `import a, fi` and `from fi[.x] import ...` statements;
//   - manifests: package.json dependency fields, and `futureagi` requirements in pyproject.toml and
//     requirements*.txt.
// The one shape the boundary allows is an adapter that loads the SDK lazily as an optional peer. Record such
// a file in ALLOWED with its reason; there is none today.
//
//   node scripts/check-platform-sdk-imports.mjs          # exit 1 on any import or dependency

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { namedModules } from "./lib/module-specifiers.mjs";

export const NPM_PACKAGE = "@future-agi/sdk";
export const PYPI_PACKAGE = "futureagi";
/** Files allowed to load the platform SDK: `{ path, reason }`. Only a lazily loaded optional-peer adapter qualifies. */
export const ALLOWED = [];

const SCRIPT_FILE = /\.(?:[cm]?[jt]s|tsx|jsx)$/u;
const PYTHON_FILE = /\.pyi?$/u;
const REQUIREMENTS_FILE = /(?:^|\/)requirements[^/]*\.txt$/u;
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const PYPI_REQUIREMENT = /^futureagi(?:\s*\[[^\]]*\])?\s*(?:[<>=!~;@]|$)/u;

const isNpmPackage = (specifier) => specifier === NPM_PACKAGE || specifier.startsWith(`${NPM_PACKAGE}/`);
const isFiModule = (name) => name === "fi" || name.startsWith("fi.");

/** Tracked files under `root`, repository-relative. */
export function trackedFiles(root) {
  const listed = spawnSync("git", ["-C", root, "ls-files", "-z"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  return listed.stdout.split("\0").filter(Boolean);
}

/** Module specifiers a JavaScript or TypeScript source imports, exports from or requires. */
function scriptImports(source, file) {
  return namedModules(source, file).map((entry) => entry.specifier);
}

/** Python modules a source imports, statement by statement (one per line, as Omega's Python is written). */
function pythonImports(source) {
  const names = [];
  for (const line of source.split(/\r?\n/u)) {
    const from = /^\s*from\s+([\w.]+)\s+import\b/u.exec(line);
    if (from) { names.push(from[1]); continue; }
    const plain = /^\s*import\s+(.+?)\s*(?:#.*)?$/u.exec(line);
    if (plain) for (const part of plain[1].split(",")) names.push(part.trim().split(/\s+as\s+/u)[0].trim());
  }
  return names;
}

/** Requirement strings in a pyproject.toml or requirements file that name the platform SDK's PyPI package. */
function pypiRequirements(file, source) {
  if (REQUIREMENTS_FILE.test(file)) return source.split(/\r?\n/u).map((line) => line.trim()).filter((line) => PYPI_REQUIREMENT.test(line));
  return [...source.matchAll(/"([^"\n]*)"|'([^'\n]*)'/gu)].map((match) => (match[1] ?? match[2]).trim()).filter((value) => PYPI_REQUIREMENT.test(value));
}

/** Every import of, or dependency on, the platform SDK in `files` (repository-relative paths under `root`). */
export function findPlatformSdkUse(root, files) {
  const allowed = new Set(ALLOWED.map((entry) => entry.path));
  const findings = [];
  for (const file of files) {
    if (allowed.has(file)) continue;
    const isScript = SCRIPT_FILE.test(file);
    const isPython = PYTHON_FILE.test(file);
    const isManifest = path.posix.basename(file) === "package.json" || path.posix.basename(file) === "pyproject.toml" || REQUIREMENTS_FILE.test(file);
    if (!isScript && !isPython && !isManifest) continue;
    let source;
    try { source = readFileSync(path.join(root, file), "utf8"); } catch { continue; }
    if (isScript && source.includes(NPM_PACKAGE)) for (const specifier of scriptImports(source, file)) if (isNpmPackage(specifier)) findings.push({ file, what: `imports ${specifier}` });
    if (isPython) for (const name of pythonImports(source)) if (isFiModule(name)) findings.push({ file, what: `imports ${name}` });
    if (path.posix.basename(file) === "package.json") {
      let manifest;
      try { manifest = JSON.parse(source); } catch { continue; }
      for (const field of DEPENDENCY_FIELDS) {
        for (const name of Object.keys(manifest?.[field] ?? {})) if (isNpmPackage(name)) findings.push({ file, what: `${field} names ${name}` });
      }
    } else if (isManifest) {
      for (const requirement of pypiRequirements(file, source)) findings.push({ file, what: `requires ${requirement}` });
    }
  }
  return findings;
}

function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const files = trackedFiles(root);
  const findings = findPlatformSdkUse(root, files);
  if (findings.length > 0) {
    for (const finding of findings) console.error(`${finding.file}: ${finding.what}`);
    console.error(`Omega must not import or depend on the Future AGI platform SDK (${PYPI_PACKAGE} / ${NPM_PACKAGE}); point at it instead (docs/public-docs/deploy/managed-offering.md).`);
    process.exitCode = 1;
    return;
  }
  console.log(`check-platform-sdk-imports: ${files.length} tracked files checked; no import of or dependency on ${PYPI_PACKAGE} (fi) or ${NPM_PACKAGE}.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
