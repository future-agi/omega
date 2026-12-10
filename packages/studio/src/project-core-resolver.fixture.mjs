// Native boundary tests, not provider-mask claims. Refusal controls observe whether actual module
// top-level code wrote a recorder. Wire coverage is in the separate built-worker driver.
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as scope from "../dist/module-scope.js";

const [name, scratch] = process.argv.slice(2);
// Snapshot before any project setup; the wrapper launches this fixture without preloads.
const startup = Object.freeze({ execArgv: Object.freeze([...process.execArgv]),
  nodeOptions: process.env.NODE_OPTIONS ?? "", preserveSymlinks: process.env.NODE_PRESERVE_SYMLINKS ?? "",
  preserveSymlinksMain: process.env.NODE_PRESERVE_SYMLINKS_MAIN ?? "" });
const PUBLISHED = "@future-agi/omega-core";
const WORKSPACE = "@omega/core";
function check(ok, code) { if (!ok) throw Object.assign(new Error(code), { probeCode: code }); }
async function json(file, value) { await writeFile(file, JSON.stringify(value)); }
async function text(file) { try { return await readFile(file, "utf8"); } catch { return ""; } }
async function packageAt(root, coordinate, recorder, options = {}) {
  const directory = path.join(root, "node_modules", coordinate);
  await mkdir(directory, { recursive: true });
  await json(path.join(directory, "package.json"), {
    name: options.alias ?? coordinate, type: "module",
    exports: options.exports ?? { ".": { import: "./index.mjs", require: "./forbidden.cjs" } }
  });
  await writeFile(path.join(directory, "index.mjs"), `import { appendFileSync } from "node:fs"; appendFileSync(${JSON.stringify(recorder)}, "imported\\n"); export function registerKnownSecretValuesSource() {}\n`);
  await writeFile(path.join(directory, "forbidden.cjs"), `require("node:fs").appendFileSync(${JSON.stringify(recorder)}, "REQUIRE\\n"); module.exports = {};\n`);
  return directory;
}
async function project(label = "project", module = "./entry.mjs") {
  const root = path.join(scratch, label);
  await mkdir(root, { recursive: true });
  await writeFile(path.join(root, "entry.mjs"), "export const harmless = true;\n");
  await json(path.join(root, "omega.studio.json"), { entries: [{ id: "probe", kind: "workflow", module, export: "workflow" }] });
  // Explicit old package shadows the workspace's pnpm link. This is not a mock of resolution:
  // it is a real, unsupported root export, so tests never accidentally use a hoisted core.
  const old = path.join(root, "node_modules", WORKSPACE);
  await mkdir(old, { recursive: true });
  await json(path.join(old, "package.json"), { name: WORKSPACE, main: "./old.cjs" });
  return { root, url: pathToFileURL(path.join(root, "entry.mjs")).href, target: { kind: "project", path: root } };
}
async function refused(operation, message = "Studio refused this project's own Omega core (the @omega/core or @future-agi/omega-core in the project's node_modules). Studio loads that copy only when it can confirm it is the Omega core this omega serve or omega dev runs, or a published copy that passes Studio's checks, and it could not confirm either here (or could not check the project's node_modules safely). Serve the project with the omega that created it, or remove the project's node_modules copy of the core.") {
  let pending;
  try { pending = operation(); } catch { check(false, "synchronous-refusal"); }
  check(pending instanceof Promise, "not-a-promise");
  try { await pending; } catch (error) {
    check(error.code === "ERR_OMEGA_MODULE_SCOPE" && error.message === message, "typed-value-free-refusal");
    return;
  }
  check(false, "refusal-missing");
}
async function main() {
  check(typeof scratch === "string", "scratch-missing");
  if (name === "held-user") {
    const fixture = await project();
    for (const held of [WORKSPACE, "@omega/core-internal"]) {
      let error;
      try { scope.userModuleUrl(held, fixture.root); } catch (caught) { error = caught; }
      check(error?.code === "ERR_OMEGA_HELD_NAME", "held-name-not-refused");
    }
    // Published core is ESM-only: the old general resolver must not silently acquire this new
    // entry-anchored import-condition privilege. The new bridge alone performs this resolution.
    const record = path.join(scratch, "published-user-record");
    await packageAt(fixture.root, PUBLISHED, record, { exports: { ".": { import: "./index.mjs" } } });
    let error;
    try { scope.userModuleUrl(PUBLISHED, fixture.root); } catch (caught) { error = caught; }
    check(error?.code === "ERR_OMEGA_MODULE_SCOPE" && (await text(record)) === "", "general-resolver-expanded");
    return;
  }
  // Deliberate API-contract RED on the base; not a missing-import setup error or wire proof.
  check(typeof scope.importProjectDependency === "function", "reviewed-api-not-implemented");
  const { withProjectCoreEntries } = await import("../dist/worker/project-core-entry-scope.js");
  const fixture = await project();
  const recorder = path.join(scratch, "recorder.txt");
  await writeFile(recorder, "");
  const within = (operation) => withProjectCoreEntries(fixture.target, operation);
  const load = (url = fixture.url) => scope.importProjectDependency(url, startup);
  if (name === "admission") {
    await packageAt(fixture.root, PUBLISHED, recorder);
    await refused(() => load()); // Merely knowing a file URL is not admission.
    const outside = path.join(scratch, "outside.mjs"); await writeFile(outside, "export const outside = true;");
    const unlisted = path.join(fixture.root, "unlisted.mjs"); await writeFile(unlisted, "export const unlisted = true;");
    await within(async () => {
      await refused(() => load(pathToFileURL(outside).href));
      await refused(() => load(pathToFileURL(unlisted).href));
    });
    const escaped = await project("escaped", "../outside.mjs");
    await refused(() => withProjectCoreEntries(escaped.target, () => load(pathToFileURL(outside).href)), "Studio refused project-core entry admission.");
    const linked = await project("linked-entry");
    await rm(path.join(linked.root, "entry.mjs"));
    await symlink(outside, path.join(linked.root, "entry.mjs"));
    await refused(() => withProjectCoreEntries(linked.target, () => load(linked.url)), "Studio refused project-core entry admission.");
    check((await text(recorder)) === "", "unadmitted-module-executed");
  } else if (name === "normalization") {
    await packageAt(fixture.root, PUBLISHED, recorder);
    await within(async () => {
      for (const url of ["data:text/javascript,export default 1", "http://127.0.0.1/", "//127.0.0.1/entry.mjs", "file://user:pass@localhost/entry.mjs", fixture.url + "?ignored", fixture.url + "#ignored", "file://other-host/entry.mjs"]) await refused(() => load(url));
      check((await text(recorder)) === "", "invalid-url-executed");
      // WHATWG-normalized equivalents still refer to the same admitted real file.
      for (const url of [" \t" + fixture.url, fixture.url.replace("/entry.mjs", "/dir/../entry.mjs"), fixture.url.replace("/entry.mjs", "/%2e/entry.mjs"), fixture.url.replaceAll("/", "\\")]) {
        const modules = await load(url); check(modules.length === 1, "normalized-admitted-url");
      }
    });
  } else if (name === "symlink") {
    const external = path.join(scratch, "external"); await mkdir(external);
    const escaped = await packageAt(external, PUBLISHED, recorder);
    await mkdir(path.join(fixture.root, "node_modules", "@future-agi"), { recursive: true });
    await symlink(escaped, path.join(fixture.root, "node_modules", PUBLISHED), "dir");
    await within(() => refused(() => load()));
    for (const segment of ["node_modules", "node_modules/@future-agi"]) {
      const one = await project(segment.includes("@") ? "scope-link" : "modules-link");
      await rm(path.join(one.root, segment), { recursive: true, force: true });
      await symlink(path.join(external, segment), path.join(one.root, segment), "dir");
      await withProjectCoreEntries(one.target, () => refused(() => scope.importProjectDependency(one.url, startup)));
    }
    const exported = await project("export-link");
    const exportedPackage = await packageAt(exported.root, PUBLISHED, recorder);
    await rm(path.join(exportedPackage, "index.mjs"));
    await symlink(path.join(escaped, "index.mjs"), path.join(exportedPackage, "index.mjs"));
    await withProjectCoreEntries(exported.target, () => refused(() => scope.importProjectDependency(exported.url, startup)));
    check((await text(recorder)) === "", "symlink-target-executed");
  } else if (name === "exports") {
    const bad = [
      { ".": { import: "../outside.mjs" } }, { ".": { import: "data:text/javascript,export default 1" } },
      { ".": { import: "http://127.0.0.1/" } }, { ".": { import: "./%2e%2e/outside.mjs" } },
      { ".": { node: "./forbidden.cjs", import: "./index.mjs" } }, { ".": { default: "./forbidden.cjs", import: "./index.mjs" } },
      { ".": { "module-sync": "./forbidden.cjs", import: "./index.mjs" } }, { ".": { development: "./forbidden.cjs", import: "./index.mjs" } },
      { ".": { import: ["./index.mjs"] } }, { ".": { import: "./node_modules/hidden.mjs" } }
    ];
    for (let i = 0; i < bad.length; i++) {
      const one = await project(`export-${i}`); await packageAt(one.root, PUBLISHED, recorder, { exports: bad[i] });
      await withProjectCoreEntries(one.target, () => refused(() => scope.importProjectDependency(one.url, startup)));
    }
    check((await text(recorder)) === "", "non-root-export-executed");
    await packageAt(fixture.root, PUBLISHED, recorder);
    await within(async () => { check((await load()).length === 1, "import-export-positive"); });
    check((await text(recorder)) === "imported\n", "require-condition-used");
  } else if (name === "alias") {
    await packageAt(fixture.root, PUBLISHED, recorder, { alias: "ki09-users-own-package" });
    await within(async () => { check((await load()).length === 1, "alias-not-imported"); });
    check((await text(recorder)) === "imported\n", "alias-code-not-executed");
  } else if (name === "lookalike") {
    for (const coordinate of [PUBLISHED + "-internal", PUBLISHED + "2", "@omega/core-internal"]) await packageAt(fixture.root, coordinate, recorder);
    await within(async () => { check((await load()).length === 0, "lookalike-resolved"); });
    check((await text(recorder)) === "", "lookalike-executed");
  } else if (name === "walk") {
    // This is the Node-22.13-compatible path, not a fallback hidden behind findPackageJSON.
    await packageAt(fixture.root, PUBLISHED, recorder);
    await mkdir(path.join(fixture.root, "nested", "deep"), { recursive: true });
    const entry = path.join(fixture.root, "nested", "deep", "entry.mjs");
    await writeFile(entry, "export const entry = true;");
    await json(path.join(fixture.root, "omega.studio.json"), { entries: [{ id: "probe", kind: "workflow", module: "./nested/deep/entry.mjs", export: "workflow" }] });
    await within(async () => { check((await load(pathToFileURL(entry).href)).length === 1, "upward-import-walk"); });
    check((await text(recorder)) === "imported\n", "walk-import-not-executed");
  } else check(false, "unknown-case");
}
main().then(
  () => process.stdout.write(JSON.stringify({ case: name, status: "PASS", kind: "native-resolver-boundary" }) + "\n"),
  (error) => { process.stdout.write(JSON.stringify({ case: name, status: "FAIL", code: error?.probeCode ?? "fixture-setup-or-runtime" }) + "\n"); process.exitCode = 1; }
);
