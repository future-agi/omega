#!/usr/bin/env node
// The Studio UI package for the platform (Studio slice 1c), checked and, only when asked, published to an
// allowed registry. Dry run by default.
//
//   node scripts/publish-studio-ui.mjs --release <build-release out>/npm             # packing test, no publish
//   OMEGA_PUBLISH_AUTH=<user>:<password> node scripts/publish-studio-ui.mjs \
//     --release <build-release out>/npm --publish --registry http://127.0.0.1:48731/  # loopback or private channel only
//
// The tarball is the one build-release staged from packages/studio-ui under its published name
// (release/distribution.json: `${names.npm}-studio-ui`, @future-agi/omega-studio-ui today; this supersedes
// the `@future-agi/studio-ui` placeholder in the Studio architecture). The packing test installs it into a
// throwaway consumer with no registry at all, imports the ESM, type-checks a consumer against the .d.ts,
// and asserts the file list: nothing outside dist/, LICENSE, README.md and package.json, no workspace:
// range, and every file the shipped asset-manifest.json lists. Publishing goes through publish-local.mjs's
// guard (public registries refused; MANIFEST digests and served integrity checked).

import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { REPO_ROOT, loadDistribution, publishedNpmName, registryVerdict } from "./release/coordinates.mjs";
import { isolatedNpmEnv, npmCommand, run, runChecked } from "./release/lib/npm.mjs";
import { credentialLine } from "./release/publish-local.mjs";

const ALLOWED = [/^package\.json$/, /^README\.md$/, /^LICENSE$/, /^dist\//];

export async function packingTest({ releaseDir, config }) {
  const dist = loadDistribution(config);
  const name = publishedNpmName(dist, "@omega/studio-ui");
  const release = JSON.parse(await readFile(path.join(releaseDir, "MANIFEST.json"), "utf8"));
  const entry = release.packages.find((candidate) => candidate.published === name);
  if (!entry) throw new Error(`${name} is not in the release MANIFEST`);
  const tarball = path.join(releaseDir, entry.tarball);
  if (createHash("sha512").update(await readFile(tarball)).digest("hex") !== entry.sha512) throw new Error(`${entry.tarball} does not match MANIFEST.json`);

  const work = await mkdtemp(path.join(tmpdir(), "omega-studio-ui-pack-"));
  try {
    const listing = (await runChecked("tar", ["-tzf", tarball])).stdout.trim().split("\n").map((line) => line.replace(/^package\//, ""));
    const unexpected = listing.filter((file) => !ALLOWED.some((pattern) => pattern.test(file)));
    if (unexpected.length > 0) throw new Error(`unexpected files in ${entry.tarball}: ${unexpected.join(", ")}`);

    const consumer = path.join(work, "consumer");
    await mkdir(consumer, { recursive: true });
    await writeFile(path.join(consumer, "package.json"), JSON.stringify({ name: "studio-ui-consumer", private: true, type: "module" }));
    // `registry` points nowhere: the tarball must install with no registry at all (no dependencies to fetch).
    const env = await isolatedNpmEnv(path.join(work, "home"), ["registry=http://127.0.0.1:9/"]);
    await runChecked(npmCommand(), ["install", "--offline", "--no-audit", "--no-fund", "--ignore-scripts", tarball], { cwd: consumer, env });
    const installed = path.join(consumer, "node_modules", ...name.split("/"));
    const manifest = JSON.parse(await readFile(path.join(installed, "package.json"), "utf8"));
    if (JSON.stringify(manifest).includes("workspace:")) throw new Error("the installed manifest still has a workspace: range");

    const probe = `import { findStudioUiApp, STUDIO_UI_ASSET_MANIFEST_PROTOCOL } from ${JSON.stringify(name)};
const app = findStudioUiApp();
if (!app) throw new Error("findStudioUiApp() found no page");
if (app.manifest.protocol !== STUDIO_UI_ASSET_MANIFEST_PROTOCOL) throw new Error("wrong asset protocol");
for (const file of app.manifest.files) if (!app.asset(file.name)) throw new Error("missing asset " + file.name);
console.log(JSON.stringify({ assets: app.manifest.files.length, index: app.indexHtml.length }));
`;
    await writeFile(path.join(consumer, "probe.mjs"), probe);
    const imported = await run(process.execPath, ["probe.mjs"], { cwd: consumer, env });
    if (imported.code !== 0) throw new Error(`importing ${name} failed:\n${imported.stderr.slice(-2000)}`);

    await writeFile(path.join(consumer, "probe.ts"), probe.replace("console.log(", "const out: string = JSON.stringify(").replace(/\)\);\n$/, "));\nconsole.log(out);\n"));
    const ts = createRequire(path.join(REPO_ROOT, "package.json"))("typescript");
    const program = ts.createProgram([path.join(consumer, "probe.ts")], {
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      target: ts.ScriptTarget.ES2022,
      strict: true,
      noEmit: true,
      skipLibCheck: false,
      typeRoots: [path.join(REPO_ROOT, "node_modules", "@types")],
      types: ["node"]
    });
    const diagnostics = ts.getPreEmitDiagnostics(program).map((item) => ts.flattenDiagnosticMessageText(item.messageText, "\n"));
    if (diagnostics.length > 0) throw new Error(`the .d.ts does not type-check for a consumer:\n${diagnostics.join("\n")}`);
    return { name, version: entry.version, tarball: entry.tarball, integrity: entry.integrity, files: listing.length, import: JSON.parse(imported.stdout.trim()) };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export async function publishStudioUi({ releaseDir, registry, config, env = process.env }) {
  const dist = loadDistribution(config);
  const verdict = registryVerdict(dist, registry);
  if (!verdict.allowed) throw new Error(`refusing to publish to ${registry}: ${verdict.reason}`);
  const tested = await packingTest({ releaseDir, config });
  const home = await mkdtemp(path.join(tmpdir(), "omega-studio-ui-publish-"));
  try {
    const npmEnv = await isolatedNpmEnv(home, [credentialLine(registry, env)]);
    await runChecked(npmCommand(), ["publish", path.join(releaseDir, tested.tarball), "--registry", registry, "--ignore-scripts", "--provenance=false"], { env: npmEnv });
    const served = (await run(npmCommand(), ["view", `${tested.name}@${tested.version}`, "dist.integrity", "--registry", registry], { env: npmEnv })).stdout.trim();
    if (served !== tested.integrity) throw new Error(`the registry serves ${served || "nothing"}, packed ${tested.integrity}`);
    return { ...tested, registry, kind: verdict.kind };
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

async function main() {
  const { values } = parseArgs({ options: { release: { type: "string" }, publish: { type: "boolean" }, registry: { type: "string" }, config: { type: "string" } } });
  if (!values.release || (values.publish && !values.registry)) {
    process.stderr.write("usage: publish-studio-ui.mjs --release <build-release out>/npm [--publish --registry <loopback or private channel>]\n");
    process.exit(2);
  }
  const releaseDir = path.resolve(values.release);
  if (!values.publish) {
    const tested = await packingTest({ releaseDir, config: values.config });
    process.stdout.write(`dry run: ${tested.name}@${tested.version} (${tested.tarball}, ${tested.files} files) passed the packing test: installs offline, imports, type-checks; ${tested.import.assets} page assets. Nothing was published (add --publish --registry <url>).\n`);
    return;
  }
  const published = await publishStudioUi({ releaseDir, registry: values.registry, config: values.config });
  process.stdout.write(`published ${published.name}@${published.version} to ${published.registry} (${published.kind}); served integrity matches\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  main().catch((error) => {
    process.stderr.write(`publish-studio-ui failed: ${error.message}\n`);
    process.exit(1);
  });
}
