#!/usr/bin/env node
// The Studio e2e kit the platform's private integration CI consumes (Studio slice 1c, DECISIONS.md D7(b)):
//
//   node scripts/pack-studio-e2e-kit.mjs --release <build-release out>/npm --out <kit dir> [--source <repo root>]
//
// It writes three files and nothing else:
//   omega-studio-cli-<v>.tgz   the staged CLI tarball from build-release (the bundle with the Studio worker
//                              entry and the Studio page), byte-identical to the one in the release MANIFEST;
//   studio-fixture-<v>.tgz     packages/studio/fixtures/studio-fixture as a project that runs offline: its
//                              imports mapped to the published names, and the published core, memory and
//                              studio-protocol tarballs it needs bundled in (npm bundleDependencies);
//   MANIFEST.json              sha256 and sha512 of both, the release they came from, and the Node floor
//                              (>= 22.18: the fixture's TypeScript runs through Node's own type stripping).
// The consumer (e2e/lib/omega-dev.ts on the platform side) checks the sha256s before unpacking;
// `--check <kit dir>` does what it does (verify, unpack, run omega dev on the fixture). Nothing here
// publishes anything; until G-DIST the kit moves only through the private integration branch and its CI.

import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { REPO_ROOT, loadDistribution, publishedNpmName } from "./release/coordinates.mjs";
import { mapExampleImports } from "./release/lib/install-fixtures.mjs";
import { isolatedNpmEnv, npmCommand, runChecked } from "./release/lib/npm.mjs";

export const KIT_PROTOCOL = "omega-studio-e2e-kit/1";
const FIXTURE_LIBRARIES = ["@omega/core", "@omega/memory", "@omega/studio-protocol"];

const sha = async (file, algorithm) => createHash(algorithm).update(await readFile(file)).digest("hex");

async function verifiedTarball(releaseDir, manifest, published) {
  const entry = manifest.packages.find((candidate) => candidate.published === published);
  if (!entry) throw new Error(`${published} is not in the release MANIFEST`);
  const file = path.join(releaseDir, entry.tarball);
  if ((await sha(file, "sha512")) !== entry.sha512) throw new Error(`${entry.tarball} does not match the release MANIFEST`);
  return { entry, file };
}

async function mapTree(dist, dir) {
  for (const item of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, item.name);
    if (item.isDirectory()) await mapTree(dist, full);
    else if (/\.(ts|mts|js|mjs)$/.test(item.name)) await writeFile(full, mapExampleImports(dist, await readFile(full, "utf8")));
  }
}

export async function packStudioE2eKit({ releaseDir, out, sourceRoot = REPO_ROOT, config }) {
  const dist = loadDistribution(config);
  const release = JSON.parse(await readFile(path.join(releaseDir, "MANIFEST.json"), "utf8"));
  const version = release.version;
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  const work = await mkdtemp(path.join(tmpdir(), "omega-studio-kit-"));
  try {
    const cli = await verifiedTarball(releaseDir, release, dist.names.npm);
    const cliFile = `omega-studio-cli-${version}.tgz`;
    await cp(cli.file, path.join(out, cliFile));

    const fixture = path.join(work, "studio-fixture");
    await cp(path.join(sourceRoot, "packages", "studio", "fixtures", "studio-fixture"), fixture, { recursive: true });
    await mapTree(dist, fixture);
    for (const name of ["omega.studio.json", "omega.studio.demo.json"]) {
      const file = path.join(fixture, name);
      const manifest = JSON.parse(await readFile(file, "utf8").catch(() => "null"));
      if (manifest === null) continue;
      delete manifest.$schema; // a path into the repository, meaningless in the kit
      await writeFile(file, `${JSON.stringify(manifest, null, 2)}\n`);
    }
    const dependencies = {};
    for (const workspace of FIXTURE_LIBRARIES) {
      const published = publishedNpmName(dist, workspace);
      const { file } = await verifiedTarball(releaseDir, release, published);
      const target = path.join(fixture, "node_modules", ...published.split("/"));
      await mkdir(target, { recursive: true });
      await runChecked("tar", ["-xzf", file, "-C", target, "--strip-components=1"]);
      dependencies[published] = version;
    }
    await writeFile(
      path.join(fixture, "package.json"),
      `${JSON.stringify({ name: "studio-fixture", version, private: true, type: "module", description: "The Omega Studio fixture project, runnable offline by omega dev.", engines: { node: ">=22.18" }, dependencies, bundleDependencies: Object.keys(dependencies) }, null, 2)}\n`
    );
    const env = await isolatedNpmEnv(path.join(work, "home"));
    const packed = JSON.parse((await runChecked(npmCommand(), ["pack", "--json", "--ignore-scripts", "--pack-destination", work], { cwd: fixture, env })).stdout)[0];
    const fixtureFile = `studio-fixture-${version}.tgz`;
    await cp(path.join(work, packed.filename), path.join(out, fixtureFile));

    const manifest = {
      kit: KIT_PROTOCOL,
      version,
      names: release.names,
      release: { sourceCommit: release.sourceCommit, cliTarball: cli.entry.tarball, cliSha512: cli.entry.sha512 },
      node: ">=22.18",
      artifacts: [
        { file: cliFile, role: "cli", sha256: await sha(path.join(out, cliFile), "sha256"), sha512: await sha(path.join(out, cliFile), "sha512"), run: "node package/omega-launch.cjs dev --project <unpacked fixture>/package --port 0" },
        { file: fixtureFile, role: "fixture", sha256: await sha(path.join(out, fixtureFile), "sha256"), sha512: await sha(path.join(out, fixtureFile), "sha512"), entries: JSON.parse(await readFile(path.join(fixture, "omega.studio.json"), "utf8")).entries.map((entry) => entry.id) }
      ]
    };
    await writeFile(path.join(out, "MANIFEST.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    return manifest;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/** What the consumer does first: refuse any kit file whose sha256 differs from MANIFEST.json. */
export async function verifyKit(kitDir) {
  const manifest = JSON.parse(await readFile(path.join(kitDir, "MANIFEST.json"), "utf8"));
  if (manifest.kit !== KIT_PROTOCOL) throw new Error(`unknown kit protocol ${manifest.kit}`);
  for (const artifact of manifest.artifacts) {
    const actual = await sha(path.join(kitDir, artifact.file), "sha256");
    if (actual !== artifact.sha256) throw new Error(`${artifact.file}: sha256 ${actual} != MANIFEST ${artifact.sha256}`);
  }
  return manifest;
}

/**
 * The consumer's path, end to end: verify, unpack both tarballs into a temp dir, start `omega dev` from the
 * kit's CLI on the kit's fixture and run `router` through the real API (lib/omega-dev-probe.mjs).
 */
export async function checkKit(kitDir, log = () => {}) {
  const manifest = await verifyKit(kitDir);
  const work = await mkdtemp(path.join(tmpdir(), "omega-studio-kit-check-"));
  try {
    const unpack = async (role) => {
      const artifact = manifest.artifacts.find((candidate) => candidate.role === role);
      const dir = path.join(work, role);
      await mkdir(dir, { recursive: true });
      await runChecked("tar", ["-xzf", path.join(kitDir, artifact.file), "-C", dir]);
      return path.join(dir, "package");
    };
    const cli = await unpack("cli");
    const fixture = await unpack("fixture");
    const { probeOmegaDev } = await import("./release/lib/omega-dev-probe.mjs");
    const home = path.join(work, "home");
    await mkdir(home, { recursive: true });
    return await probeOmegaDev({ omega: [process.execPath, path.join(cli, "omega-launch.cjs")], project: fixture, cwd: fixture, env: { HOME: home, XDG_CONFIG_HOME: path.join(home, ".config") }, log });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

async function main() {
  const { values } = parseArgs({ options: { release: { type: "string" }, out: { type: "string" }, source: { type: "string" }, config: { type: "string" }, check: { type: "string" } } });
  if (values.check) {
    const result = await checkKit(path.resolve(values.check), (line) => process.stdout.write(`${line}\n`));
    process.stdout.write(`kit check passed: router run ${result.run.status}, steps ${result.run.steps.join(" -> ")}\n`);
    return;
  }
  if (!values.release || !values.out) {
    process.stderr.write("usage: pack-studio-e2e-kit.mjs --release <build-release out>/npm --out <kit dir> [--source <repo root>]\n       pack-studio-e2e-kit.mjs --check <kit dir>\n");
    process.exit(2);
  }
  const manifest = await packStudioE2eKit({ releaseDir: path.resolve(values.release), out: path.resolve(values.out), sourceRoot: values.source ? path.resolve(values.source) : REPO_ROOT, config: values.config });
  for (const artifact of manifest.artifacts) process.stdout.write(`${artifact.file}  sha256 ${artifact.sha256}\n`);
  process.stdout.write(`kit ${manifest.kit} ${manifest.version} written to ${path.resolve(values.out)}; nothing was published\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  main().catch((error) => {
    process.stderr.write(`pack-studio-e2e-kit failed: ${error.stack ?? error}\n`);
    process.exit(1);
  });
}
