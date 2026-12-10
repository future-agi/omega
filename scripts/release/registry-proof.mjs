#!/usr/bin/env node
// Prove a built release end to end against a throwaway private registry, on macOS and Linux:
//
//   DOCKER_CONTEXT=colima node scripts/release/registry-proof.mjs --release <build-release --out dir> \
//     --work <scratch dir> [--source <release line root>] [--port 48731] [--linux-image <image>] [--skip-linux] [--receipt <file>]
//
// `--source` names the tree whose quickstart, cookbooks and Studio fixture the install test runs (the
// release line that was built); the pipeline's scripts and release/distribution.json come from here.
//
//  1. start Verdaccio (local-registry.mjs): loopback only, no uplinks, identities publisher / org-a / org-b;
//  2. seed DECOYS under the third-party-held names (@omega/cli, @omega/core, ...): each throws and drops a
//     marker if anything ever loads it, so a squatted name that slips through cannot pass silently;
//  3. publish the release with publish-local.mjs (registry guard, MANIFEST digests, served integrity);
//  4. access control: anonymous reads are refused; org-b reads, is revoked and is refused at once, while
//     org-a still reads (OD-24's revocable read identity per org);
//  5. install-test.mjs on this host and in a Linux container sharing the registry's loopback (the
//     generated project's public dev dependencies come from the public npm registry, read-only);
//  6. a negative control: installing and importing a decoy on purpose resolves it, fails to load and
//     leaves its marker, and the log check sees that read;
//  7. the registry's own request log: zero reads of a held name during the installs.
// Every container it starts is removed at the end, whatever happened.

import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { DISTRIBUTION_FILE, REPO_ROOT, loadDistribution } from "./coordinates.mjs";
import { installTest } from "./install-test.mjs";
import { isolatedNpmEnv, npmCommand, run, runChecked } from "./lib/npm.mjs";
import { newPassword, registryLogs, revokeRegistryUsers, startRegistry, stopRegistry } from "./local-registry.mjs";
import { publishRelease } from "./publish-local.mjs";

/** Node 22.23.3 on Debian bookworm, the same Node as the macOS leg, pinned by digest. */
export const LINUX_IMAGE = "node:22.23.3-bookworm-slim@sha256:c3de60bf2f9dd0ac6370e6117950ff62d6e339527e7472301c9c78a017978392";
export const DECOY_NAMES = ["@omega/cli", "@omega/core", "@omega/memory", "@omega/sdk", "@omega/studio", "@omega/studio-protocol", "@omega/studio-ui"];
const DECOY_SOURCE = `const fs = require("node:fs");
const name = require("./package.json").name;
if (process.env.OMEGA_DECOY_MARKER) fs.appendFileSync(process.env.OMEGA_DECOY_MARKER, name + " loaded\\n");
throw new Error("DECOY " + name + " was loaded: a third-party-held name resolved");
`;

async function publishDecoys(registry, env, scratch) {
  for (const name of DECOY_NAMES) {
    for (const version of ["0.0.1", "99.0.0"]) {
      const dir = path.join(scratch, "decoys", name.replace("/", "__"), version);
      await mkdir(dir, { recursive: true });
      const manifest = { name, version, main: "index.js", description: "DECOY for the release install test: stands in for a third-party package under a name we do not own." };
      if (name === "@omega/cli") manifest.bin = { omega: "index.js" };
      await writeFile(path.join(dir, "package.json"), JSON.stringify(manifest, null, 2));
      await writeFile(path.join(dir, "index.js"), `#!/usr/bin/env node\n${DECOY_SOURCE}`);
      await runChecked(npmCommand(), ["publish", dir, "--registry", registry, "--ignore-scripts"], { env });
    }
  }
}

async function viewAs(registry, identity, password, name, scratch) {
  const url = new URL(registry);
  const lines = identity ? [`//${url.host}/:_auth=${Buffer.from(`${identity}:${password}`).toString("base64")}`] : [];
  const env = await isolatedNpmEnv(await mkdtemp(path.join(scratch, "view-")), lines);
  const result = await run(npmCommand(), ["view", name, "version", "--registry", registry], { env });
  return { code: result.code, out: result.stdout.trim(), err: (/E40[13]|code E\d+/.exec(result.stderr) ?? [""])[0] };
}

/** Install and import a decoy on purpose: it must resolve, refuse to load, and leave its marker. */
async function decoyControl({ url, auth, scratch }) {
  const project = path.join(scratch, "decoy-control");
  await mkdir(project, { recursive: true });
  const host = new URL(url).host;
  const env = { ...(await isolatedNpmEnv(path.join(scratch, "decoy-home"), [`registry=${url}`, `//${host}/:_auth=${Buffer.from(auth).toString("base64")}`])), OMEGA_DECOY_MARKER: path.join(scratch, "decoy-control-marker") };
  await writeFile(path.join(project, "package.json"), JSON.stringify({ name: "decoy-control", private: true, type: "module" }));
  const install = await run(npmCommand(), ["install", "@omega/core", "--no-audit", "--no-fund"], { cwd: project, env });
  const load = await run(process.execPath, ["--input-type=module", "-e", 'await import("@omega/core")'], { cwd: project, env });
  const marker = await readFile(env.OMEGA_DECOY_MARKER, "utf8").catch(() => "");
  return { ok: install.code === 0 && load.code !== 0 && /DECOY @omega\/core/.test(load.stderr) && marker.includes("@omega/core loaded"), installExit: install.code, loadExit: load.code, marker: marker.trim() };
}

/** Requests the registry logged, as { method, url }. */
export function parseRequests(logText) {
  const requests = [];
  for (const line of logText.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const entry = JSON.parse(line);
      const request = entry.req ?? entry.request;
      if (request?.method && request?.url) requests.push({ method: request.method, url: decodeURIComponent(request.url), time: entry.time });
    } catch {
      /* not a JSON log line */
    }
  }
  return requests;
}

async function sourceTreeForContainer(scratch, release, sourceRoot) {
  const tree = path.join(scratch, "src");
  const copy = async (relative, from = sourceRoot) => cp(path.join(from, relative), path.join(tree, relative), { recursive: true });
  // The pipeline's own scripts and config always come from this checkout; the examples and docs from
  // the release line under test.
  await copy("release/distribution.json", REPO_ROOT);
  await copy("scripts/release", REPO_ROOT);
  for (const relative of [ "examples/docs/get-started", "examples/cookbook/_shared", "examples/cookbook/01-first-agent", "examples/cookbook/02-tool-calling-agent", "examples/cookbook/23-session-memory-assistant", "docs/public-docs/get-started/quickstart.md", "docs/public-docs/get-started/project-structure.md", "packages/studio/fixtures/studio-fixture"]) {
    await copy(relative);
  }
  await cp(path.join(release, "MANIFEST.json"), path.join(tree, "MANIFEST.json"));
  return tree;
}

async function linuxInstallTest({ image, registryContainer, version, auth, scratch, release, sourceRoot }) {
  const container = `${registryContainer}-linux`;
  await run("docker", ["rm", "-f", container]);
  const tree = await sourceTreeForContainer(scratch, release, sourceRoot);
  const args = [
    "create", "--name", container, "--label", "lane=cli-dist", "--network", `container:${registryContainer}`, "--user", "node",
    "-e", `OMEGA_INSTALL_AUTH=${auth}`, "-w", "/home/node", image,
    "node", "/home/node/src/scripts/release/install-test.mjs", "--registry", "http://127.0.0.1:4873/", "--version", version,
    "--work", "/home/node/work", "--source", "/home/node/src", "--config", "/home/node/src/release/distribution.json",
    "--manifest", "/home/node/src/MANIFEST.json", "--receipt", "/home/node/receipt.json"
  ];
  try {
    await runChecked("docker", args);
    await runChecked("docker", ["cp", tree, `${container}:/home/node/src`]);
    const started = await run("docker", ["start", "-a", container], { timeoutMs: 900_000 });
    const receiptCopy = path.join(scratch, "linux-receipt.json");
    await run("docker", ["cp", `${container}:/home/node/receipt.json`, receiptCopy]);
    const receipt = JSON.parse(await readFile(receiptCopy, "utf8").catch(() => "{}"));
    return { exit: started.code, output: started.stdout.slice(-6000), stderr: started.stderr.slice(-3000), receipt };
  } finally {
    await run("docker", ["rm", "-f", container]);
  }
}

export async function registryProof({ release, work, port = 48731, linuxImage = LINUX_IMAGE, skipLinux = false, config = DISTRIBUTION_FILE, sourceRoot = REPO_ROOT }) {
  const dist = loadDistribution(config);
  const manifest = JSON.parse(await readFile(path.join(release, "MANIFEST.json"), "utf8"));
  const container = "cli-dist-registry";
  const users = { publisher: newPassword(), "org-a": newPassword(), "org-b": newPassword() };
  await mkdir(work, { recursive: true });
  const scratch = await mkdtemp(path.join(work, "proof-"));
  const receipt = { version: manifest.version, names: dist.names, sourceCommit: manifest.sourceCommit, registryImage: (await import("./local-registry.mjs")).VERDACCIO_IMAGE, linuxImage, steps: {} };
  try {
    const { url } = await startRegistry({ container, port, users, labels: { lane: "cli-dist" } });
    receipt.registry = url;
    const publisherEnv = await isolatedNpmEnv(path.join(scratch, "publisher-home"), [`//${new URL(url).host}/:_auth=${Buffer.from(`publisher:${users.publisher}`).toString("base64")}`]);
    await publishDecoys(url, publisherEnv, scratch);
    receipt.steps.decoys = DECOY_NAMES;
    receipt.steps.publish = await publishRelease({ dir: release, registry: url, config, env: { OMEGA_PUBLISH_AUTH: `publisher:${users.publisher}` } });

    const probe = manifest.packages[0].published;
    const access = { anonymous: await viewAs(url, undefined, undefined, probe, scratch), orgB: await viewAs(url, "org-b", users["org-b"], probe, scratch) };
    await revokeRegistryUsers(container, { publisher: users.publisher, "org-a": users["org-a"] }, ["org-b"]);
    access.orgBRevoked = await viewAs(url, "org-b", users["org-b"], probe, scratch);
    access.orgA = await viewAs(url, "org-a", users["org-a"], probe, scratch);
    access.ok = access.anonymous.code !== 0 && access.orgB.code === 0 && access.orgBRevoked.code !== 0 && access.orgA.code === 0 && access.orgA.out === manifest.version;
    receipt.steps.access = access;

    const installStarted = new Date().toISOString();
    receipt.steps.mac = await installTest({ registry: url, version: manifest.version, work: path.join(scratch, "install-host"), manifestFile: path.join(release, "MANIFEST.json"), config, sourceRoot, auth: `org-a:${users["org-a"]}` });
    if (!skipLinux) receipt.steps.linux = await linuxInstallTest({ image: linuxImage, registryContainer: container, version: manifest.version, auth: `org-a:${users["org-a"]}`, scratch, release, sourceRoot });

    const installsEnded = new Date().toISOString();

    // Negative control: the decoys are reachable and loading one is caught, and the log check can see a
    // held-name read. Without this, "zero held-name reads" could mean the detector is blind.
    receipt.steps.control = await decoyControl({ url, auth: `org-a:${users["org-a"]}`, scratch });

    const requests = parseRequests(await registryLogs(container));
    const inWindow = (request, from, to) => request.method === "GET" && request.time !== undefined && new Date(request.time).toISOString() >= from && (to === undefined || new Date(request.time).toISOString() <= to);
    const isHeld = (request) => /\/@omega\/|\/omega-agents\b/.test(request.url);
    const duringInstalls = requests.filter((request) => inWindow(request, installStarted, installsEnded));
    const held = duringInstalls.filter(isHeld);
    const controlHeld = requests.filter((request) => inWindow(request, installsEnded) && isHeld(request));
    receipt.steps.registryLog = { requests: requests.length, installGets: duringInstalls.length, heldNameGets: held.map((request) => request.url), controlHeldNameGets: controlHeld.map((request) => request.url) };
    receipt.ok =
      access.ok &&
      receipt.steps.control.ok &&
      controlHeld.length > 0 &&
      receipt.steps.mac.ok === true &&
      (skipLinux || (receipt.steps.linux.exit === 0 && receipt.steps.linux.receipt.ok === true)) &&
      held.length === 0 &&
      duringInstalls.length > 0;
    return receipt;
  } finally {
    await stopRegistry(container);
    await run("docker", ["rm", "-f", `${container}-linux`]);
    await rm(scratch, { recursive: true, force: true });
  }
}

async function main() {
  const { values } = parseArgs({ options: { release: { type: "string" }, work: { type: "string" }, source: { type: "string" }, port: { type: "string" }, "linux-image": { type: "string" }, "skip-linux": { type: "boolean" }, receipt: { type: "string" } } });
  if (!values.release || !values.work) {
    process.stderr.write("usage: registry-proof.mjs --release <dir with MANIFEST.json> --work <scratch dir> [--source <release line root>] [--port 48731] [--skip-linux] [--receipt <file>]\n");
    process.exit(2);
  }
  const receipt = await registryProof({ release: path.resolve(values.release), work: path.resolve(values.work), port: Number(values.port ?? 48731), linuxImage: values["linux-image"] ?? LINUX_IMAGE, skipLinux: values["skip-linux"] === true, sourceRoot: values.source ? path.resolve(values.source) : REPO_ROOT });
  if (values.receipt) await writeFile(values.receipt, `${JSON.stringify(receipt, null, 2)}\n`);
  process.stdout.write(`registry proof ${receipt.ok ? "PASSED" : "FAILED"}: access ${receipt.steps.access?.ok}, macOS ${receipt.steps.mac?.ok}, linux ${values["skip-linux"] ? "skipped" : receipt.steps.linux?.receipt?.ok}, held-name reads ${receipt.steps.registryLog?.heldNameGets?.length}\n`);
  process.exit(receipt.ok ? 0 : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  main().catch((error) => {
    process.stderr.write(`registry-proof failed: ${error.stack ?? error}\n`);
    process.exit(1);
  });
}
