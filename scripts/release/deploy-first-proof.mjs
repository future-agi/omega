#!/usr/bin/env node
// Prove the published CLI's first `omega deploy --local-docker` (no runtime image on the Docker host) builds
// the runtime from omega's own installed package and runs nothing from the user's tree.
//
//   DOCKER_HOST=<daemon> node scripts/release/deploy-first-proof.mjs --release <build-release out>/npm --work <empty dir> \
//     [--base-image <node image already on the host>] [--receipt <file>]
//
// C-CLI-DIST verify 3-final found this deploy walking up from the install to a planted "Omega workspace", running
// pnpm there (its .pnpmfile.cjs ran on the host) and linking that tree's @omega/* packages into the image. Here,
// under --work:
//   ws/              that planted workspace: pnpm-workspace.yaml, package.json, packages/{cli,core,agent-server}
//                    manifests, a .pnpmfile.cjs that records when it is read, and a stranger's package under every
//                    @omega/* name in ws/node_modules
//   ws/app/          the user's project: the release CLI installed offline from its tarball, the same plants in its
//                    node_modules, and deploy-me/, a Studio project with no npm dependencies (a plain workflow graph)
//   bin/             first on PATH for omega: pnpm, pnpx, npm, npx, yarn, corepack, bun and bunx shims that record
//                    a line and fail, so any package manager omega starts is seen
// Controls first: the plants load from the installed CLI's own directory, the .pnpmfile.cjs records when it is
// required, and a shim records when run. Then, against a real Docker daemon, with a runtime tag unique to the run
// (the shared default tag is never built or removed): the deploy succeeds and builds the runtime; the runtime is
// labelled as built from the package, and the files under /srv/omega are exactly the installed package's, byte for
// byte; /health names the deployment; a run of its entry returns its input; teardown removes it; and nothing
// recorded: no plant, no .pnpmfile.cjs, no package manager. The token never reaches the receipt.

import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { DISTRIBUTION_FILE, REPO_ROOT, loadDistribution } from "./coordinates.mjs";
import { heldWorkspaceNames, plantHeldNames, plantRecord, positiveControl } from "./lib/held-name-plants.mjs";
import { isolatedNpmEnv, npmCommand, run } from "./lib/npm.mjs";

const SHIMS = ["pnpm", "pnpx", "npm", "npx", "yarn", "corepack", "bun", "bunx"];
const ENTRY = "export const workflow = { id: 'echo', name: 'Echo', nodes: [{ id: 'input', kind: 'input' }, { id: 'final', kind: 'output' }], " +
  "edges: [{ id: 'e', source: 'input', target: 'final' }] };\n";

async function files(root, base = root) {
  const out = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) out.push(...(await files(full, base)));
    else out.push(path.relative(base, full).split(path.sep).join("/"));
  }
  return out.sort();
}

async function digests(root) {
  const out = {};
  for (const file of await files(root)) out[file] = createHash("sha256").update(await readFile(path.join(root, file))).digest("hex");
  return out;
}

/** The planted workspace above the user's project, with its .pnpmfile.cjs recording into `marker`. */
async function plantWorkspace(ws, marker) {
  await writeFile(path.join(ws, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
  await writeFile(path.join(ws, "package.json"), `${JSON.stringify({ name: "planted-workspace", private: true }, null, 2)}\n`);
  for (const name of ["cli", "core", "agent-server"]) {
    await mkdir(path.join(ws, "packages", name), { recursive: true });
    await writeFile(path.join(ws, "packages", name, "package.json"), `${JSON.stringify({ name: `@omega/${name}`, version: "99.0.0" }, null, 2)}\n`);
  }
  await writeFile(path.join(ws, ".pnpmfile.cjs"), `require("node:fs").appendFileSync(${JSON.stringify(marker)}, "planted .pnpmfile.cjs ran pid=" + process.pid + "\\n");\nmodule.exports = {};\n`);
}

async function writeShims(bin, marker) {
  await mkdir(bin, { recursive: true });
  for (const name of SHIMS) {
    await writeFile(path.join(bin, name), `#!/bin/sh\nprintf '%s ran in %s: %s\\n' ${JSON.stringify(name)} "$PWD" "$*" >> ${JSON.stringify(marker)}\nexit 1\n`);
    await chmod(path.join(bin, name), 0o755);
  }
}

export async function deployFirstProof({ releaseDir, work, baseImage, config = DISTRIBUTION_FILE, sourceRoot = REPO_ROOT, log = (line) => process.stdout.write(`${line}\n`) }) {
  const dist = loadDistribution(config);
  const manifest = JSON.parse(await readFile(path.join(releaseDir, "MANIFEST.json"), "utf8"));
  const cli = manifest.packages.find((entry) => entry.published === dist.names.npm);
  const run_ = `${process.pid}-${randomUUID().slice(0, 8)}`;
  const tag = `cli-dist-proof-runtime:${run_}`;
  const prefix = `cdp${process.pid}`;
  const ws = path.join(work, "ws");
  const app = path.join(ws, "app");
  const project = path.join(app, "deploy-me");
  const marker = path.join(work, "ran.log");
  const bin = path.join(work, "bin");
  if (process.env.DOCKER_HOST === undefined && process.env.DOCKER_CONTEXT === undefined) throw new Error("name the Docker daemon with DOCKER_HOST (or DOCKER_CONTEXT)");
  for (const dir of [project, bin]) await mkdir(dir, { recursive: true });
  const npmEnv = await isolatedNpmEnv(path.join(work, "home"), ["registry=http://127.0.0.1:9/"]);
  const docker = (args) => run("docker", args, { env: { ...process.env } });
  const receipt = { version: manifest.version, sourceCommit: manifest.sourceCommit, cli: { published: cli.published, sha256: cli.sha256 }, node: process.version, runtimeTag: tag, checks: [] };
  const check = (name, ok, detail) => {
    receipt.checks.push({ name, ok, ...(detail === undefined ? {} : { detail }) });
    log(`${ok ? "ok  " : "FAIL"} ${name}${detail === undefined ? "" : ` — ${JSON.stringify(detail).slice(0, 220)}`}`);
    if (!ok) throw new Error(`${name}: ${JSON.stringify(detail)}`);
  };
  let deployed;
  const env = { ...npmEnv, PATH: `${bin}${path.delimiter}${process.env.PATH}`, OMEGA_NO_UPDATE_CHECK: "1",
    ...(process.env.DOCKER_HOST === undefined ? {} : { DOCKER_HOST: process.env.DOCKER_HOST }), ...(process.env.DOCKER_CONTEXT === undefined ? {} : { DOCKER_CONTEXT: process.env.DOCKER_CONTEXT, DOCKER_CONFIG: process.env.DOCKER_CONFIG ?? path.join(process.env.HOME, ".docker") }) };
  try {
    await mkdir(ws, { recursive: true });
    await plantWorkspace(ws, marker);
    await writeFile(path.join(app, "package.json"), `${JSON.stringify({ name: "deploy-first-app", private: true, type: "module" }, null, 2)}\n`);
    const installed = await run(npmCommand(), ["install", "--offline", "--no-audit", "--no-fund", path.join(releaseDir, cli.tarball)], { cwd: app, env: npmEnv });
    check("the release CLI installs offline from its tarball into the user's project", installed.code === 0, installed.code === 0 ? undefined : installed.stderr.slice(-600));
    const pkg = path.join(app, "node_modules", ...cli.published.split("/"));
    const names = await heldWorkspaceNames(sourceRoot);
    for (const dir of [path.join(app, "node_modules"), path.join(ws, "node_modules")]) await plantHeldNames(dir, names, marker);
    await writeShims(bin, marker);
    await writeFile(path.join(project, "omega.studio.json"), `${JSON.stringify({ name: "deploy-first", entries: [{ id: "echo", kind: "workflow", module: "./echo.mjs", export: "workflow", label: "Echo" }] }, null, 2)}\n`);
    await writeFile(path.join(project, "echo.mjs"), ENTRY);

    // Controls: each trap records when sprung, so an empty record later means nothing sprang it.
    // positiveControl loads @omega/core (import) and @omega/bench (require) from the installed CLI's directory:
    // the plants Node would reach first from there are live, so an empty record later means none was loaded.
    const loaded = await positiveControl(pkg, marker, { env: npmEnv });
    receipt.controls = { planted: names.length, plantedIn: ["ws/app/node_modules (the project)", "ws/node_modules (the planted workspace)"],
      loaded: loaded.map((line) => line.replace(/ ran from .*$/, "")) };
    await run(process.execPath, ["-e", `require(${JSON.stringify(path.join(ws, ".pnpmfile.cjs"))})`], { env: npmEnv });
    await run("pnpm", ["--version"], { cwd: ws, env });
    const sprung = await plantRecord(marker);
    receipt.controls.pnpmfile = sprung.includes("planted .pnpmfile.cjs ran");
    receipt.controls.shim = sprung.includes("pnpm ran in");
    await rm(marker, { force: true });
    check(`controls: ${names.length} @omega/* plants are planted; @omega/core (import) and @omega/bench (require) load from the installed CLI's directory; the .pnpmfile.cjs and the pnpm shim record`,
      ["@omega/core import", "@omega/bench require"].every((what) => receipt.controls.loaded.includes(what)) && receipt.controls.pnpmfile && receipt.controls.shim, receipt.controls);

    const before = await docker(["image", "inspect", tag]);
    check("the runtime tag is not on the Docker host (a first deploy)", before.code !== 0 && /no such (image|object)/i.test(before.stderr), { exit: before.code });
    const args = [path.join(pkg, "omega-launch.cjs"), "deploy", "--local-docker", "--project", project, "--name", "deploy-first", "--prefix", prefix, "--runtime-image", tag, "--json",
      ...(baseImage === undefined ? [] : ["--base-image", baseImage])];
    const started = Date.now();
    const result = await run(process.execPath, args, { cwd: project, env, timeoutMs: 1_200_000 });
    receipt.deployMs = Date.now() - started;
    if (result.code === 0) deployed = JSON.parse(result.stdout);
    check("omega deploy --local-docker builds the runtime and deploys the project", result.code === 0 && deployed.runtimeBuilt === true && deployed.runtimeImage === tag,
      result.code === 0 ? { revision: deployed.revision, runtimeBuilt: deployed.runtimeBuilt, entries: deployed.entries.map((entry) => `${entry.id}:${entry.status}`) } : { exit: result.code, stderr: result.stderr.slice(-1500) });

    const labels = JSON.parse((await docker(["image", "inspect", tag, "--format", "{{json .Config.Labels}}"])).stdout || "{}");
    const version = (await docker(["run", "--rm", "--network", "none", tag, "--version"])).stdout.trim();
    check("the runtime is built from the package (its label) and runs the release (omega --version)", labels["org.omega.runtime.source"] === "package" && version === manifest.version, { labels, version });
    const listed = await docker(["run", "--rm", "--network", "none", "--entrypoint", "sh", tag, "-c", "cd /srv/omega && find . -type f ! -path './app/*' ! -path './sbom/*' | LC_ALL=C sort | xargs sha256sum"]);
    const image = Object.fromEntries(listed.stdout.trim().split("\n").filter(Boolean).map((line) => { const [sum, file] = line.split(/\s+/); return [file.replace(/^\.\//, ""), sum]; }));
    const own = await digests(pkg);
    const differ = [...new Set([...Object.keys(own), ...Object.keys(image)])].filter((file) => own[file] !== image[file]);
    check("the files under /srv/omega in the runtime are exactly the installed package's files, byte for byte", listed.code === 0 && differ.length === 0, { files: Object.keys(image).length, differ: differ.slice(0, 10) });

    const health = await (await fetch(`${deployed.url}/health`)).json();
    const token = (await readFile(deployed.tokenFile, "utf8")).trim();
    const response = await fetch(`${deployed.url}/studio/v1/runs`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ entry: "echo", input: { said: "first deploy" } }) });
    const ran = await response.json();
    check("/health names the deployment and a run of its entry returns its input", health.status === "ok" && health.deployment?.name === "deploy-first" && response.ok && JSON.stringify(ran.output).includes("first deploy"),
      { health, run: { status: ran.status, output: ran.output } });
  } finally {
    const torn = await run(process.execPath, [path.join(app, "node_modules", ...dist.names.npm.split("/"), "omega-launch.cjs"), "deploy", "teardown", "--local-docker", "--project", project, "--name", "deploy-first", "--prefix", prefix, "--yes", "--json"], { cwd: project, env });
    const removed = await docker(["image", "rm", tag]);
    const left = await docker(["image", "ls", "--all", "--filter", `label=org.omega.deploy.prefix=${prefix}`, "--format", "{{.ID}}"]);
    receipt.teardown = { exit: torn.code, runtimeRemoved: removed.code === 0, imagesLeft: left.stdout.trim().split("\n").filter(Boolean).length };
  }
  const record = await plantRecord(marker);
  check("nothing from the user's tree ran: no plant, no .pnpmfile.cjs, no package manager", record === "", record === "" ? undefined : record.split("\n"));
  check("teardown removed the deployment and the runtime this proof built", receipt.teardown.exit === 0 && receipt.teardown.runtimeRemoved && receipt.teardown.imagesLeft === 0, receipt.teardown);
  return receipt;
}

async function main() {
  const { values } = parseArgs({ options: { release: { type: "string" }, work: { type: "string" }, "base-image": { type: "string" }, receipt: { type: "string" } } });
  if (!values.release || !values.work) {
    process.stderr.write("usage: DOCKER_HOST=<daemon> deploy-first-proof.mjs --release <dir>/npm --work <empty dir> [--base-image <ref>] [--receipt <file>]\n");
    process.exit(2);
  }
  const receipt = await deployFirstProof({ releaseDir: path.resolve(values.release), work: path.resolve(values.work), baseImage: values["base-image"] });
  if (values.receipt) await writeFile(values.receipt, `${JSON.stringify(receipt, null, 1)}\n`);
  process.stdout.write(`PASSED ${receipt.checks.length}/${receipt.checks.length}\n`);
}

if (import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch((error) => {
    process.stderr.write(`deploy-first proof FAILED: ${error.stack ?? error}\n`);
    process.exit(1);
  });
}
