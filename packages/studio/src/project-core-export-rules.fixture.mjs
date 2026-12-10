// Local export-class controls through the real built worker and loader. Not a packed-layout,
// masking, C3 mutation, C5 identity, or inherited-launcher-conditions acceptance driver.
import { execFile, fork } from "node:child_process";
import { mkdir, readFile, realpath, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { fixtureWorkerPlan } from "./worker-bootstrap.fixture-helper.mjs";

const run = promisify(execFile);
const workerFile = fileURLToPath(new URL("../dist/worker/worker-main.js", import.meta.url));
const PUBLISHED = "@future-agi/omega-core";
const WARNING = "Studio: project-core masking unavailable for an entry (core missing or too old). Upgrade the project's core.";
const DISCLOSURE = "Studio: project-core masking covers only core copies resolved by project entries; other copies are not registered.";
const REFUSAL = "Studio refused this project's own Omega core (the @omega/core or @future-agi/omega-core in the project's node_modules). Studio loads that copy only when it can confirm it is the Omega core this omega serve or omega dev runs, or a published copy that passes Studio's checks, and it could not confirm either here (or could not check the project's node_modules safely). Serve the project with the omega that created it, or remove the project's node_modules copy of the core.";
const workflow = {
  id: "probe", name: "Export rules probe", version: "1", entryNodeIds: ["input"], outputNodeId: "answer",
  nodes: [{ id: "input", kind: "input", label: "Input" }, { id: "answer", kind: "agent", label: "Answer", config: { agentId: "probe" } }],
  edges: [{ id: "next", source: "input", target: "answer", kind: "next" }]
};
const unsafeTargets = {
  traversal: "./lib/../recorder.mjs", outside: "../outside.mjs", dot: "./lib/./recorder.mjs",
  empty: "./lib//recorder.mjs", backslash: "./bad\\recorder.mjs", percent: "./%72ecorder.mjs",
  query: "./recorder.mjs?ignored", fragment: "./recorder.mjs#ignored",
  lowercase: "./node_modules/recorder.mjs", mixed: "./Node_Modules/recorder.mjs",
  relative: "recorder.mjs"
};
function check(ok, code) { if (!ok) throw Object.assign(new Error(code), { probeCode: code }); }
async function json(file, value) { await writeFile(file, JSON.stringify(value)); }
function environment(home) {
  return Object.assign(Object.create(null), {
    PATH: process.env.PATH ?? "", HOME: home, TMPDIR: home, TMP: home, TEMP: home,
    ...(process.env.SystemRoot === undefined ? {} : { SystemRoot: process.env.SystemRoot })
  });
}
function bounded(promise, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error(label), { probeCode: label })), 15000); })
  ]).finally(() => clearTimeout(timer));
}

async function project(scratch, label, useCore = false) {
  const root = path.join(scratch, label);
  await mkdir(root, { recursive: true });
  const recorder = path.join(root, "events.txt");
  await writeFile(recorder, "");
  await json(path.join(root, "package.json"), { name: "export-rules-project", type: "module" });
  await json(path.join(root, "omega.studio.json"), {
    name: "Export rules", env: { G1_EXPORT_SETUP: "synthetic-export-rules-control" },
    entries: [{ id: "probe", kind: "workflow", module: "./entry.mjs", export: "workflow" }]
  });
  await writeFile(path.join(root, "entry.mjs"), `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(recorder)}, "ENTRY_START\\n");
${useCore ? `await import(${JSON.stringify(PUBLISHED)});` : ""}
appendFileSync(${JSON.stringify(recorder)}, "ENTRY_DONE\\n");
export const workflow = ${JSON.stringify(workflow)};
`);
  // Stop the old bridge walking into the checkout's unrelated workspace symlink. This main-only
  // package is never imported and is not a second internal-name core or a C5 identity claim.
  const shadow = path.join(root, "node_modules", "@omega", "core");
  await mkdir(shadow, { recursive: true });
  await json(path.join(shadow, "package.json"), { name: "@omega/core", main: "./unused.cjs" });
  await writeFile(path.join(shadow, "unused.cjs"), "throw new Error('workspace-shadow-must-not-execute');\n");
  const packageRoot = path.join(root, "node_modules", PUBLISHED);
  await mkdir(packageRoot, { recursive: true });
  check(await realpath(packageRoot) === packageRoot, "noncanonical-setup-root");
  return { root, packageRoot, recorder };
}
async function recorderAt(file, recorder, register = true) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(recorder)}, "CORE\\n");
${register ? `export function registerKnownSecretValuesSource(source) {
  if (typeof source !== "function" || !Array.isArray(source())) throw new Error("registration-source-shape");
  appendFileSync(${JSON.stringify(recorder)}, "REGISTER\\n");
}` : "export const oldCore = true;"}
`);
}
async function manifest(one, exports) {
  await json(path.join(one.packageRoot, "package.json"), { name: PUBLISHED, type: "module", exports });
}
async function liveness(one, file, register = true) {
  check((await stat(file)).isFile(), "recorder-file-missing");
  // Separate native process, no product bridge, and no cache shared with the later worker. Use the
  // EXACT physical recorder, including mixed-case directories. Missing files cannot pass silence.
  await run(process.execPath, ["--input-type=module", "-e", `const core = await import(process.argv[1]);
if (process.argv[2] === "yes") core.registerKnownSecretValuesSource(() => []);`, pathToFileURL(file).href, register ? "yes" : "no"], {
    cwd: one.root, env: environment(one.root), timeout: 15000, maxBuffer: 1024 * 1024
  });
  check(await readFile(one.recorder, "utf8") === (register ? "CORE\nREGISTER\n" : "CORE\n"), "recorder-liveness");
  await writeFile(one.recorder, "");
}

async function loadWorker(one) {
  const { StudioIpc } = await import("../dist/worker/ipc.js");
  // Record the exact native fork inputs before ready/load or manifest environment changes.
  const env = environment(one.root);
  if (process.env.NODE_OPTIONS !== undefined) env.NODE_OPTIONS = process.env.NODE_OPTIONS;
  // The copy note (DISCLOSURE) prints only under NODE_DEBUG=omega-studio; omega dev's default output leaves it out.
  env.NODE_DEBUG = "omega-studio";
  const plan = await fixtureWorkerPlan(workerFile, one.root, { env, execArgv: [...process.execArgv] });
  const startup = plan.startup;
  const child = fork(plan.file, [...plan.args], {
    cwd: one.root, env: plan.env, execArgv: [...plan.execArgv],
    stdio: ["ignore", "pipe", "pipe", "ipc"], serialization: "json"
  });
  const ipc = new StudioIpc(child);
  let stderr = "";
  let handshakes = 0;
  let readySeen = false;
  let rejectReady;
  child.stdout.on("data", () => {});
  child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
  const closed = new Promise((resolve) => {
    // A parent-initiated IPC disconnect can produce exit without ChildProcess close.
    // Still drain both pipes before checking warning/disclosure output or reporting a result.
    let exited = false;
    const drained = () => {
      if (exited && child.stdout.readableEnded && child.stderr.readableEnded) resolve();
    };
    child.once("close", resolve);
    child.once("exit", () => { exited = true; drained(); });
    child.stdout.once("end", drained);
    child.stderr.once("end", drained);
  });
  const ready = new Promise((resolve, reject) => {
    rejectReady = reject;
    ipc.onNotice("ready", () => { readySeen = true; resolve(); });
  });
  const failed = (error) => { rejectReady(error); ipc.close(error); };
  child.once("error", failed);
  child.once("exit", () => failed(new Error("worker-exited")));
  ipc.handle("secrets", async ({ values }) => {
    check(values.includes("synthetic-export-rules-control"), "manifest-handshake-values");
    handshakes++;
    await bounded(ipc.call("maskingHistory", { values: [] }), "history-handshake-timeout");
    return null;
  });
  let project;
  let error;
  try {
    await bounded(ready, "worker-ready-timeout");
    try {
      project = await bounded(ipc.call("load", { target: { kind: "project", path: one.root }, typescript: "none", startup }), "worker-load-timeout");
    } catch (caught) { error = caught; }
  } finally {
    let shutdownError;
    let forced = false;
    if (readySeen && child.connected) {
      try { await bounded(ipc.call("shutdown", {}), "worker-shutdown-timeout"); }
      catch (caught) { shutdownError = caught; }
    }
    if (child.connected) child.disconnect();
    const timer = setTimeout(() => { forced = true; child.kill("SIGKILL"); }, 2000);
    try { await bounded(closed, "worker-close-timeout"); } finally { clearTimeout(timer); ipc.close(new Error("fixture-complete")); }
    check(!forced && shutdownError === undefined, "worker-cleanup-failed");
  }
  check(readySeen && handshakes === 1, "worker-load-setup");
  return { project, error, stderr };
}
function loaded(result) {
  if (result.error !== undefined) {
    check(result.error.code === "ERR_OMEGA_MODULE_SCOPE" && result.error.message === REFUSAL, "unexpected-load-error");
    check(false, "legacy-load-refused");
  }
  check(result.project?.entries.length === 1 && result.project.entries[0].body?.workflow?.id === "probe" &&
    result.project.entries[0].loadError === undefined, "ordinary-entry-load");
}
async function positive(scratch, label = "setup", target = "./index.mjs") {
  const one = await project(scratch, label);
  const file = path.join(one.packageRoot, target);
  await recorderAt(file, one.recorder);
  await manifest(one, { ".": { import: target } });
  await liveness(one, file);
  const result = await loadWorker(one);
  check(result.error === undefined, "positive-bridge-load");
  loaded(result);
  check(await readFile(one.recorder, "utf8") === "CORE\nREGISTER\nENTRY_START\nENTRY_DONE\n", "positive-registration-before-entry");
  check(!result.stderr.includes(WARNING) && result.stderr.includes(DISCLOSURE), "positive-disclosure");
}
async function refusal(one) {
  const result = await loadWorker(one);
  const events = await readFile(one.recorder, "utf8");
  check(events === "", "refused-target-or-entry-executed");
  check(result.error?.code === "ERR_OMEGA_MODULE_SCOPE" && result.error.message === REFUSAL &&
    result.error.name === "ModuleScopeError", "typed-dependency-refusal-missing");
  check(!result.stderr.includes(WARNING), "unsafe-target-treated-as-old-core");
}
async function legacy(scratch, shape, useCore, objectOld = false) {
  const one = await project(scratch, "subject", useCore);
  const file = path.join(one.packageRoot, "legacy.mjs");
  // String roots deliberately expose a live registration function: safe skip must not evaluate
  // them just to inspect that function. The retained object-old control has no registration API.
  await recorderAt(file, one.recorder, !objectOld);
  await manifest(one, objectOld ? { ".": { import: "./legacy.mjs" } } : shape === "top" ? "./legacy.mjs" : { ".": "./legacy.mjs" });
  await liveness(one, file, !objectOld);
  const result = await loadWorker(one);
  loaded(result);
  const expected = objectOld ? "CORE\nENTRY_START\nENTRY_DONE\n" : useCore ? "ENTRY_START\nCORE\nENTRY_DONE\n" : "ENTRY_START\nENTRY_DONE\n";
  check(await readFile(one.recorder, "utf8") === expected, "legacy-evaluation-order");
  check(result.stderr.includes(WARNING) && !result.stderr.includes(DISCLOSURE), "legacy-warning-missing");
}
async function invalidTarget(scratch, shape, label) {
  const one = await project(scratch, "subject");
  const target = unsafeTargets[label];
  check(typeof target === "string", "unknown-target-case");
  // These three are syntax GUARDs, not exact-physical-target exploit REDs. A literal POSIX
  // backslash becomes an encoded separator in a file URL; literal ?/# after .mjs become part
  // of the filename/extension, not URL search/hash. Windows also interprets/restricts these
  // names differently. Never require a native import of those literal filenames as setup.
  const portableTarget = label === "backslash" ? "./bad/recorder.mjs" :
    label === "query" || label === "fragment" ? "./recorder.mjs" : undefined;
  // Prove the separator/URL interpretation has a live, bridge-loadable recorder on this host.
  // Keep the raw unsafe export below: normalizing it must not turn the negative into a pass.
  if (portableTarget !== undefined) await positive(scratch, "syntax-control", portableTarget);
  // Other controls retain the exact physical path the old bridge would open, including
  // dot/traversal/empty components. Syntax GUARDs use only portable physical recorder names.
  const file = path.join(one.packageRoot, portableTarget ?? target);
  await recorderAt(file, one.recorder);
  if (label === "traversal" || label === "dot" || label === "empty") await mkdir(path.join(one.packageRoot, "lib"), { recursive: true });
  await manifest(one, shape === "import" ? { ".": { import: target } } : shape === "top" ? target : { ".": target });
  await liveness(one, file);
  await refusal(one);
}
async function topology(scratch, label) {
  const one = await project(scratch, "subject");
  const live = path.join(one.root, "external.mjs");
  await recorderAt(live, one.recorder);
  await liveness(one, live);
  if (label === "symlink") {
    await symlink(live, path.join(one.packageRoot, "legacy.mjs"));
    await manifest(one, { ".": "./legacy.mjs" });
  } else if (label === "manifest-symlink") {
    const externalManifest = path.join(one.root, "external-package.json");
    await json(externalManifest, { name: PUBLISHED, type: "module", exports: { ".": "./legacy.mjs" } });
    await recorderAt(path.join(one.packageRoot, "legacy.mjs"), one.recorder);
    await liveness(one, path.join(one.packageRoot, "legacy.mjs"));
    await symlink(externalManifest, path.join(one.packageRoot, "package.json"));
  } else if (label === "directory") {
    await mkdir(path.join(one.packageRoot, "directory"));
    await manifest(one, { ".": "./directory" });
  } else if (label === "missing") {
    await manifest(one, { ".": "./missing.mjs" });
  } else check(false, "unknown-topology-case");
  // Missing/directory are explicitly target-type GUARDs, not recorder-based exploit REDs.
  await refusal(one);
}
async function malformed(scratch, label) {
  const one = await project(scratch, "subject");
  const file = path.join(one.packageRoot, "index.mjs");
  await recorderAt(file, one.recorder);
  await liveness(one, file);
  if (label === "json") await writeFile(path.join(one.packageRoot, "package.json"), "{invalid");
  else {
    const roots = { array: ["./index.mjs"], null: null, number: 7, boolean: true, "import-array": { import: ["./index.mjs"] } };
    check(Object.hasOwn(roots, label), "unknown-malformed-case");
    await manifest(one, { ".": roots[label] });
  }
  await refusal(one);
}

function shapedExport(shape, target) {
  check(["top", "dot", "import"].includes(shape), "unknown-containment-shape");
  return shape === "top" ? target : shape === "dot" ? { ".": target } : { ".": { import: target } };
}
async function containedTarget(scratch, shape, target, linked = false) {
  const one = await project(scratch, "subject");
  const file = path.join(one.packageRoot, target);
  await recorderAt(file, one.recorder);
  const exported = linked ? "./alias.mjs" : target;
  if (linked) await symlink(file, path.join(one.packageRoot, exported));
  check(await realpath(path.join(one.packageRoot, exported)) === file, "contained-target-setup");
  await manifest(one, shapedExport(shape, exported));
  // A real recorder at the exact canonical two-dot name must work independently of the bridge.
  await liveness(one, file);
  const result = await loadWorker(one);
  if (result.error !== undefined) {
    check(result.error.name === "ModuleScopeError" && result.error.code === "ERR_OMEGA_MODULE_SCOPE" &&
      result.error.message === REFUSAL, "unexpected-contained-target-error");
    check(await readFile(one.recorder, "utf8") === "" && !result.stderr.includes(WARNING), "unexpected-contained-refusal-effects");
    check(false, "contained-target-refused");
  }
  loaded(result);
  const expected = shape === "import" ? "CORE\nREGISTER\nENTRY_START\nENTRY_DONE\n" : "ENTRY_START\nENTRY_DONE\n";
  check(await readFile(one.recorder, "utf8") === expected, "contained-target-evaluation-order");
  check(result.stderr.includes(WARNING) === (shape !== "import") && result.stderr.includes(DISCLOSURE) === (shape === "import"), "contained-target-disclosure");
}
async function escapedTarget(scratch, shape, label) {
  const one = await project(scratch, "subject");
  const parent = path.dirname(one.packageRoot);
  const locations = {
    "parent-file": path.join(parent, "parent-recorder.mjs"),
    "sibling-file": path.join(parent, "other-core", "recorder.mjs"),
    "prefix-collision": path.join(`${one.packageRoot}-sibling`, "recorder.mjs"),
    "parent-directory": parent
  };
  check(Object.hasOwn(locations, label), "unknown-containment-escape");
  const outside = locations[label];
  const live = label === "parent-directory" ? path.join(parent, "parent-recorder.mjs") : outside;
  await recorderAt(live, one.recorder);
  await liveness(one, live);
  const alias = path.join(one.packageRoot, "alias.mjs");
  await symlink(outside, alias);
  check(await realpath(alias) === outside, "escape-link-setup");
  const relative = path.relative(one.packageRoot, outside);
  check(label === "parent-directory" ? relative === ".." : relative.startsWith(`..${path.sep}`), "escape-location-setup");
  if (label === "prefix-collision") check(outside.startsWith(one.packageRoot) && !outside.startsWith(one.packageRoot + path.sep), "prefix-collision-setup");
  // Exact-parent is a directory/type GUARD, not an independently live module target. Its real
  // sibling recorder and the common positive prove setup, not execution of a directory.
  check(label === "parent-directory" ? (await stat(alias)).isDirectory() : (await stat(alias)).isFile(), "escape-target-type-setup");
  await manifest(one, shapedExport(shape, "./alias.mjs"));
  await refusal(one);
}

async function main() {
  const [name, scratchInput] = process.argv.slice(2);
  check(typeof name === "string" && typeof scratchInput === "string", "arguments");
  const scratch = await realpath(scratchInput);
  // Every subject gets an independently passing built-worker/loader/bridge positive first.
  // Broken builds, workspace links, admission or conditional resolution cannot count as RED.
  await positive(scratch);
  if (name === "positive") return;
  const contained = {
    "legacy-top-two-dot-file-skip": ["top", "./..legacy.mjs"],
    "legacy-dot-two-dot-file-skip": ["dot", "./..legacy.mjs"],
    "legacy-top-two-dot-directory-skip": ["top", "./..compat/legacy.mjs"],
    "legacy-dot-two-dot-directory-skip": ["dot", "./..compat/legacy.mjs"],
    "import-two-dot-file": ["import", "./..legacy.mjs"],
    "import-two-dot-directory": ["import", "./..compat/legacy.mjs"]
  };
  if (Object.hasOwn(contained, name)) return containedTarget(scratch, ...contained[name]);
  if (name.startsWith("contained-link-")) return containedTarget(scratch, name.slice("contained-link-".length), "./..compat/..legacy.mjs", true);
  const escaped = /^escape-(top|dot|import)-(parent-file|sibling-file|prefix-collision|parent-directory)$/.exec(name);
  if (escaped) return escapedTarget(scratch, escaped[1], escaped[2]);
  if (name === "case-preserving-lookalike") return positive(scratch, "subject", "./LiB/Node_Modulesish/recorder.mjs");
  const mixed = {
    "mixed-title": "./Node_Modules/recorder.mjs",
    "mixed-upper": "./NODE_MODULES/recorder.mjs",
    "mixed-nested": "./lib/nOdE_mOdUlEs/recorder.mjs"
  };
  if (Object.hasOwn(mixed, name)) {
    const one = await project(scratch, "subject");
    const target = mixed[name];
    const file = path.join(one.packageRoot, target);
    await recorderAt(file, one.recorder);
    await manifest(one, { ".": { import: target } });
    await liveness(one, file);
    return refusal(one);
  }
  if (name === "legacy-dot-skip") return legacy(scratch, "dot", false);
  if (name === "legacy-dot-entry-use") return legacy(scratch, "dot", true);
  if (name === "legacy-top-skip") return legacy(scratch, "top", false);
  if (name === "legacy-top-entry-use") return legacy(scratch, "top", true);
  if (name === "object-old-core") return legacy(scratch, "dot", false, true);
  if (name.startsWith("unsafe-dot-")) return invalidTarget(scratch, "dot", name.slice("unsafe-dot-".length));
  if (name.startsWith("unsafe-top-")) return invalidTarget(scratch, "top", name.slice("unsafe-top-".length));
  if (name.startsWith("unsafe-import-")) return invalidTarget(scratch, "import", name.slice("unsafe-import-".length));
  if (name.startsWith("topology-")) return topology(scratch, name.slice("topology-".length));
  if (name.startsWith("malformed-")) return malformed(scratch, name.slice("malformed-".length));
  check(false, "unknown-case");
}
main().then(
  () => process.stdout.write(JSON.stringify({ case: process.argv[2], status: "PASS", kind: "local-export-worker-control", certifying: false }) + "\n"),
  (error) => {
    process.stdout.write(JSON.stringify({ case: process.argv[2], status: "FAIL", code: error?.probeCode ?? "fixture-setup-or-runtime", certifying: false }) + "\n");
    process.exitCode = 1;
  }
);
