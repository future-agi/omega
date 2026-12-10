#!/usr/bin/env node
// Build Omega's npm release artifacts from a built workspace, without publishing anything.
//
//   node scripts/release/build-release.mjs --out <dir> [--repo <root>] [--config <distribution.json>]
//        [--version x.y.z] [--source-commit <sha>] [--allow-dirty] [--public-registry]
//
// Steps: stage every shipped package under its published name (stage-npm.mjs), `npm pack` each one
// with an isolated npm config, then write beside the tarballs a CycloneDX SBOM per tarball
// (`<tarball>.cdx.json`), one unsigned SLSA provenance statement for the set
// (`provenance.unsigned.intoto.json`) and MANIFEST.json (names, versions, SHA-256, SHA-512 and npm
// integrity of every tarball, the source commit and the toolchain), and <out>/release-server/install.sh,
// the curl | sh installer with releaseServer.baseUrl written in (installer-stamp.mjs). `--repo` lets the same pipeline
// build another release line (for example an exported studio/one-build tree).
//
// The source commit the MANIFEST and provenance name must be the one the bytes came from. In a git
// checkout the build refuses uncommitted changes unless --allow-dirty is passed, and then records the
// tree as `dirty` and drops the commit digest from the provenance. `--source-commit` for a tree with no
// git of its own (a `git archive` export) records it as `asserted`: the caller vouches, nothing here
// checked it. The launch-gate signer must require `clean`.

import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { DISTRIBUTION_FILE, REPO_ROOT, loadDistribution } from "./coordinates.mjs";
import { provenanceStatement } from "./attest.mjs";
import { assertBuiltPublishedNames } from "./generate-published-names.mjs";
import { isolatedNpmEnv, npmCommand, run, runChecked } from "./lib/npm.mjs";
import { buildSbom, bundledComponents, libraryComponents, mergeComponents, studioPageComponents } from "./sbom.mjs";
import { writeReleaseInstaller } from "./installer-stamp.mjs";
import { stageAll } from "./stage-npm.mjs";

async function digest(file, algorithm, encoding = "hex") {
  return createHash(algorithm).update(await readFile(file)).digest(encoding);
}

/**
 * Which commit the build is from, and whether the tree matches it: `clean`, `dirty` (uncommitted
 * changes; `changed` counts them), `asserted` (`explicit` given for a tree that is not its own git
 * checkout), or `unknown` (no git and nothing asserted).
 */
export async function sourceState(repoRoot, explicit) {
  const top = await run("git", ["-C", repoRoot, "rev-parse", "--show-toplevel"]);
  const ownCheckout = top.code === 0 && (await realpath(top.stdout.trim()).catch(() => "")) === (await realpath(repoRoot).catch(() => repoRoot));
  if (!ownCheckout) return explicit ? { commit: explicit, tree: "asserted" } : { commit: "unknown", tree: "unknown" };
  const head = (await runChecked("git", ["-C", repoRoot, "rev-parse", "HEAD"])).stdout.trim();
  if (explicit && explicit !== head && !head.startsWith(explicit)) {
    throw new Error(`--source-commit ${explicit} is not the checkout's HEAD ${head}; build from that commit instead`);
  }
  const status = await runChecked("git", ["-C", repoRoot, "status", "--porcelain", "--untracked-files=normal"]);
  const changed = status.stdout.split("\n").filter((line) => line.trim().length > 0).length;
  return changed === 0 ? { commit: head, tree: "clean" } : { commit: head, tree: "dirty", changed };
}

async function commitTime(repoRoot, commit) {
  if (process.env.SOURCE_DATE_EPOCH) return new Date(Number(process.env.SOURCE_DATE_EPOCH) * 1000).toISOString();
  const result = await run("git", ["-C", repoRoot, "show", "-s", "--format=%cI", commit]);
  return result.code === 0 ? new Date(result.stdout.trim()).toISOString() : new Date().toISOString();
}

/** Pack one staged directory; returns the tarball facts. */
async function pack(stageDir, outDir, env) {
  const result = await runChecked(npmCommand(), ["pack", "--json", "--ignore-scripts", "--pack-destination", outDir], { cwd: stageDir, env });
  const [info] = JSON.parse(result.stdout);
  const tarball = path.join(outDir, info.filename);
  return {
    tarball: info.filename,
    sha256: await digest(tarball, "sha256"),
    sha512: await digest(tarball, "sha512"),
    integrity: info.integrity,
    size: info.size,
    unpackedSize: info.unpackedSize,
    fileCount: info.entryCount ?? info.files?.length
  };
}

export async function buildRelease({ repoRoot = REPO_ROOT, config = DISTRIBUTION_FILE, version, out, sourceCommit, allowDirty = false, publicRegistry = false }) {
  const dist = loadDistribution(config);
  const source = await sourceState(repoRoot, sourceCommit);
  if (source.tree === "dirty" && !allowDirty) {
    throw new Error(`${repoRoot} has ${source.changed} uncommitted change(s): the MANIFEST and provenance would name ${source.commit} for bytes it did not produce. Commit them, or pass --allow-dirty for a trial build that records the tree as dirty.`);
  }
  const startedOn = new Date().toISOString();
  const cliManifest = JSON.parse(await readFile(path.join(repoRoot, "packages", "cli", "package.json"), "utf8"));
  const releaseVersion = version ?? process.env.OMEGA_RELEASE_VERSION ?? cliManifest.version;
  // Core writes the published names into users' projects; its source and build must carry this config's.
  await assertBuiltPublishedNames(dist, repoRoot);
  const outDir = path.resolve(out);
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  const stageRoot = path.join(outDir, "stage");
  const home = await mkdtemp(path.join(tmpdir(), "omega-release-npm-"));
  try {
    const env = await isolatedNpmEnv(home);
    const staged = await stageAll(dist, { repoRoot, version: releaseVersion, outDir: stageRoot, publicRegistry });
    const tarballDir = path.join(outDir, "npm");
    await mkdir(tarballDir, { recursive: true });
    const commit = source.commit;
    const timestamp = await commitTime(repoRoot, commit);
    const manifests = new Map();
    for (const entry of staged.packages) manifests.set(entry.published, JSON.parse(await readFile(path.join(entry.stageDir, "package.json"), "utf8")));

    const packages = [];
    const pageComponents = await studioPageComponents(dist, { repoRoot, version: releaseVersion });
    for (const entry of staged.packages) {
      const facts = await pack(entry.stageDir, tarballDir, env);
      const manifest = manifests.get(entry.published);
      const kind = entry.workspace === dist.ship.cli ? "cli" : "library";
      const components =
        kind === "cli"
          ? mergeComponents(await bundledComponents(dist, { repoRoot, version: releaseVersion }), pageComponents)
          : entry.workspace === "@omega/studio-ui"
            ? mergeComponents(pageComponents, libraryComponents(manifest, (name) => manifests.get(name)?.license))
            : libraryComponents(manifest, (name) => manifests.get(name)?.license);
      const sbom = buildSbom({ staged: { ...entry, ...facts }, manifest, components, timestamp, kind });
      const sbomFile = `${facts.tarball}.cdx.json`;
      await writeFile(path.join(tarballDir, sbomFile), `${JSON.stringify(sbom, null, 2)}\n`);
      packages.push({
        workspace: entry.workspace,
        published: entry.published,
        version: releaseVersion,
        kind,
        ...facts,
        sbom: sbomFile,
        sbomSha256: await digest(path.join(tarballDir, sbomFile), "sha256"),
        sbomComponents: sbom.components.length,
        thirdPartyComponents: components.filter((component) => !component.omega).length,
        dependencies: manifest.dependencies ?? {},
        rewrittenSpecifiers: entry.rewrittenSpecifiers,
        rewrittenProse: entry.rewrittenProse,
        labelMentions: entry.labelMentions,
        runtimeLoads: entry.runtimeLoads
      });
    }

    const npmVersion = (await run(npmCommand(), ["--version"], { env })).stdout.trim();
    const statement = provenanceStatement({
      packages,
      publishConfigRegistry: staged.publishConfigRegistry,
      version: releaseVersion,
      names: dist.names,
      sourceCommit: commit,
      sourceTree: source.tree,
      sourceRepository: "https://github.com/future-agi/omega",
      node: process.version,
      npm: npmVersion,
      startedOn,
      finishedOn: new Date().toISOString(),
      invocationId: randomUUID()
    });
    await writeFile(path.join(tarballDir, "provenance.unsigned.intoto.json"), `${JSON.stringify(statement, null, 2)}\n`);

    const manifest = {
      schemaVersion: 1,
      names: dist.names,
      scope: staged.scope,
      version: releaseVersion,
      sourceCommit: commit,
      sourceTree: source.tree,
      sourceCommitTime: timestamp,
      toolchain: { node: process.version, npm: npmVersion, platform: `${process.platform}-${process.arch}` },
      publishConfigRegistry: staged.publishConfigRegistry,
      signed: false,
      provenance: "provenance.unsigned.intoto.json",
      installer: await writeReleaseInstaller(dist, { repoRoot, outDir }),
      packages
    };
    await writeFile(path.join(tarballDir, "MANIFEST.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    return { outDir, tarballDir, manifest };
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      out: { type: "string" },
      repo: { type: "string" },
      config: { type: "string" },
      version: { type: "string" },
      "source-commit": { type: "string" },
      "allow-dirty": { type: "boolean" },
      "public-registry": { type: "boolean" }
    }
  });
  if (!values.out) {
    process.stderr.write("usage: build-release.mjs --out <dir> [--repo <root>] [--config <file>] [--version x.y.z] [--source-commit <sha>] [--allow-dirty] [--public-registry]\n");
    process.exit(2);
  }
  const { tarballDir, manifest } = await buildRelease({
    repoRoot: values.repo ? path.resolve(values.repo) : REPO_ROOT,
    config: values.config ? path.resolve(values.config) : values.repo ? path.join(path.resolve(values.repo), "release", "distribution.json") : DISTRIBUTION_FILE,
    version: values.version,
    out: values.out,
    sourceCommit: values["source-commit"],
    allowDirty: values["allow-dirty"] === true,
    publicRegistry: values["public-registry"] === true
  });
  for (const entry of manifest.packages) {
    process.stdout.write(`${entry.published}@${entry.version}  ${entry.tarball}  ${(entry.size / 1048576).toFixed(2)} MB  ${entry.fileCount} files  sbom ${entry.sbomComponents} components (${entry.thirdPartyComponents} third-party)  sha256 ${entry.sha256.slice(0, 16)}\n`);
  }
  process.stdout.write(`release artifacts in ${tarballDir} (${(await readdir(tarballDir)).length} files) from ${manifest.sourceCommit} (tree ${manifest.sourceTree}); nothing was published\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  main().catch((error) => {
    process.stderr.write(`build-release failed: ${error.stack ?? error}\n`);
    process.exit(1);
  });
}
