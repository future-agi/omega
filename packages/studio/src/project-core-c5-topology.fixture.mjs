// C5 topology controls. Ordinary built checkout only; no runtime or packed acceptance claim here.
// This static import belongs to the trusted fixture, just as worker-main's static core import does.
// It happens before any project exists. Never import a project candidate to discover its identity.
import * as trustedCheckoutCore from "@omega/core";
import { execFile } from "node:child_process";
import { lstat, mkdir, readFile, realpath, rename, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { importProjectDependency } from "../dist/module-scope.js";
import { withProjectCoreEntries } from "../dist/worker/project-core-entry-scope.js";

const run = promisify(execFile);
const [name, scratchInput] = process.argv.slice(2);
const startup = Object.freeze({ execArgv: Object.freeze([...process.execArgv]),
  nodeOptions: process.env.NODE_OPTIONS ?? "", preserveSymlinks: process.env.NODE_PRESERVE_SYMLINKS ?? "",
  preserveSymlinksMain: process.env.NODE_PRESERVE_SYMLINKS_MAIN ?? "" });
const PUBLISHED = "@future-agi/omega-core";
const WORKSPACE = "@omega/core";
const REFUSAL = "Studio refused this project's own Omega core (the @omega/core or @future-agi/omega-core in the project's node_modules). Studio loads that copy only when it can confirm it is the Omega core this omega serve or omega dev runs, or a published copy that passes Studio's checks, and it could not confirm either here (or could not check the project's node_modules safely). Serve the project with the omega that created it, or remove the project's node_modules copy of the core.";
const workspaceCases = ["workspace-root", "workspace-nested"];
const positiveCases = ["pnpm-positive", "pnpm-alias"];
const escapeCases = ["external-package", "multi-hop-reentry", "pnpm-root-escape", "manifest-escape", "export-escape"];
const topology = workspaceCases.includes(name) ? "same-instance-workspace-reuse" : positiveCases.includes(name) ? "distinct-published-link" : "unadmitted-candidate";
let phase = "setup";
let controlPassed = false;
function check(ok, code) { if (!ok) throw Object.assign(new Error(code), { probeCode: code }); }
async function json(file, value) { await writeFile(file, JSON.stringify(value)); }
function environment(home) {
  return Object.assign(Object.create(null), {
    PATH: process.env.PATH ?? "", HOME: home, TMPDIR: home, TMP: home, TEMP: home,
    ...(process.env.SystemRoot === undefined ? {} : { SystemRoot: process.env.SystemRoot })
  });
}
async function shadow(root, coordinate) {
  const directory = path.join(root, "node_modules", coordinate);
  await mkdir(directory, { recursive: true });
  await json(path.join(directory, "package.json"), { name: coordinate, main: "./unused.cjs" });
  await writeFile(path.join(directory, "unused.cjs"), "throw new Error('unrelated-core-shadow-must-not-execute');\n");
}
async function project(scratch, nested = false) {
  const root = path.join(scratch, "project");
  const entry = path.join(root, nested ? "nested/deep/entry.mjs" : "entry.mjs");
  await mkdir(path.dirname(entry), { recursive: true });
  const events = path.join(root, "events.txt");
  await writeFile(events, "");
  // The bridge's admission is not permission to evaluate this entry in a resolver control.
  await writeFile(entry, `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(events)}, "ENTRY\\n");\n`);
  await json(path.join(root, "omega.studio.json"), {
    entries: [{ id: "probe", kind: "workflow", module: `./${path.relative(root, entry).split(path.sep).join("/")}`, export: "workflow" }]
  });
  return { root, entry, events, url: pathToFileURL(entry).href, target: { kind: "project", path: root } };
}
async function recorderModule(file, events) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(events)}, "IMPORT\\n");
export function registerKnownSecretValuesSource(source) {
  if (typeof source !== "function" || source()[0] !== "synthetic-c5-marker") throw new Error("source-shape");
  appendFileSync(${JSON.stringify(events)}, "REGISTER\\n");
  return () => {};
}
`);
}
async function recorderPackage(directory, events, coordinate = PUBLISHED, alias = false) {
  await mkdir(directory, { recursive: true });
  await json(path.join(directory, "package.json"), {
    name: alias ? "c5-user-owned-alias" : coordinate, version: "0.0.0", type: "module", exports: { ".": { import: "./index.mjs" } }
  });
  const file = path.join(directory, "index.mjs");
  await recorderModule(file, events);
  return file;
}
async function liveness(one, file) {
  const canonical = await realpath(file);
  check((await lstat(canonical)).isFile(), "recorder-file-setup");
  // Recorder liveness ONLY, not a candidate identity probe: separate process and module cache.
  // The actual bridge process has never evaluated this recorder, whether held-name or published.
  await run(process.execPath, ["--input-type=module", "-e",
    'const core = await import(process.argv[1]); core.registerKnownSecretValuesSource(() => ["synthetic-c5-marker"]);',
    pathToFileURL(canonical).href], { cwd: one.root, env: environment(one.root), timeout: 15000, maxBuffer: 1024 * 1024 });
  check(await readFile(one.events, "utf8") === "IMPORT\nREGISTER\n", "recorder-liveness");
  await writeFile(one.events, "");
  controlPassed = true;
}
async function bridge(one, registeredCore) {
  return withProjectCoreEntries(one.target, async (entries) => {
    check(entries.length === 1 && entries[0] === one.url, "entry-admission-setup");
    return importProjectDependency(one.url, startup, registeredCore);
  });
}
async function refused(one) {
  let caught;
  try { await bridge(one); } catch (error) { caught = error; }
  check(caught?.name === "ModuleScopeError" && caught.code === "ERR_OMEGA_MODULE_SCOPE" && caught.message === REFUSAL, "typed-value-free-refusal");
  check(await readFile(one.events, "utf8") === "", "unadmitted-target-or-entry-executed");
}
async function trustedWorkspace(scratch) {
  // Fixed producer import, not a project candidate. Its retained namespace must also be the
  // fixture's pre-existing static namespace, not merely an equal exported function.
  const { registerWorkerCore } = await import("../dist/worker/core-origin.js");
  const registration = registerWorkerCore(() => ["synthetic-c5-marker"]);
  try {
    check(registration.core.namespace === trustedCheckoutCore, "producer-static-namespace-identity");
    check(typeof registration.stop === "function", "trusted-registration-lifetime");
    const one = await project(scratch, name === "workspace-nested");
    await shadow(one.root, PUBLISHED);
    const trustedRoot = await realpath(fileURLToPath(new URL("../../core/", import.meta.url)));
    const trustedEntry = await realpath(fileURLToPath(import.meta.resolve(WORKSPACE)));
    check(trustedEntry === path.join(trustedRoot, "dist", "index.js"), "trusted-static-checkout-anchor");
    const slot = path.join(one.root, "node_modules", WORKSPACE);
    await mkdir(path.dirname(slot), { recursive: true });
    await symlink(trustedRoot, slot, "dir");
    check((await lstat(slot)).isSymbolicLink() && await realpath(slot) === trustedRoot, "genuine-workspace-link");
    check(typeof trustedCheckoutCore.registerKnownSecretValuesSource === "function", "trusted-registration-api");
    controlPassed = true;
    phase = "trusted-namespace-reuse";
    const modules = await bridge(one, registration.core);
    check(modules.length === 1 && modules[0] === trustedCheckoutCore, "not-exact-already-registered-namespace");
    check(await readFile(one.events, "utf8") === "", "entry-executed-during-identity-check");
  } finally { registration.stop(); }
}
async function plantedWorkspace(scratch) {
  const one = await project(scratch);
  await shadow(one.root, PUBLISHED);
  const file = await recorderPackage(path.join(one.root, "node_modules", WORKSPACE), one.events, WORKSPACE);
  await liveness(one, file);
  phase = "planted-internal-refusal";
  let modules;
  let caught;
  try { modules = await bridge(one); } catch (error) { caught = error; }
  // Refusing or ignoring an untrusted internal candidate are both non-admission. Returning it,
  // or importing it and then deciding it is untrusted, is never a successful negative.
  if (caught !== undefined) check(caught.name === "ModuleScopeError" && caught.code === "ERR_OMEGA_MODULE_SCOPE" && caught.message === REFUSAL, "typed-held-candidate-refusal");
  else check(Array.isArray(modules) && modules.length === 0, "planted-internal-copy-admitted");
  check(await readFile(one.events, "utf8") === "", "planted-internal-copy-executed");
}
async function publishedLink(scratch) {
  const one = await project(scratch);
  await shadow(one.root, WORKSPACE);
  const modules = path.join(one.root, "node_modules");
  const store = path.join(modules, ".pnpm");
  const outside = path.join(scratch, "outside");
  await mkdir(outside, { recursive: true });
  if (name === "pnpm-root-escape") {
    const externalStore = path.join(outside, "store");
    await mkdir(externalStore);
    await symlink(externalStore, store, "dir");
    check((await lstat(store)).isSymbolicLink() && await realpath(store) === externalStore, "store-escape-setup");
  } else {
    await mkdir(store);
    check(await realpath(store) === store, "canonical-store-setup");
  }
  const packageRoot = path.join(store, "@future-agi+omega-core@0.0.0", "node_modules", PUBLISHED);
  const externalPackage = path.join(outside, "package");
  const selected = name === "external-package" ? externalPackage : packageRoot;
  let live = await recorderPackage(selected, one.events, PUBLISHED, name === "pnpm-alias");
  const slot = path.join(modules, PUBLISHED);
  await mkdir(path.dirname(slot), { recursive: true });
  let linkTarget = selected;
  if (name === "multi-hop-reentry") {
    linkTarget = path.join(outside, "reentry");
    await symlink(packageRoot, linkTarget, "dir");
    check((await lstat(linkTarget)).isSymbolicLink() && await realpath(linkTarget) === packageRoot, "reentry-intermediate-setup");
  }
  await symlink(linkTarget, slot, "dir");
  check((await lstat(slot)).isSymbolicLink() && await realpath(slot) === await realpath(selected), "published-link-setup");
  if (name === "manifest-escape") {
    const manifest = path.join(selected, "package.json");
    const escaped = path.join(outside, "package.json");
    await rename(manifest, escaped);
    await symlink(escaped, manifest);
    check(await realpath(manifest) === escaped, "manifest-escape-setup");
  } else if (name === "export-escape") {
    const escaped = path.join(outside, "index.mjs");
    await rename(live, escaped);
    await symlink(escaped, live);
    check(await realpath(live) === escaped, "export-escape-setup");
    live = escaped;
  }
  await liveness(one, live);
  phase = "published-link-admission";
  if (escapeCases.includes(name)) return refused(one);
  check(positiveCases.includes(name), "unknown-positive-case");
  const admitted = await bridge(one);
  check(admitted.length === 1 && typeof admitted[0].registerKnownSecretValuesSource === "function", "published-link-not-admitted");
  admitted[0].registerKnownSecretValuesSource(() => ["synthetic-c5-marker"]);
  check(await readFile(one.events, "utf8") === "IMPORT\nREGISTER\n", "published-link-registration-or-entry-order");
}
async function main() {
  check(typeof scratchInput === "string", "scratch-required");
  check([...workspaceCases, ...positiveCases, ...escapeCases, "planted-workspace-copy"].includes(name), "unknown-case");
  // This fixture covers ordinary default Node semantics, not custom conditions or symlink flags.
  check(process.execArgv.length === 0, "ordinary-node-flags-required");
  const scratch = await realpath(scratchInput);
  if (workspaceCases.includes(name)) return trustedWorkspace(scratch);
  if (name === "planted-workspace-copy") return plantedWorkspace(scratch);
  return publishedLink(scratch);
}
main().then(
  () => process.stdout.write(JSON.stringify({ case: name, topology, status: "PASS", controlPassed, certifying: false }) + "\n"),
  (error) => {
    process.stdout.write(JSON.stringify({ case: name, topology, status: "FAIL", phase, controlPassed, code: error?.probeCode ?? "setup-or-runtime", certifying: false }) + "\n");
    process.exitCode = 1;
  }
);
