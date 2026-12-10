// CycloneDX 1.5 SBOMs for the staged npm packages.
//
// `npm sbom` reads an installed dependency tree, and the CLI has none: esbuild inlines every Omega
// package and every third-party module. So the CLI's components come from what was actually inlined:
//   - the Node bundle: packages/cli/dist-bundle/bundle-inputs.json (bundle.mjs writes it);
//   - the Studio page it serves (studio-ui's browser bundle, React 18 and the graph libraries): an
//     esbuild metafile pass over the page's entry with the page build's options, accepted only when its
//     output file names (content hashes) equal the shipped asset-manifest.json, so the list describes
//     the exact bytes in the tarball.
// Each input file is traced to the nearest package.json for name, version and license. First-party
// code that is published gets its purl; first-party code that is only inlined gets none (a purl would
// point at a package no registry serves). A library's components are its declared dependencies.

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { npmNameMap, publishedNpmName } from "./coordinates.mjs";

/** `pkg:npm/%40scope/name@1.2.3` (the purl spec encodes the scope's `@`). */
export function npmPurl(name, version) {
  const encoded = name.startsWith("@") ? `%40${name.slice(1)}` : name;
  return `pkg:npm/${encoded}@${version}`;
}

function splitName(name) {
  if (!name.startsWith("@")) return { name };
  const slash = name.indexOf("/");
  return { group: name.slice(0, slash), name: name.slice(slash + 1) };
}

/** A license field as CycloneDX: a single SPDX id, an expression, or a named unknown. */
export function cyclonedxLicense(license) {
  if (typeof license !== "string" || license.trim() === "") return [{ license: { name: "UNKNOWN" } }];
  if (/\s(OR|AND|WITH)\s|[()]/.test(license)) return [{ expression: license }];
  return [{ license: { id: license } }];
}

/** An RFC 4122 UUID derived from content, so the same tarball always gets the same serial number. */
export function contentUuid(seed) {
  const hex = createHash("sha256").update(seed).digest("hex");
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function component(entry, extra = {}) {
  const withPurl = !entry.omega || entry.published;
  const ref = withPurl ? npmPurl(entry.name, entry.version) : `omega-internal:${entry.name}@${entry.version}`;
  return {
    type: "library",
    "bom-ref": ref,
    ...splitName(entry.name),
    version: entry.version,
    ...(withPurl ? { purl: npmPurl(entry.name, entry.version) } : {}),
    licenses: cyclonedxLicense(entry.license),
    ...extra
  };
}

/** The package.json that owns `file`, walking up no further than `stopAt`. */
function owningPackage(file, stopAt) {
  let dir = path.dirname(file);
  while (dir.startsWith(stopAt)) {
    const candidate = path.join(dir, "package.json");
    if (existsSync(candidate)) {
      const manifest = JSON.parse(readFileSync(candidate, "utf8"));
      if (typeof manifest.name === "string" && typeof manifest.version === "string") return manifest;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

/** Group esbuild inputs (paths relative to `baseDir`) by owning package. */
export function componentsFromInputs(dist, { inputs, baseDir, repoRoot, version, relationship }) {
  const shipped = new Set(npmNameMap(dist).keys());
  const byKey = new Map();
  const unowned = [];
  for (const [input, meta] of Object.entries(inputs)) {
    if (input.includes(":")) continue; // a plugin's virtual module (the CLI's empty devtools stub)
    const owner = owningPackage(path.resolve(baseDir, input), repoRoot);
    if (owner === undefined) {
      unowned.push(input);
      continue;
    }
    const omega = owner.name.startsWith("@omega/");
    const name = omega ? publishedNpmName(dist, owner.name) : owner.name;
    const componentVersion = omega ? version : owner.version;
    const key = `${name}@${componentVersion}`;
    const entry = byKey.get(key) ?? { name, version: componentVersion, license: owner.license, omega, published: omega && shipped.has(owner.name), relationship, files: 0, bytes: 0 };
    entry.files += 1;
    entry.bytes += meta.bytes ?? 0;
    byKey.set(key, entry);
  }
  if (unowned.length > 0) throw new Error(`bundled inputs with no owning package.json: ${unowned.slice(0, 5).join(", ")}`);
  return [...byKey.values()];
}

/** What the CLI's Node bundle inlined. */
export async function bundledComponents(dist, { repoRoot, version }) {
  const cliDir = path.join(repoRoot, "packages", "cli");
  const inputsFile = path.join(cliDir, "dist-bundle", "bundle-inputs.json");
  if (!existsSync(inputsFile)) throw new Error(`${inputsFile} is missing: bundle.mjs writes it; re-run node packages/cli/scripts/bundle.mjs`);
  const { inputs } = JSON.parse(await readFile(inputsFile, "utf8"));
  return componentsFromInputs(dist, { inputs, baseDir: cliDir, repoRoot, version, relationship: "inlined-in-cli-bundle" });
}

/**
 * What the Studio page the CLI serves inlined. The pass mirrors the page build
 * (packages/studio-ui/build/app-bundle.mjs) without writing, and is accepted only when the content-hashed
 * output names equal the shipped asset-manifest.json: then the inputs are exactly the shipped page's.
 */
export async function studioPageComponents(dist, { repoRoot, version }) {
  const packageRoot = path.join(repoRoot, "packages", "studio-ui");
  const manifestFile = path.join(packageRoot, "dist", "app", "asset-manifest.json");
  if (!existsSync(manifestFile)) throw new Error(`${manifestFile} is missing; build @omega/studio-ui first`);
  const shippedAssets = JSON.parse(await readFile(manifestFile, "utf8")).files.map((file) => file.name).sort();
  const requireHere = createRequire(path.join(packageRoot, "package.json"));
  const esbuild = await import(pathToFileURL(requireHere.resolve("esbuild")).href);
  const { studioPageEsbuildOptions } = await import(pathToFileURL(path.join(packageRoot, "build", "app-bundle.mjs")).href);
  const { unlinkedStyleCopies } = await import(pathToFileURL(path.join(packageRoot, "build", "page-styles.mjs")).href);
  const outdir = path.join(tmpdir(), "omega-sbom-studio-page");
  const result = await esbuild.build(studioPageEsbuildOptions({ packageRoot, outdir, requireHere, logLevel: "silent", write: false }));
  const outputs = result.metafile.outputs;
  const entryPoint = path.relative(packageRoot, path.join(packageRoot, "src", "app", "main.tsx")).split(path.sep).join("/");
  const entryOutput = Object.entries(outputs).find(([, output]) => output.entryPoint === entryPoint);
  const copies = new Set(entryOutput?.[1]?.cssBundle ? unlinkedStyleCopies(outputs, entryOutput[1].cssBundle) : []);
  const produced = Object.keys(outputs).filter((file) => !copies.has(file)).map((file) => path.basename(file)).sort();
  if (JSON.stringify(produced) !== JSON.stringify(shippedAssets)) {
    throw new Error(
      `the SBOM pass over the Studio page does not reproduce the shipped assets (${produced.join(", ")} vs ${shippedAssets.join(", ")}); ` +
        "align studioPageComponents with packages/studio-ui/build/app-bundle.mjs"
    );
  }
  return componentsFromInputs(dist, { inputs: result.metafile.inputs, baseDir: packageRoot, repoRoot, version, relationship: "inlined-in-studio-page" });
}

/** Merge component lists from several bundles: one entry per name@version, relationships joined. */
export function mergeComponents(...lists) {
  const byKey = new Map();
  for (const entry of lists.flat()) {
    const key = `${entry.name}@${entry.version}`;
    const seen = byKey.get(key);
    if (seen === undefined) byKey.set(key, { ...entry, relationships: [entry.relationship] });
    else {
      seen.files += entry.files ?? 0;
      seen.bytes += entry.bytes ?? 0;
      if (!seen.relationships.includes(entry.relationship)) seen.relationships.push(entry.relationship);
    }
  }
  return [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

/**
 * Build one SBOM. `staged` is a stage result plus its packed tarball facts ({ published, sha256, sha512 }).
 * `components` is [{ name, version, license, omega?, published?, relationships?, files? }].
 */
export function buildSbom({ staged, manifest, components, timestamp, kind }) {
  const root = component({ name: staged.published, version: manifest.version, license: manifest.license, omega: true, published: true }, {
    type: kind === "cli" ? "application" : "library",
    hashes: [
      { alg: "SHA-512", content: staged.sha512 },
      { alg: "SHA-256", content: staged.sha256 }
    ],
    externalReferences: [{ type: "vcs", url: manifest.repository?.url ?? "" }]
  });
  const listed = components
    .filter((entry) => !(entry.name === staged.published && entry.version === manifest.version))
    .map((entry) =>
      component(entry, {
        properties: [
          { name: "omega:relationship", value: (entry.relationships ?? [entry.relationship ?? "dependency"]).join(",") },
          ...(entry.files ? [{ name: "omega:inlined-files", value: String(entry.files) }] : []),
          ...(entry.omega ? [{ name: "omega:first-party", value: entry.published ? "published" : "inlined-only" }] : [])
        ]
      })
    );
  return {
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    serialNumber: `urn:uuid:${contentUuid(`${staged.sha512}:sbom`)}`,
    version: 1,
    metadata: {
      timestamp,
      tools: { components: [{ type: "application", name: "omega-release-sbom", version: "1" }] },
      component: root
    },
    components: listed,
    dependencies: [{ ref: root["bom-ref"], dependsOn: listed.map((entry) => entry["bom-ref"]) }]
  };
}

/**
 * The SBOM components of a staged library: the packages its manifest depends on. `licenseOf(name)` gives
 * a staged dependency's own license (every library dependency is another staged Omega package).
 */
export function libraryComponents(manifest, licenseOf) {
  return Object.entries(manifest.dependencies ?? {}).map(([name, version]) => ({ name, version, license: licenseOf(name), omega: true, published: true, relationship: "dependency" }));
}
