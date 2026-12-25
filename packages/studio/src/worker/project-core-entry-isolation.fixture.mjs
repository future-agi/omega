// Source-only packet: this fixture runs later against a normally built candidate tree.
// It exercises native admission and the unchanged real worker/ordinary entry loader, not mocks.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [name, scratchArgument] = process.argv.slice(2);
const admissionMessage = "Studio refused project-core entry admission.";
const redCases = new Set([
  "admission-directory", "admission-root-directory", "worker-directory-first", "worker-directory-last"
]);
let phase = "setup";
let controlPassed = false;

const workflow = {
  id: "entry-isolation", name: "Entry isolation", version: "1", entryNodeIds: ["input"], outputNodeId: "answer",
  nodes: [
    { id: "input", kind: "input", label: "Input" },
    { id: "answer", kind: "agent", label: "Answer", config: { agentId: "isolation-agent" } }
  ],
  edges: [{ id: "next", source: "input", target: "answer", kind: "next" }]
};
const valid = { id: "valid", kind: "workflow", module: "./valid.mjs", export: "workflow" };
const directoryEntry = { id: "directory", kind: "workflow", module: "./directory", export: "workflow" };
const missing = { id: "missing", kind: "workflow", module: "./missing.mjs", export: "workflow" };

async function json(file, value) { await writeFile(file, JSON.stringify(value)); }
async function manifest(fixture, entries) {
  await json(path.join(fixture.root, "omega.studio.json"), { name: "Entry isolation", entries });
}
async function makeProject(scratch) {
  const root = path.join(scratch, "project");
  const report = path.join(root, "imports.jsonl");
  await mkdir(path.join(root, "directory"), { recursive: true });
  await json(path.join(root, "package.json"), { name: "entry-isolation-fixture", private: true, type: "module" });
  await writeFile(report, "");
  await writeFile(path.join(root, "unlisted.mjs"), "export const unlisted = true;\n");
  await writeFile(path.join(root, "valid.mjs"), [
    'import { appendFileSync } from "node:fs";',
    `appendFileSync(${JSON.stringify(report)}, JSON.stringify({ pid: process.pid }) + "\\n");`,
    `export const workflow = ${JSON.stringify(workflow)};`,
    ""
  ].join("\n"));
  // A dependency-free graph needs no project core. Real, local main-only packages stop the
  // bridge's ancestor walk at its already-supported old-core skip branch (module-scope.ts).
  // In particular, the checkout's hoisted @omega/core symlink must not be the unrelated failure.
  // These manifests are identical for the valid-only control and the mixed project. No resolver,
  // registration function, worker or ordinary entry loader is monkey-patched or mocked.
  for (const coordinate of ["@future-agi/omega-core", "@omega/core"]) {
    const packageRoot = path.join(root, "node_modules", coordinate);
    await mkdir(packageRoot, { recursive: true });
    await json(path.join(packageRoot, "package.json"), { name: coordinate, main: "./old.cjs" });
    await writeFile(path.join(packageRoot, "old.cjs"), "module.exports = {};\n");
  }
  const fixture = { root, report, target: { kind: "project", path: root } };
  await manifest(fixture, [valid]);
  return fixture;
}
function passedControl() {
  controlPassed = true;
  process.stdout.write(JSON.stringify({ case: name, stage: "valid-only-control", status: "PASS" }) + "\n");
}
async function imports(fixture) {
  return (await readFile(fixture.report, "utf8")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}
async function admittedOnlyValid(api, fixture, unadmitted = []) {
  const root = await realpath(fixture.root);
  const validUrl = pathToFileURL(await realpath(path.join(root, "valid.mjs"))).href;
  assert.equal(api.admittedProjectCoreRoot(validUrl), undefined, "No ambient admission before a load");
  let calls = 0;
  const result = await api.withProjectCoreEntries(fixture.target, async (entries) => {
    calls += 1;
    assert.deepEqual(entries, [validUrl], "Only the regular declared file is admitted");
    assert.equal(api.admittedProjectCoreRoot(validUrl), root);
    for (const file of unadmitted) assert.equal(api.admittedProjectCoreRoot(pathToFileURL(file).href), undefined);
    await Promise.resolve();
    assert.equal(api.admittedProjectCoreRoot(validUrl), root, "Admission survives the awaited loader callback");
    return "loaded";
  });
  assert.equal(result, "loaded");
  assert.equal(calls, 1);
  assert.equal(api.admittedProjectCoreRoot(validUrl), undefined, "Admission does not leak after a load");
  assert.deepEqual(await imports(fixture), [], "Admission does not evaluate entry modules");
}
async function outsideDeclaration(scratch, fixture, kind) {
  // A sibling with the root as a string prefix catches lexical-prefix containment mistakes too.
  const outside = path.join(scratch, "project-outside");
  await mkdir(outside);
  const externalFile = path.join(outside, "entry.mjs");
  await writeFile(externalFile, "export const outside = true;\n");
  const isDirectory = kind.includes("directory");
  const target = isDirectory ? outside : externalFile;
  let file = target;
  if (kind.endsWith("-link")) {
    file = path.join(fixture.root, isDirectory ? "directory-link" : "file-link.mjs");
    await symlink(target, file, isDirectory ? "dir" : "file");
  }
  assert.equal(await realpath(file), target, "The outside target must exist; a missing path is not a refusal control");
  return { id: "outside", kind: "workflow", module: file, export: "workflow" };
}
async function refusedAdmission(api, fixture) {
  let called = false;
  await assert.rejects(() => api.withProjectCoreEntries(fixture.target, async () => { called = true; }), (error) => {
    assert.ok(error instanceof api.ProjectCoreAdmissionError);
    assert.equal(error.code, "ERR_OMEGA_MODULE_SCOPE");
    assert.equal(error.message, admissionMessage);
    return true;
  });
  assert.equal(called, false, "An outside existing entry refuses before any loader callback");
  assert.deepEqual(await imports(fixture), []);
}
async function realWorker(StudioWorkerHost, fixture, entries, extraCheck = () => {}) {
  const before = await imports(fixture);
  const host = await StudioWorkerHost.start({ target: fixture.target, root: fixture.root, reload: "restart", env: process.env });
  try {
    const info = host.info();
    assert.equal(info.state, "ready");
    assert.equal(typeof info.pid, "number");
    assert.notEqual(info.pid, process.pid, "Use a real child worker, not the parent loader");
    assert.deepEqual(host.project.entries.map((entry) => entry.id), entries.map((entry) => entry.id));
    const loaded = host.project.entries.find((entry) => entry.id === "valid");
    assert.ok(loaded, "The valid entry is retained");
    assert.equal(loaded.loadError, undefined);
    assert.equal(loaded.body?.workflow?.id, workflow.id);
    assert.equal(loaded.body.workflow.name, workflow.name);
    assert.deepEqual(loaded.body.workflow.nodes.map(({ id, kind }) => ({ id, kind })), workflow.nodes.map(({ id, kind }) => ({ id, kind })));
    assert.deepEqual(loaded.body.workflow.edges.map(({ source, target }) => ({ source, target })), [{ source: "input", target: "answer" }]);
    assert.ok(loaded.body?.fixture, "The valid workflow remains available to run through the worker");
    assert.equal(typeof loaded.body.fixture.app?.runWorkflow, "function");
    assert.deepEqual(await imports(fixture), [...before, { pid: info.pid }], "Exactly one real entry evaluation in this worker");
    await extraCheck(host.project);
  } finally {
    await host.close();
  }
}

async function main() {
  assert.ok(scratchArgument, "The wrapper must provide a scratch directory");
  // Canonicalize OS temp aliases before building packages: the bridge compares canonical paths.
  const scratch = await realpath(scratchArgument);
  const fixture = await makeProject(scratch);
  if (name.startsWith("worker-")) {
    const { StudioWorkerHost } = await import("../../dist/worker/host.js");
    phase = "valid-only-worker-control";
    await realWorker(StudioWorkerHost, fixture, [valid]);
    passedControl();
    if (name === "worker-valid-only") return;
    if (name === "worker-outside-directory") {
      const outside = await outsideDeclaration(scratch, fixture, "outside-directory");
      await manifest(fixture, [valid, outside]);
      const before = await imports(fixture);
      phase = "outside-worker-guard";
      // A wrongly accepted worker must still be closed before this guard fails.
      await assert.rejects(async () => {
        const host = await StudioWorkerHost.start({ target: fixture.target, root: fixture.root, reload: "restart", env: process.env });
        await host.close();
      }, { name: "ProjectCoreAdmissionError", code: "ERR_OMEGA_MODULE_SCOPE", message: admissionMessage });
      assert.deepEqual(await imports(fixture), before, "Outside refusal must precede valid entry evaluation too");
      return;
    }
    let entries;
    if (name === "worker-directory-first") entries = [directoryEntry, valid];
    else if (name === "worker-directory-last") entries = [valid, directoryEntry];
    else if (name === "worker-missing") entries = [valid, missing];
    else throw new Error("Unknown worker case");
    // Only the declaration list changes. Same root, source, packages, worker route and flags as control.
    await manifest(fixture, entries);
    assert.equal(existsSync(path.join(fixture.root, "missing.mjs")), false);
    phase = name === "worker-missing" ? "missing-worker-guard" : "directory-worker-regression";
    await realWorker(StudioWorkerHost, fixture, entries, (project) => {
      const id = name === "worker-missing" ? "missing" : "directory";
      const failed = project.entries.find((entry) => entry.id === id);
      assert.ok(failed, "The failing declaration is reported, not dropped");
      assert.equal(failed.body, undefined);
      if (id === "missing") {
        assert.deepEqual(failed.loadError, {
          code: "module_not_found",
          message: 'Entry "missing": module ./missing.mjs was not found.',
          hint: "Module paths in omega.studio.json are relative to the manifest."
        });
      } else {
        assert.equal(failed.loadError?.code, "module_failed");
        assert.match(failed.loadError.message, /^Entry "directory": importing \.\/directory failed:/);
        assert.match(failed.loadError.message, /ERR_UNSUPPORTED_DIR_IMPORT$/);
        assert.match(failed.loadError.hint, /^An import names a folder\./);
      }
    });
    return;
  }

  const api = await import("../../dist/worker/project-core-entry-scope.js");
  phase = "regular-file-admission-control";
  await admittedOnlyValid(api, fixture, [path.join(fixture.root, "unlisted.mjs")]);
  passedControl();
  if (name === "admission-regular") return;
  if (name === "admission-directory" || name === "admission-root-directory") {
    const module = name === "admission-root-directory" ? "." : "./directory";
    await manifest(fixture, [{ ...directoryEntry, module }, valid]);
    phase = "directory-admission-regression";
    await admittedOnlyValid(api, fixture, [path.resolve(fixture.root, module)]);
  } else if (name === "admission-missing") {
    const outsideMissing = path.join(scratch, "outside-missing.mjs");
    assert.equal(existsSync(outsideMissing), false);
    assert.equal(existsSync(path.join(fixture.root, "missing.mjs")), false);
    await manifest(fixture, [valid, missing, { ...missing, id: "outside-missing", module: outsideMissing }]);
    phase = "missing-admission-guard";
    await admittedOnlyValid(api, fixture, [path.join(fixture.root, "missing.mjs"), outsideMissing]);
  } else if (["outside-file", "outside-directory", "outside-file-link", "outside-directory-link"].includes(name)) {
    const outside = await outsideDeclaration(scratch, fixture, name);
    await manifest(fixture, [valid, outside]);
    phase = "outside-admission-guard";
    await refusedAdmission(api, fixture);
  } else throw new Error("Unknown admission case");
}

main().then(
  () => process.stdout.write(JSON.stringify({ case: name, status: "PASS", controlPassed, kind: "local-entry-isolation" }) + "\n"),
  (error) => {
    // A dependency-loading refusal, invalid graph, missing dist or failed valid-only control is NOT F05 RED.
    const namedRedObserved = redCases.has(name) && controlPassed &&
      ["directory-admission-regression", "directory-worker-regression"].includes(phase) &&
      error?.name === "ProjectCoreAdmissionError" && error?.code === "ERR_OMEGA_MODULE_SCOPE" && error?.message === admissionMessage;
    process.stdout.write(JSON.stringify({
      case: name, status: "FAIL", phase, controlPassed, namedRedObserved,
      code: error?.code ?? null, message: error instanceof Error ? error.message : String(error)
    }) + "\n");
    process.exitCode = 1;
  }
);
