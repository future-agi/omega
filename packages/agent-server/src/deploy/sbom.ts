// The software bill of materials every project image carries: one concern. A small script, run inside the
// image as it is built, lists every package actually installed (name, version, licence) in the serve runtime
// (/srv/omega) and in the project's own dependencies (/srv/omega/app/node_modules), from their package.json
// files, so the list is what the image holds, not what a lockfile promised. pnpm's store layout is walked
// through its real directories; links are not followed, so nothing is counted twice. The deployer reads the
// file back out of the built image and keeps it beside the revision's record.

import { createHash } from "node:crypto";

export const SBOM_FORMAT = "omega-sbom/1";
export const SBOM_DIR_IN_IMAGE = "/srv/omega/sbom";
export const SBOM_FILE_IN_IMAGE = `${SBOM_DIR_IN_IMAGE}/sbom.json`;
/** The collector's file name in a project image's build context. */
export const SBOM_COLLECTOR_FILE = "omega-sbom.mjs";

export interface SbomPackage {
  readonly name: string;
  readonly version: string;
  readonly license: string | null;
  /**
   * Where the package came from: "file", "link", "git", "github", "workspace", "registry" (a plain pnpm registry id: the registry
   * is the project's .npmrc setting, which the image does not carry), a registry host from the package's own `_resolved`/tarball
   * URL, or null (unknown). Absent in an SBOM written before sources were recorded.
   */
  readonly source?: string | null;
}

export interface Sbom {
  readonly format: typeof SBOM_FORMAT;
  /** The Node.js version the image runs. */
  readonly node: string;
  /** The serve runtime: the omega CLI and every package it runs with. */
  readonly runtime: readonly SbomPackage[];
  /** The project's installed dependencies (empty when it installs none). */
  readonly project: readonly SbomPackage[];
}

/** The collector, run with Node inside the image (argument: the runtime directory, default /srv/omega): prints the SBOM as JSON. */
export const SBOM_COLLECTOR = `// Lists the packages installed in this image (written by omega deploy).
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

// What a pnpm store id ("name@<rest>") says about the package's origin; null when it says nothing.
function idSource(id) {
  const at = id.indexOf("@", 1);
  const rest = at < 0 ? "" : id.slice(at + 1);
  for (const kind of ["file", "link", "git", "github"]) if (rest.startsWith(kind + "+") || rest.startsWith(kind + ".com+")) return kind;
  if (rest.startsWith("https+++") || rest.startsWith("http+++")) return rest.slice(rest.indexOf("+++") + 3).split("+")[0].toLowerCase() || null;
  return /^[0-9]/.test(rest) ? "registry" : null;
}

function resolvedSource(value) {
  if (typeof value !== "string") return null;
  if (value.startsWith("file:")) return "file";
  if (value.startsWith("link:")) return "link";
  if (value.startsWith("git+") || value.startsWith("git:") || value.startsWith("github:")) return "git";
  try { const url = new URL(value); return url.protocol === "https:" || url.protocol === "http:" ? url.host.toLowerCase() : null; } catch { return null; }
}

function read(directory, found, fromId) {
  try {
    const pkg = JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8"));
    if (typeof pkg.name === "string" && typeof pkg.version === "string") {
      const source = pkg.private === true ? "workspace" : (fromId ? idSource(fromId) : null) ?? resolvedSource(pkg._resolved);
      found.set(pkg.name + "@" + pkg.version, { name: pkg.name, version: pkg.version, license: typeof pkg.license === "string" ? pkg.license : null, source });
    }
  } catch {}
}

function walk(modules, found, fromId) {
  let names;
  try { names = readdirSync(modules); } catch { return; }
  for (const name of names) {
    if (name === ".bin" || name === ".cache" || name.endsWith(".json") || name.endsWith(".yaml")) continue;
    const full = path.join(modules, name);
    let stat;
    try { stat = lstatSync(full); } catch { continue; }
    if (!stat.isDirectory()) continue;
    if (name === ".pnpm") { for (const id of readdirSync(full)) walk(path.join(full, id, "node_modules"), found, id); continue; }
    if (name.startsWith("@")) { walk(full, found, fromId); continue; }
    read(full, found, fromId);
    walk(path.join(full, "node_modules"), found);
  }
}

function list(roots) {
  const found = new Map();
  for (const root of roots) walk(root, found);
  return [...found.values()].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : a.version < b.version ? -1 : a.version > b.version ? 1 : 0);
}

const base = process.argv[2] || "/srv/omega";
const runtimeRoot = new Map();
read(base, runtimeRoot);
const runtime = [...runtimeRoot.values(), ...list([path.join(base, "node_modules")])];
process.stdout.write(JSON.stringify({ format: "${SBOM_FORMAT}", node: process.versions.node, runtime, project: list([path.join(base, "app", "node_modules")]) }) + "\\n");
`;

/** The project image's instructions that write the SBOM (as root; the image goes back to `node` after). */
export function sbomInstructions(): string[] {
  return [
    `COPY ${SBOM_COLLECTOR_FILE} ${SBOM_DIR_IN_IMAGE}/collect.mjs`,
    "USER root",
    `RUN node ${SBOM_DIR_IN_IMAGE}/collect.mjs > ${SBOM_FILE_IN_IMAGE}`,
    "USER node"
  ];
}

export class SbomError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SbomError";
  }
}

export function parseSbom(text: string): Sbom {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new SbomError("The image's SBOM is not JSON."); }
  const body = value as Partial<Sbom> | null;
  if (body === null || typeof body !== "object" || body.format !== SBOM_FORMAT || typeof body.node !== "string" ||
    !Array.isArray(body.runtime) || !Array.isArray(body.project)) {
    throw new SbomError(`The image's SBOM is not ${SBOM_FORMAT}.`);
  }
  for (const item of [...body.runtime, ...body.project]) {
    if (typeof item?.name !== "string" || typeof item.version !== "string") throw new SbomError("The image's SBOM lists a package without a name and version.");
    if (Object.hasOwn(item, "source") && item.source !== null && typeof item.source !== "string") throw new SbomError("The image's SBOM lists a package whose source is not text.");
  }
  return body as Sbom;
}

export interface SbomSummary {
  /** Where the full list is kept on this machine. */
  readonly file: string;
  readonly sha256: string;
  readonly runtimePackages: number;
  readonly projectPackages: number;
}

export function sbomDigest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
