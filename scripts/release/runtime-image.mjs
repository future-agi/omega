#!/usr/bin/env node
// The omega serve runtime image's release rehearsal. It publishes nothing.
//
//   node scripts/release/runtime-image.mjs --out <dir> [--version <v>]          stage the build context and its SBOM
//   node scripts/release/runtime-image.mjs --out <dir> --dry-run                ...then build linux/amd64 and linux/arm64
//                                                                              into <dir>/runtime.oci.tar (an OCI archive)
//   node scripts/release/runtime-image.mjs --out <dir> --dry-run --local-registry [--registry-port <n>]
//                                                                              ...then prove signing on this host only
//   node scripts/release/runtime-image.mjs --out <dir> --plan [--local-registry] print the commands; stage and run nothing
//
// The context is the one a local deploy builds (@omega/agent-server stageRuntimeContext: the same Dockerfile and
// contract label), staged from this Omega checkout after a workspace build (pnpm --filter '@omega/cli...' --sort build).
// It refuses a packaged omega (the release image is built from a checkout) and any native *.node file in the staging:
// the staging is installed for this host's architecture, and one context serves both.
//
// --dry-run writes, under <dir>: ctx/ (the build context), runtime.oci.tar, runtime-image.sbom.cdx.json (CycloneDX 1.5
// of the staged packages), runtime-image.intoto.json (an unsigned in-toto statement over the OCI index digest) and
// runtime-image.json (the receipt). It also loads a linux/amd64 build into this Docker as omega-serve-runtime:dryrun to
// read its contract label, and removes it afterwards. No command pushes or logs in anywhere (assertNothingLeavesHost).
//
// --local-registry signs on a throwaway host: it starts registry:2 on 127.0.0.1, pushes the two-architecture image
// there, makes a throwaway cosign key pair (deleted afterwards), signs and attests the SBOM with it without a
// transparency-log upload, verifies both, and stops the registry. It signs and verifies the archived image index digest
// (ref@digest, not the tag) and refuses if the pushed index digest differs from the archive's. The dry run always removes
// its buildx builder at the end. It needs cosign on PATH. Keyless signing needs the CI
// OIDC identity, which only a publish job may hold; nothing here signs with it.

import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { builderId } from "./attest.mjs";
import { REPO_ROOT } from "./coordinates.mjs";
import { assertAllowlisted } from "./runtime-image-guard.mjs";
import { contentUuid, cyclonedxLicense, npmPurl } from "./sbom.mjs";

/** Where a released runtime image is published. @omega/agent-server sets PUBLISHED_RUNTIME_REPOSITORY to this only once a digest is published (checked at run time). */
export const RUNTIME_REPOSITORY = "ghcr.io/future-agi/omega-serve-runtime";
/** QEMU for the arm64 build's RUN steps: tonistiigi/binfmt qemu-v9.2.2, resolved on Docker Hub 2026-11-18, pinned by digest. */
export const BINFMT_IMAGE = "tonistiigi/binfmt:qemu-v9.2.2@sha256:1b804311fe87047a4c96d38b4b3ef6f62fca8cd125265917a9e3dc3c996c39e6";
/** The throwaway registry the signing proof pushes to: registry 2.8.3, resolved on Docker Hub 2026-11-18, pinned by digest. */
export const REGISTRY_IMAGE = "registry:2.8.3@sha256:a3d8aaa63ed8681a604f1dea0aa03f100d5895b6a58ace528858a7b332415373";
export const PLATFORMS = "linux/amd64,linux/arm64";
export const BUILDER = "omega-runtime-image";
/** The local tag the dry run loads to read the image's labels; removed when it is done. */
export const DRY_RUN_TAG = "omega-serve-runtime:dryrun";
/** The release image's base: @omega/agent-server's DEFAULT_BASE_IMAGE tag, pinned by the image index digest the registry
 * returned for it (docker buildx imagetools inspect, rig job j-20261119t0247-f7f200; it lists linux/amd64 and linux/arm64).
 * Local runtime builds keep the bare tag; only the published image is pinned. Re-pin by looking the digest up again. */
export const RELEASE_BASE_TAG = "node:22-bookworm-slim";
export const RELEASE_BASE_DIGEST = "sha256:e9f565d32859f0cbfb52125eafe8be39390f24dac302dc3cdf566e8ba3ab21ee";
export const RELEASE_BASE_IMAGE = `${RELEASE_BASE_TAG}@${RELEASE_BASE_DIGEST}`;
export const BUILD_TYPE = "https://github.com/future-agi/omega/blob/main/scripts/release/runtime-image.mjs@v1";
const SOURCE_URL = "https://github.com/future-agi/omega";
const TAG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const PUSH_METADATA = "registry-push.metadata.json";
const DIGEST = /^sha256:[0-9a-f]{64}$/;
/** What --plan prints where the archived index digest goes: the plan stages and archives nothing. */
export const INDEX_DIGEST_PLACEHOLDER = "sha256:<index digest of runtime.oci.tar>";

/** Every regular *.node file under `dir` (paths relative to it, `/`-separated, sorted). Symbolic links are not followed. */
export function nativeAddons(dir) {
  const found = [];
  const walk = (current) => {
    for (const name of readdirSync(current).sort()) {
      const file = path.join(current, name);
      const stat = lstatSync(file);
      if (stat.isDirectory()) walk(file);
      else if (stat.isFile() && name.endsWith(".node")) found.push(path.relative(dir, file).split(path.sep).join("/"));
    }
  };
  walk(dir);
  return found;
}

/** Refuse a staging that one two-architecture image cannot be built from: a packaged omega, or a native addon. */
export function refuseStaging({ source, dir }) {
  if (source.kind !== "checkout") {
    throw new Error(`The runtime image is released from an Omega checkout, not from an installed omega package (${source.root}).`);
  }
  const native = nativeAddons(dir);
  if (native.length > 0) {
    throw new Error(`The staged runtime has native addons, which are built for this host's architecture only: ${native.join(", ")}. ` +
      "One build context serves linux/amd64 and linux/arm64, so the runtime may hold none.");
  }
}

function checkVersion(version) {
  if (typeof version !== "string" || !TAG.test(version)) throw new Error(`--version ${JSON.stringify(version)} is not an image tag.`);
}

/** The dry run's Docker commands: QEMU, a builder, the two-architecture OCI archive, and a local amd64 load to read the labels. */
export function dryRunCommands({ context, out, version }) {
  checkVersion(version);
  const build = ["docker", "buildx", "build", "--builder", BUILDER];
  return [
    ["docker", "run", "--privileged", "--rm", BINFMT_IMAGE, "--install", "arm64"],
    ["docker", "buildx", "rm", BUILDER],
    // network=host: the signing proof's builder reaches the loopback registry on this host.
    ["docker", "buildx", "create", "--name", BUILDER, "--driver", "docker-container", "--driver-opt", "network=host"],
    [...build, "--platform", PLATFORMS, "--provenance=false", "--tag", `${RUNTIME_REPOSITORY}:${version}`,
      "--output", `type=oci,dest=${path.join(out, "runtime.oci.tar")}`, context],
    [...build, "--platform", "linux/amd64", "--provenance=false", "--load", "--tag", DRY_RUN_TAG, context],
    ["docker", "image", "inspect", DRY_RUN_TAG],
    ["docker", "image", "rm", DRY_RUN_TAG]
  ];
}

/** The dry run's last step, run whether it succeeded or not (and after the signing proof, which uses the builder). */
export function cleanupCommands() {
  return [["docker", "buildx", "rm", BUILDER]];
}

/** The signing proof's commands: a loopback registry:2, a push there, a throwaway key, sign, attest, verify, stop. */
export function localRegistryCommands({ context, out, version, port, keyDir, indexDigest }) {
  checkVersion(version);
  if (indexDigest !== INDEX_DIGEST_PLACEHOLDER && !(typeof indexDigest === "string" && DIGEST.test(indexDigest))) {
    throw new Error(`The signing proof signs the archived index digest: ${JSON.stringify(indexDigest)} is not a sha256 digest.`);
  }
  if (!Number.isInteger(port) || port < 1024 || port > 65_535) throw new Error(`--registry-port ${port} is not a port from 1024 to 65535.`);
  const registry = `omega-runtime-registry-${port}`;
  const ref = `127.0.0.1:${port}/omega-serve-runtime:${version}`;
  // The signature, attestation and both verifications name the archived digest, not the tag the second build was pushed under.
  const signed = `127.0.0.1:${port}/omega-serve-runtime@${indexDigest}`;
  const key = path.join(keyDir, "cosign.key");
  const pub = path.join(keyDir, "cosign.pub");
  const sbom = path.join(out, "runtime-image.sbom.cdx.json");
  return [
    ["docker", "run", "--detach", "--rm", "--name", registry, "--publish", `127.0.0.1:${port}:5000`, REGISTRY_IMAGE],
    ["docker", "buildx", "build", "--builder", BUILDER, "--platform", PLATFORMS, "--provenance=false", "--metadata-file", path.join(out, PUSH_METADATA),
      "--output", `type=image,name=${ref},push=true,registry.insecure=true`, context],
    ["cosign", "generate-key-pair", "--output-key-prefix", path.join(keyDir, "cosign")],
    ["cosign", "sign", "--yes", "--key", key, "--tlog-upload=false", "--allow-http-registry", signed],
    ["cosign", "attest", "--yes", "--key", key, "--type", "cyclonedx", "--predicate", sbom, "--tlog-upload=false", "--allow-http-registry", signed],
    ["cosign", "verify", "--key", pub, "--insecure-ignore-tlog=true", "--allow-http-registry", signed],
    ["cosign", "verify-attestation", "--key", pub, "--type", "cyclonedx", "--insecure-ignore-tlog=true", "--allow-http-registry", signed],
    ["docker", "stop", registry]
  ];
}

const POLICY = {
  binfmtImage: BINFMT_IMAGE, registryImage: REGISTRY_IMAGE, builder: BUILDER, platforms: PLATFORMS, repository: RUNTIME_REPOSITORY,
  dryRunTag: DRY_RUN_TAG, tag: TAG, indexDigestPlaceholder: INDEX_DIGEST_PLACEHOLDER
};

/**
 * Refuse a command list that could publish. It is an allowlist (runtime-image-guard.mjs): only the exact argv shapes
 * this module issues may run, and a registry login never does. The dry run and the signing proof both pass through it
 * before anything runs.
 */
export function assertNothingLeavesHost(commands) {
  assertAllowlisted(commands, POLICY);
}

/** The digest `docker buildx build --metadata-file` recorded for a push; refused when it is not the archived index digest. */
export function assertPushedDigest(metadataText, archivedDigest) {
  let pushed;
  try { pushed = JSON.parse(metadataText)?.["containerimage.digest"]; } catch { pushed = undefined; }
  if (typeof pushed !== "string" || !DIGEST.test(pushed)) throw new Error("The push's metadata file has no containerimage.digest.");
  if (pushed !== archivedDigest) {
    throw new Error(`The index digest pushed to the loopback registry (${pushed}) differs from the archived runtime.oci.tar's (${archivedDigest}); nothing was signed.`);
  }
  return pushed;
}

/**
 * The environment cosign runs in for the signing proof: the caller's, without any COSIGN_* setting (COSIGN_REPOSITORY
 * would send signatures and attestations to another repository), and with the throwaway key's empty password.
 */
export function signingEnv(env = process.env) {
  return { ...Object.fromEntries(Object.entries(env).filter(([key]) => !key.toUpperCase().startsWith("COSIGN_"))), COSIGN_PASSWORD: "" };
}

/** The staged packages, each name@version once: the CLI's own manifest and every package directly under a node_modules. */
function stagedPackages(omegaDir) {
  const found = new Map();
  const take = (file) => {
    let manifest;
    try { manifest = JSON.parse(readFileSync(file, "utf8")); } catch { return; }
    if (typeof manifest?.name !== "string" || typeof manifest?.version !== "string") return;
    const key = `${manifest.name}@${manifest.version}`;
    if (!found.has(key)) found.set(key, { name: manifest.name, version: manifest.version, license: manifest.license });
  };
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const child = path.join(dir, name);
      if (!lstatSync(child).isDirectory()) continue;
      const parent = path.basename(dir);
      const underModules = parent === "node_modules" || (parent.startsWith("@") && path.basename(path.dirname(dir)) === "node_modules");
      if (underModules && !name.startsWith("@") && !name.startsWith(".") && existsSync(path.join(child, "package.json"))) take(path.join(child, "package.json"));
      walk(child);
    }
  };
  if (existsSync(path.join(omegaDir, "package.json"))) take(path.join(omegaDir, "package.json"));
  if (existsSync(path.join(omegaDir, "node_modules"))) walk(path.join(omegaDir, "node_modules"));
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

/** CycloneDX 1.5 for the runtime image: the container, and every package staged into it. @omega packages carry no purl. */
export function runtimeSbom({ context, version, timestamp }) {
  const components = stagedPackages(path.join(context, "omega")).map((entry) => {
    const internal = entry.name.startsWith("@omega/");
    const ref = internal ? `omega-internal:${entry.name}@${entry.version}` : npmPurl(entry.name, entry.version);
    const slash = entry.name.indexOf("/");
    const names = entry.name.startsWith("@") ? { group: entry.name.slice(0, slash), name: entry.name.slice(slash + 1) } : { name: entry.name };
    return {
      type: "library", "bom-ref": ref, ...names, version: entry.version, ...(internal ? {} : { purl: ref }), licenses: cyclonedxLicense(entry.license),
      ...(internal ? { properties: [{ name: "omega:first-party", value: "staged" }] } : {})
    };
  });
  const root = { type: "container", "bom-ref": `${RUNTIME_REPOSITORY}:${version}`, name: RUNTIME_REPOSITORY, version };
  return {
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    serialNumber: `urn:uuid:${contentUuid(`${RUNTIME_REPOSITORY}:${version}:${components.map((entry) => entry["bom-ref"]).join(",")}`)}`,
    version: 1,
    metadata: { timestamp, tools: { components: [{ type: "application", name: "omega-runtime-image-sbom", version: "1" }] }, component: root },
    components,
    dependencies: [{ ref: root["bom-ref"], dependsOn: components.map((entry) => entry["bom-ref"]) }]
  };
}

/** An unsigned in-toto statement over the OCI index digest: the reviewable pre-image of what a publish job would sign. */
export function runtimeStatement({ version, indexDigest, sourceCommit, startedOn, finishedOn, env = process.env }) {
  return {
    _type: "https://in-toto.io/Statement/v1",
    subject: [{ name: `${RUNTIME_REPOSITORY}:${version}`, digest: { sha256: indexDigest.replace(/^sha256:/, "") } }],
    predicateType: "https://slsa.dev/provenance/v1",
    predicate: {
      buildDefinition: {
        buildType: BUILD_TYPE,
        externalParameters: { repository: RUNTIME_REPOSITORY, version, platforms: PLATFORMS.split(",") },
        internalParameters: { node: process.version },
        resolvedDependencies: [{ uri: `git+${SOURCE_URL}@${sourceCommit}`, ...(/^[0-9a-f]{40}$/.test(sourceCommit) ? { digest: { gitCommit: sourceCommit } } : {}) }]
      },
      runDetails: { builder: { id: builderId(env) }, metadata: { startedOn, finishedOn } }
    }
  };
}

/** The digest of the image index in a buildx OCI archive (its index.json's only manifest). */
export function ociIndexDigest(archive) {
  const listed = spawnSync("tar", ["-xOf", archive, "index.json"], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (listed.status !== 0) throw new Error(`Could not read index.json from ${archive}: ${listed.stderr.trim()}`);
  const digest = JSON.parse(listed.stdout)?.manifests?.[0]?.digest;
  if (typeof digest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error(`${archive} has no image index digest in its index.json.`);
  return digest;
}

function run(argv, { env = process.env, capture = false, tolerate = false } = {}) {
  console.log(`$ ${argv.join(" ")}`);
  const result = spawnSync(argv[0], argv.slice(1), { env, encoding: "utf8", stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit", maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw new Error(`Could not run ${argv[0]}: ${result.error.message}`);
  if (result.status !== 0 && !tolerate) throw new Error(`${argv.join(" ")} exited ${result.status}.`);
  return result.stdout ?? "";
}

function parseArgs(argv) {
  const options = { dryRun: false, localRegistry: false, plan: false, port: 5999 };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = () => {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) throw new Error(`${arg} needs a value.`);
      index += 1;
      return next;
    };
    if (arg === "--out") options.out = path.resolve(value());
    else if (arg === "--version") options.version = value();
    else if (arg === "--registry-port") options.port = Number(value());
    else if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--local-registry") options.localRegistry = true;
    else if (arg === "--plan") options.plan = true;
    else throw new Error(`Unknown argument ${arg}.`);
  }
  if (options.out === undefined) throw new Error("--out <dir> is required.");
  if (options.localRegistry && !options.dryRun && !options.plan) throw new Error("--local-registry signs what --dry-run builds: pass both.");
  return options;
}

async function main(argv) {
  const options = parseArgs(argv);
  const version = options.version ?? JSON.parse(readFileSync(path.join(REPO_ROOT, "packages", "cli", "package.json"), "utf8")).version;
  checkVersion(version);
  const context = path.join(options.out, "ctx");
  const keyDirFor = () => path.join(options.out, "throwaway-key");
  const commands = [
    ...(options.dryRun || options.plan ? dryRunCommands({ context, out: options.out, version }) : []),
    ...(options.localRegistry ? localRegistryCommands({ context, out: options.out, version, port: options.port, keyDir: keyDirFor(), indexDigest: INDEX_DIGEST_PLACEHOLDER }) : []),
    ...(options.dryRun || options.plan ? cleanupCommands() : [])
  ];
  assertNothingLeavesHost(commands);
  if (options.plan) {
    console.log(JSON.stringify({ version, context, commands: commands.map((command) => command.join(" ")) }, null, 2));
    return 0;
  }
  const entry = path.join(REPO_ROOT, "packages", "agent-server", "dist", "index.js");
  if (!existsSync(entry)) throw new Error("Build the workspace first: pnpm --filter '@omega/cli...' --sort build.");
  const server = await import(pathToFileURL(entry).href);
  // Unset while no runtime image is published (so the npm package names none); once set, it must be this repository.
  if (server.PUBLISHED_RUNTIME_REPOSITORY !== undefined && server.PUBLISHED_RUNTIME_REPOSITORY !== RUNTIME_REPOSITORY) {
    throw new Error(`@omega/agent-server publishes the runtime as ${server.PUBLISHED_RUNTIME_REPOSITORY}, this script as ${RUNTIME_REPOSITORY}.`);
  }
  if (server.PUBLISHED_RUNTIME_REPOSITORY === undefined && Object.keys(server.PUBLISHED_RUNTIME_DIGESTS ?? {}).length > 0) {
    throw new Error("@omega/agent-server has a published runtime digest but no PUBLISHED_RUNTIME_REPOSITORY: set both together.");
  }
  if (server.DEFAULT_BASE_IMAGE !== RELEASE_BASE_TAG) {
    throw new Error(`@omega/agent-server builds runtimes FROM ${server.DEFAULT_BASE_IMAGE}, but the release pin is for ${RELEASE_BASE_TAG}: look the digest up again.`);
  }
  const source = server.runtimeSource();
  if (source.kind !== "checkout") refuseStaging({ source, dir: options.out });
  const sourceCommit = run(["git", "-C", REPO_ROOT, "rev-parse", "HEAD"], { capture: true }).trim();
  const startedOn = new Date().toISOString();
  mkdirSync(options.out, { recursive: true });
  await server.stageRuntimeContext({
    source, dir: context, baseImage: RELEASE_BASE_IMAGE,
    labels: { "org.opencontainers.image.source": SOURCE_URL, "org.opencontainers.image.version": version, "org.opencontainers.image.revision": sourceCommit }
  });
  refuseStaging({ source, dir: context });
  const sbomFile = path.join(options.out, "runtime-image.sbom.cdx.json");
  writeFileSync(sbomFile, `${JSON.stringify(runtimeSbom({ context, version, timestamp: startedOn }), null, 2)}\n`);
  console.log(`Staged ${context} and wrote ${sbomFile}`);
  if (!options.dryRun) return 0;
  try {
    return await rehearse({ options, server, version, context, sourceCommit, startedOn });
  } finally {
    // The builder is removed whether the dry run, the signing proof or neither succeeded; a failed removal is tolerated.
    for (const argv of cleanupCommands()) run(argv, { tolerate: true });
  }
}

/** The dry run, then (with --local-registry) the signing proof; writes the receipt. */
async function rehearse({ options, server, version, context, sourceCommit, startedOn }) {
  const receipt = { version, repository: RUNTIME_REPOSITORY, tag: `${RUNTIME_REPOSITORY}:${version}`, platforms: PLATFORMS.split(","), pushed: false, sourceCommit };
  const dryRun = dryRunCommands({ context, out: options.out, version });
  const removeLoaded = dryRun.at(-1);
  try {
    for (const argv of dryRun.slice(0, -1)) {
      const tolerate = argv[1] === "buildx" && argv[2] === "rm";
      const output = run(argv, { capture: argv[1] === "image" && argv[2] === "inspect", tolerate });
      if (argv[1] === "image" && argv[2] === "inspect") {
        const labels = JSON.parse(output)?.[0]?.Config?.Labels ?? {};
        receipt.contract = labels[server.RUNTIME_CONTRACT_LABEL];
        if (receipt.contract !== server.RUNTIME_CONTRACT) throw new Error(`The image's ${server.RUNTIME_CONTRACT_LABEL} is ${receipt.contract}, not ${server.RUNTIME_CONTRACT}.`);
      }
    }
  } finally {
    run(removeLoaded, { tolerate: true });
  }
  receipt.indexDigest = ociIndexDigest(path.join(options.out, "runtime.oci.tar"));
  const statementFile = path.join(options.out, "runtime-image.intoto.json");
  writeFileSync(statementFile, `${JSON.stringify(runtimeStatement({ version, indexDigest: receipt.indexDigest, sourceCommit, startedOn, finishedOn: new Date().toISOString() }), null, 2)}\n`);
  if (options.localRegistry) {
    const keyDir = mkdtempSync(path.join(options.out, "throwaway-key-"));
    const signing = localRegistryCommands({ context, out: options.out, version, port: options.port, keyDir, indexDigest: receipt.indexDigest });
    assertNothingLeavesHost(signing);
    const stop = signing.at(-1);
    try {
      for (const argv of signing.slice(0, -1)) {
        run(argv, { env: signingEnv() });
        // Right after the push: the digest it recorded must be the archived one before anything is signed.
        if (argv.includes("--metadata-file")) assertPushedDigest(readFileSync(argv[argv.indexOf("--metadata-file") + 1], "utf8"), receipt.indexDigest);
      }
      receipt.signing = { registry: `127.0.0.1:${options.port}`, digest: receipt.indexDigest, key: "throwaway (deleted)", tlog: false, verified: true };
    } finally {
      run(stop, { tolerate: true });
      rmSync(keyDir, { recursive: true, force: true });
    }
  }
  writeFileSync(path.join(options.out, "runtime-image.json"), `${JSON.stringify(receipt, null, 2)}\n`);
  console.log(JSON.stringify(receipt, null, 2));
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
