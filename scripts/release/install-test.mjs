#!/usr/bin/env node
// The L16 install test: install Omega from a registry into an empty project, as a user would, and run
// what the docs promise. Runs the same way on macOS and inside a Linux container.
//
//   OMEGA_INSTALL_AUTH=<org>:<password> node scripts/release/install-test.mjs \
//     --registry http://127.0.0.1:48731/ --version 0.0.1 --work <empty dir> [--manifest <release>/npm/MANIFEST.json]
//     [--public-registry https://registry.npmjs.org/]
//
// Checks, in order: the install pulls only the configured names from the given registry and nothing
// named @omega/* or omega-agents (the third-party-held names; the proving registry serves decoys under
// them); `omega --version` and `omega --help` from a project install and from a global (--prefix)
// install; `omega update` on that install names the npm command (npm owns the files), `--yes` swaps
// nothing and `rollback` names only the published package; `omega init` writes a project on the
// published names that installs, starts and type-checks (lib/init-probe.mjs; its public dependencies,
// tsx and typescript, come from --public-registry); the SDK imports under its published name; the
// quickstart prints exactly what docs/public-docs/get-started/quickstart.md documents;
// three cookbooks' keyless tests pass; `omega dev` serves and runs the Studio `router` entry
// (lib/omega-dev-probe.mjs). Every check after the install runs with a hostile package planted under
// every @omega/* workspace name in the project's node_modules, the global prefix's lib/node_modules and
// the work directory's node_modules (lib/held-name-plants.mjs; a positive control loads them on purpose
// from inside each installed CLI package first); none of them may run. Writes a JSON receipt. Exits 1
// on the first failed check.

import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { DISTRIBUTION_FILE, REPO_ROOT, loadDistribution, npmScope, publishedNpmName } from "./coordinates.mjs";
import { writeCookbooks, writeQuickstart, writeStudioProject } from "./lib/install-fixtures.mjs";
import { heldWorkspaceNames, plantHeldNames, plantRecord, positiveControl } from "./lib/held-name-plants.mjs";
import { HELD_NAMES, probeOmegaInit } from "./lib/init-probe.mjs";
import { isolatedNpmEnv, npmCommand, run } from "./lib/npm.mjs";
import { probeOmegaDev } from "./lib/omega-dev-probe.mjs";

export const PUBLIC_REGISTRY = "https://registry.npmjs.org/";

async function findDirs(root, name, found = []) {
  for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory()) continue;
    const full = path.join(root, entry.name);
    if (entry.name === name) found.push(full);
    await findDirs(full, name, found);
  }
  return found;
}

export async function installTest({ registry, version, work, manifestFile, sourceRoot = REPO_ROOT, config = DISTRIBUTION_FILE, auth = process.env.OMEGA_INSTALL_AUTH, publicRegistry = PUBLIC_REGISTRY, log = (line) => process.stdout.write(`${line}\n`) }) {
  const dist = loadDistribution(config);
  const cli = dist.names.npm;
  const core = publishedNpmName(dist, "@omega/core");
  const protocol = publishedNpmName(dist, "@omega/studio-protocol");
  const sdk = publishedNpmName(dist, "@omega/sdk");
  const receipt = { registry, publicRegistry, version, names: dist.names, platform: `${process.platform}-${process.arch}`, node: process.version, os: `${os.type()} ${os.release()}`, steps: [] };
  const step = async (name, action) => {
    const started = Date.now();
    try {
      const detail = await action();
      receipt.steps.push({ name, ok: true, ms: Date.now() - started, ...(detail ? { detail } : {}) });
      log(`ok   ${name}${detail ? ` — ${typeof detail === "string" ? detail : JSON.stringify(detail).slice(0, 200)}` : ""}`);
    } catch (error) {
      receipt.steps.push({ name, ok: false, ms: Date.now() - started, error: String(error.message ?? error).slice(0, 4000) });
      log(`FAIL ${name} — ${error.message}`);
      throw error;
    }
  };
  if (!auth || !auth.includes(":")) throw new Error("set OMEGA_INSTALL_AUTH=<org>:<password> (the org's read identity on the registry)");

  const project = path.join(work, "project");
  const home = path.join(work, "home");
  await mkdir(project, { recursive: true });
  const url = new URL(registry);
  const authLine = `//${url.host}${url.pathname}:_auth=${Buffer.from(auth).toString("base64")}`;
  // A user's project setup: the registry for the scope (and, here, for everything, so a stray
  // dependency resolves only against the proving registry, which has no uplink).
  await writeFile(path.join(project, ".npmrc"), `registry=${registry}\n${npmScope(dist)}:registry=${registry}\n${authLine}\n`, { mode: 0o600 });
  await writeFile(path.join(project, "package.json"), `${JSON.stringify({ name: "omega-install-test", private: true, type: "module" }, null, 2)}\n`);
  const env = { ...(await isolatedNpmEnv(home)), OMEGA_DECOY_MARKER: path.join(work, "decoy-loaded") };
  const plantMarker = path.join(work, "plants-ran.log");
  const plantNames = await heldWorkspaceNames(sourceRoot);
  const node = process.execPath;
  const bin = path.join(project, "node_modules", ".bin", "omega");

  try {
    await step(`npm install ${cli} ${core} ${protocol} ${sdk} @${version}`, async () => {
      const result = await run(npmCommand(), ["install", `${cli}@${version}`, `${core}@${version}`, `${protocol}@${version}`, `${sdk}@${version}`, "--no-audit", "--no-fund"], { cwd: project, env });
      if (result.code !== 0) throw new Error(`npm install exited ${result.code}\n${result.stderr.slice(-3000)}`);
      return result.stdout.trim().split("\n").at(-1);
    });

    await step("the install holds no third-party-held name and resolves only from the registry", async () => {
      const lock = JSON.parse(await readFile(path.join(project, "package-lock.json"), "utf8"));
      const entries = Object.entries(lock.packages ?? {}).filter(([key]) => key !== "");
      const held = entries.filter(([key]) => HELD_NAMES.test(key));
      if (held.length > 0) throw new Error(`lockfile has held names: ${held.map(([key]) => key).join(", ")}`);
      const foreign = entries.filter(([, entry]) => entry.resolved && !entry.resolved.startsWith(registry));
      if (foreign.length > 0) throw new Error(`resolved outside ${registry}: ${foreign.map(([, entry]) => entry.resolved).join(", ")}`);
      const omegaDirs = await findDirs(path.join(project, "node_modules"), "@omega");
      if (omegaDirs.length > 0) throw new Error(`node_modules contains ${omegaDirs.join(", ")}`);
      if (existsSync(env.OMEGA_DECOY_MARKER)) throw new Error("a decoy package was loaded");
      if (manifestFile) {
        const manifest = JSON.parse(await readFile(manifestFile, "utf8"));
        for (const entry of manifest.packages) {
          const installed = lock.packages[`node_modules/${entry.published}`];
          if (installed && installed.integrity !== entry.integrity) throw new Error(`${entry.published}: installed ${installed.integrity}, packed ${entry.integrity}`);
        }
      }
      return { packages: entries.map(([key, entry]) => `${key.replace(/^node_modules\//, "")}@${entry.version}`) };
    });

    await step(`plant a hostile package under each of the ${plantNames.length} @omega/* workspace names in the project and the work directory (positive control: they load from the CLI's own directory)`, async () => {
      for (const dir of [path.join(project, "node_modules"), path.join(work, "node_modules")]) await plantHeldNames(dir, plantNames, plantMarker);
      const control = await positiveControl(path.join(project, "node_modules", ...cli.split("/")), plantMarker, { env });
      return { names: plantNames.length, control: control.length };
    });

    await step("omega --version and --help from the project install", async () => {
      const versionRun = await run(bin, ["--version"], { cwd: project, env });
      if (versionRun.code !== 0 || versionRun.stdout.trim() !== version) throw new Error(`--version: exit ${versionRun.code}, "${versionRun.stdout.trim()}" (expected ${version})\n${versionRun.stderr.slice(-1000)}`);
      const help = await run(bin, ["--help"], { cwd: project, env });
      if (help.code !== 0 || !/\bomega dev\b/.test(help.stdout)) throw new Error(`--help: exit ${help.code}; lists omega dev: ${/\bomega dev\b/.test(help.stdout)}\n${help.stderr.slice(-1000)}`);
      return `${versionRun.stdout.trim()}; help ${help.stdout.split("\n").length} lines, lists omega dev`;
    });

    await step("omega update sends a registry install to npm (no release server, no file swap, rollback names only the published package)", async () => {
      const update = await run(bin, ["update"], { cwd: project, env });
      if (update.code !== 0 || !update.stdout.includes(`npm install -g ${cli}@latest`)) throw new Error(`exit ${update.code}: ${update.stdout}${update.stderr.slice(-500)}`);
      const yes = await run(bin, ["update", "--yes"], { cwd: project, env });
      if (yes.code !== 1 || !yes.stdout.includes("not replacing files npm manages")) throw new Error(`update --yes: exit ${yes.code}: ${yes.stdout}${yes.stderr.slice(-500)}`);
      const rollback = await run(bin, ["update", "rollback"], { cwd: project, env });
      if (!rollback.stdout.includes(`npm i -g ${cli}@`) || HELD_NAMES.test(rollback.stdout)) throw new Error(`update rollback: exit ${rollback.code}: ${rollback.stdout}${rollback.stderr.slice(-500)}`);
      return { update: update.stdout.trim().split("\n")[0], yesExit: yes.code, rollback: rollback.stdout.trim() };
    });

    await step(`the SDK imports from its published name (${sdk})`, async () => {
      const probe = `const sdk = await import(${JSON.stringify(sdk)}); for (const name of ["runAgent", "tool", "createOmega", "defineHarness"]) if (typeof sdk[name] !== "function") throw new Error(name + " is not exported");`;
      const result = await run(node, ["--input-type=module", "-e", probe], { cwd: project, env });
      if (result.code !== 0) throw new Error(result.stderr.slice(-1500));
      return "runAgent, tool, createOmega, defineHarness";
    });

    await step(`npm install -g ${cli} (into a prefix) and run omega --version`, async () => {
      const prefix = path.join(work, "global");
      const result = await run(npmCommand(), ["install", "-g", "--prefix", prefix, `${cli}@${version}`, "--no-audit", "--no-fund", "--userconfig", path.join(project, ".npmrc")], { cwd: work, env });
      if (result.code !== 0) throw new Error(`npm install -g exited ${result.code}\n${result.stderr.slice(-2000)}`);
      const globalBin = process.platform === "win32" ? path.join(prefix, "omega.cmd") : path.join(prefix, "bin", "omega");
      await plantHeldNames(path.join(prefix, "lib", "node_modules"), plantNames, plantMarker);
      const control = await positiveControl(path.join(prefix, "lib", "node_modules", ...cli.split("/")), plantMarker, { env });
      const versionRun = await run(globalBin, ["--version"], { cwd: work, env });
      if (versionRun.code !== 0 || versionRun.stdout.trim() !== version) throw new Error(`global --version: exit ${versionRun.code}, "${versionRun.stdout.trim()}"`);
      return { bin: globalBin.replace(work, "<work>"), plantsInPrefix: plantNames.length, control: control.length };
    });

    await step("omega init writes a project on the published names that installs, starts and type-checks", async () => {
      const globalBin = process.platform === "win32" ? path.join(work, "global", "omega.cmd") : path.join(work, "global", "bin", "omega");
      receipt.omegaInit = await probeOmegaInit({ omega: globalBin, dist, version, registry, authLine, publicRegistry, sourceRoot, work, env, decoyMarker: env.OMEGA_DECOY_MARKER, log: (line) => log(`       ${line}`) });
      return { core: receipt.omegaInit.core, files: receipt.omegaInit.files, installed: receipt.omegaInit.installed.omega, start: receipt.omegaInit.start };
    });

    const documented = await writeQuickstart(dist, { sourceRoot, project });
    await step("the quickstart prints exactly what the docs document (no key, no network)", async () => {
      const hello = await run(node, ["quickstart/hello-no-key.ts"], { cwd: project, env });
      if (hello.code !== 0) throw new Error(`hello-no-key.ts exited ${hello.code}\n${hello.stderr.slice(-2000)}`);
      if (hello.stdout.trimEnd() !== documented.hello) throw new Error(`printed:\n${hello.stdout}\ndocumented:\n${documented.hello}`);
      const traced = await run(node, ["quickstart/hello-no-key.ts"], { cwd: project, env: { ...env, OMEGA_TRACE_FILE: ".omega/hello-trace.json" } });
      if (traced.code !== 0) throw new Error(`traced run exited ${traced.code}\n${traced.stderr.slice(-2000)}`);
      const trace = await run(node, ["quickstart/show-trace.ts"], { cwd: project, env });
      if (trace.code !== 0 || trace.stdout.trimEnd() !== documented.trace) throw new Error(`show-trace printed:\n${trace.stdout}\ndocumented:\n${documented.trace}\n${trace.stderr.slice(-1000)}`);
      return { hello: hello.stdout.trimEnd().split("\n"), traceEvents: trace.stdout.trimEnd().split("\n").length };
    });

    const cookbookTests = await writeCookbooks(dist, { sourceRoot, project });
    for (const testFile of cookbookTests) {
      await step(`cookbook ${path.basename(path.dirname(testFile))} (node --test, keyless)`, async () => {
        const result = await run(node, ["--test", testFile], { cwd: project, env, timeoutMs: 180_000 });
        const pass = Number(/# pass (\d+)/.exec(result.stdout)?.[1] ?? 0);
        const fail = Number(/# fail (\d+)/.exec(result.stdout)?.[1] ?? 0);
        if (result.code !== 0 || pass === 0 || fail !== 0) throw new Error(`exit ${result.code}, pass ${pass}, fail ${fail}\n${result.stdout.slice(-2000)}\n${result.stderr.slice(-1000)}`);
        return `pass ${pass}, fail 0`;
      });
    }

    const studioProject = await writeStudioProject(dist, { sourceRoot, project });
    await step("omega dev serves and runs the Studio router entry from the installed packages", async () => {
      const probe = await probeOmegaDev({ omega: [bin], project: studioProject, cwd: project, env, log: (line) => log(`       ${line}`) });
      receipt.omegaDev = probe;
      if (probe.exit?.code !== 0) throw new Error(`omega dev exited ${JSON.stringify(probe.exit)} after SIGINT`);
      return { run: probe.run, protocol: probe.info?.protocolVersion ?? probe.info?.protocol, checks: probe.checks.length };
    });

    await step("no decoy (third-party-held name) was ever loaded, from the registry or from the tree", async () => {
      if (existsSync(env.OMEGA_DECOY_MARKER)) throw new Error(await readFile(env.OMEGA_DECOY_MARKER, "utf8"));
      const planted = await plantRecord(plantMarker);
      if (planted !== "") throw new Error(`a planted @omega/* package ran:\n${planted}`);
      return "registry decoy marker absent; plant marker empty";
    });
    receipt.ok = true;
  } catch (error) {
    receipt.ok = false;
    receipt.error = String(error.message ?? error).slice(0, 4000);
  }
  return receipt;
}

async function main() {
  const { values } = parseArgs({ options: { registry: { type: "string" }, version: { type: "string" }, work: { type: "string" }, manifest: { type: "string" }, receipt: { type: "string" }, source: { type: "string" }, config: { type: "string" }, "public-registry": { type: "string" } } });
  if (!values.registry || !values.version || !values.work) {
    process.stderr.write("usage: OMEGA_INSTALL_AUTH=<org>:<password> install-test.mjs --registry <url> --version <x.y.z> --work <empty dir> [--manifest <MANIFEST.json>] [--receipt <file>]\n");
    process.exit(2);
  }
  const receipt = await installTest({
    registry: values.registry,
    version: values.version,
    work: path.resolve(values.work),
    manifestFile: values.manifest,
    sourceRoot: values.source ? path.resolve(values.source) : REPO_ROOT,
    config: values.config ?? DISTRIBUTION_FILE,
    publicRegistry: values["public-registry"] ?? PUBLIC_REGISTRY
  });
  if (values.receipt) await writeFile(values.receipt, `${JSON.stringify(receipt, null, 2)}\n`);
  process.stdout.write(`install test ${receipt.ok ? "PASSED" : "FAILED"}: ${receipt.steps.filter((entry) => entry.ok).length}/${receipt.steps.length} steps on ${receipt.platform} (${receipt.node})\n`);
  process.exit(receipt.ok ? 0 : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  main().catch((error) => {
    process.stderr.write(`install-test failed: ${error.stack ?? error}\n`);
    process.exit(1);
  });
}
