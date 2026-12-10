// Admission-time link controls. Native workspace reuse remains a positive obligation, never an
// inverted refusal test. Recorder modules do not establish packed production masking.
import { cp, lstat, mkdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { originControl as faultOriginControl } from "./worker/core-origin.fixture.mjs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  PUBLISHED, check, json, project, recorderAt, liveness, manifest, loadWorker, checkoutWorker,
  bundledWorker, loaded, refused, finish, withPhase, caseInsensitiveNotRun
} from "./project-core-conditions.fixture.mjs";

async function caseInsensitiveVolume(directory) {
  return withPhase("case-volume-probe", async () => {
    // Probe the actual scratch volume, not process.platform or a possibly missing subject target.
    const probe = path.join(directory, "case-capability-probe");
    const alternate = path.join(directory, "CASE-CAPABILITY-PROBE");
    await writeFile(probe, "case-capability-control", { flag: "wx" });
    try {
      const exact = await realpath(probe);
      check((await lstat(probe)).isFile(), "setup-case-probe-file");
      let aliased;
      try { aliased = await realpath(alternate); }
      catch (error) {
        if (error?.code !== "ENOENT") throw error;
        // ENOENT only means case sensitivity if the file we just created is still present.
        check(await realpath(probe) === exact && (await lstat(probe)).isFile(), "setup-case-probe-file");
        return false;
      }
      check(aliased === exact, "setup-case-probe-file");
      return true;
    } finally { await rm(probe); }
  });
}
async function packageAt(one, root, name = PUBLISHED, label = "linked") {
  await mkdir(root, { recursive: true });
  await json(path.join(root, "package.json"), { name, version: "0.0.0", type: "module", exports: { ".": { import: "./index.mjs" } } });
  const file = path.join(root, "index.mjs");
  await recorderAt(file, one.recorder, label);
  await liveness(one, file, label);
  return file;
}
async function originControl(name, scratch) {
  if (name !== "origin-simulated-bundle") return faultOriginControl(name, scratch);
  // Keep the real-file basename control with exact ordinary-built producer bytes. Only its
  // new relative dependency needs a shim; the resolver/loader remain the ordinary-built ones.
  const source = new URL("../dist/worker/core-origin.js", import.meta.url);
  const worker = path.join(scratch, "worker");
  await mkdir(worker);
  const file = path.join(worker, "studio-worker.mjs");
  await cp(source, file);
  await writeFile(path.join(scratch, "package.json"), JSON.stringify({ type: "module" }));
  await writeFile(path.join(scratch, "module-scope.js"),
    `export { resolveWorkerCoreUrl, loadWorkerCoreNamespace } from ${JSON.stringify(new URL("../dist/module-scope.js", import.meta.url).href)};\n`);
  await symlink(fileURLToPath(new URL("../node_modules", import.meta.url)), path.join(scratch, "node_modules"), "dir");
  const control = path.join(worker, "resolve-control.mjs");
  await writeFile(control, 'export const resolved = import.meta.resolve("@omega/core");\n');
  const { resolved } = await import(pathToFileURL(control).href);
  check(new URL(resolved).protocol === "file:", "setup-bundle-resolve-must-succeed");
  const { registerWorkerCore } = await import(pathToFileURL(file).href);
  const binding = registerWorkerCore(() => []);
  try {
    check(binding.core.namespace === undefined, "bundle-retained-namespace");
    check(binding.core.origin?.mode === "embedded-bundle" && !Object.hasOwn(binding.core.origin, "url"), "bundle-invented-native-origin");
  } finally { binding.stop(); }
}
async function links(name, scratch) {
  if (name.startsWith("origin-")) return originControl(name, scratch);
  const directory = path.join(await realpath(scratch), "project");
  await mkdir(directory);
  if (name === "trusted-workspace-link" || name === "embedded-workspace-refused") {
    const one = await project(directory, { shadow: false, useCore: false });
    const core = await realpath(fileURLToPath(new URL("../../core", import.meta.url)));
    const own = JSON.parse(await readFile(path.join(core, "package.json"), "utf8"));
    check(own.name === "@omega/core", "setup-checkout-core-coordinate");
    const target = path.join(one.root, "node_modules", "@omega", "core");
    await mkdir(path.dirname(target), { recursive: true });
    await symlink(core, target, "dir");
    check((await lstat(target)).isSymbolicLink() && await realpath(target) === core, "setup-genuine-workspace-link");
    // C5's separate direct fixture asserts strict retained-namespace equality. This is the actual
    // worker loading control, not an import of a candidate to discover trusted identity.
    const result = await loadWorker(one, name === "trusted-workspace-link" ? checkoutWorker : bundledWorker);
    if (name === "embedded-workspace-refused") return refused(one, result, "embedded-workspace-entry-executed");
    loaded(result, "trusted-workspace-link-refused");
    check(await readFile(one.recorder, "utf8") === "ENTRY_START\nENTRY_DONE\n", "workspace-entry-not-loaded");
    return;
  }
  if (name === "workspace-different-instance") {
    const one = await project(directory, { shadow: false, useCore: false });
    const candidate = path.join(await realpath(scratch), "untrusted-core");
    await packageAt(one, candidate, "@omega/core");
    const slot = path.join(one.root, "node_modules", "@omega/core");
    await mkdir(path.dirname(slot), { recursive: true });
    await symlink(candidate, slot, "dir");
    check((await lstat(slot)).isSymbolicLink() && await realpath(slot) === candidate, "setup-different-workspace-link");
    return refused(one, await loadWorker(one, checkoutWorker), "different-workspace-core-or-entry-executed");
  }
  if (["published-workspace-different-instance", "published-embedded-workspace-refused", "published-native-workspace-link"].includes(name)) {
    const one = await project(directory, { shadow: false });
    await packageAt(one, one.packageRoot);
    const matching = name === "published-native-workspace-link";
    const candidate = matching ? await realpath(fileURLToPath(new URL("../../core", import.meta.url))) :
      path.join(await realpath(scratch), "untrusted-core");
    if (matching) {
      const own = JSON.parse(await readFile(path.join(candidate, "package.json"), "utf8"));
      check(own.name === "@omega/core", "setup-checkout-core-coordinate");
    } else await packageAt(one, candidate, "@omega/core", "workspace");
    const slot = path.join(one.root, "node_modules", "@omega/core");
    await mkdir(path.dirname(slot), { recursive: true });
    await symlink(candidate, slot, "dir");
    check((await lstat(slot)).isSymbolicLink() && await realpath(slot) === candidate, "setup-combined-workspace-link");
    if (matching) {
      // Check accumulation explicitly: the worker already seeds its registration set with B,
      // so entry success alone would miss a bridge that silently returned only A.
      const { registerWorkerCore } = await import("../dist/worker/core-origin.js");
      const { withProjectCoreEntries } = await import("../dist/worker/project-core-entry-scope.js");
      const { importProjectDependency } = await import("../dist/module-scope.js");
      const binding = registerWorkerCore(() => []);
      try {
        check(binding.core.origin.mode === "native-esm", "setup-combined-native-origin");
        const startup = { execArgv: [...process.execArgv], nodeOptions: process.env.NODE_OPTIONS ?? "", preserveSymlinks: "", preserveSymlinksMain: "" };
        await withProjectCoreEntries({ kind: "project", path: one.root }, async (entries) => {
          check(entries.length === 1, "setup-combined-entry-admission");
          const cores = await importProjectDependency(entries[0], startup, binding.core);
          check(cores.length === 2 && new Set(cores).size === 2 && cores.includes(binding.core.namespace), "combined-retained-workspace-namespace-missing");
          const published = cores.find((core) => core !== binding.core.namespace);
          check(published?.registered === false && typeof published.registerKnownSecretValuesSource === "function", "combined-published-namespace-missing");
        });
        check(await readFile(one.recorder, "utf8") === "CORE:linked\n", "combined-bridge-unexpected-effects");
      } finally { binding.stop(); }
      // The following child is fresh; the direct probe cannot warm its module cache.
      await writeFile(one.recorder, "");
    }
    const result = await loadWorker(one, name === "published-embedded-workspace-refused" ? bundledWorker : checkoutWorker);
    if (!matching) return refused(one, result, "combined-core-or-entry-executed");
    loaded(result, "combined-native-workspace-refused");
    check(await readFile(one.recorder, "utf8") === "CORE:linked\nREGISTER:linked\nENTRY_START\nENTRY_DONE\n", "combined-registration-before-entry");
    return;
  }
  const one = await project(directory);
  const modules = path.join(one.root, "node_modules");
  await mkdir(path.dirname(one.packageRoot), { recursive: true });
  const store = path.join(modules, ".pnpm");
  let record = "@future-agi+omega-core@0.0.0";
  if (name === "alias-name") record = "@untrusted+alias@0.0.0";
  if (name === "extra-peer-suffix") record += "(peer@1.0.0)";
  const inner = name === "inner-coordinate-changing" ? "@untrusted/alias" : PUBLISHED;
  const stored = path.join(store, record, "node_modules", inner);
  const external = path.join(await realpath(scratch), "outside-project");
  const linked = ["confined-pnpm", "pnpm-manifest-alias", "multi-hop-reentry", "pnpm-root-escape",
    "above-root-store", "two-hop-link", "alias-name", "inner-coordinate-changing", "extra-peer-suffix",
    "case-variant-insensitive", "symlink-loop"];
  if (linked.includes(name)) {
    let selected = stored;
    if (name === "pnpm-root-escape") {
      await mkdir(external, { recursive: true });
      await symlink(external, store, "dir");
    }
    if (name === "above-root-store") selected = path.join(external, ".pnpm", record, "node_modules", PUBLISHED);
    await packageAt(one, selected, name === "pnpm-manifest-alias" ? "user-owned-manifest-alias" : PUBLISHED);
    let target = selected;
    if (name === "multi-hop-reentry" || name === "two-hop-link") {
      target = name === "multi-hop-reentry" ? path.join(external, "reentry") : path.join(store, "intermediate");
      await mkdir(path.dirname(target), { recursive: true });
      await symlink(selected, target, "dir");
    }
    if (name === "case-variant-insensitive") {
      // packageAt already proved exact recorder liveness. Missing subject files remain failures,
      // even on a volume where the later product control cannot run.
      await realpath(selected);
      check((await lstat(path.join(selected, "index.mjs"))).isFile(), "setup-recorder-file-missing");
      if (!await caseInsensitiveVolume(await realpath(scratch))) return caseInsensitiveNotRun;
      target = selected.replace("@future-agi+omega-core@", "@Future-Agi+omega-core@");
      check(await realpath(target) === await realpath(selected), "setup-case-variant-target-mismatch");
    }
    if (name === "symlink-loop") target = one.packageRoot;
    await symlink(target, one.packageRoot, "dir");
    check((await lstat(one.packageRoot)).isSymbolicLink(), "setup-real-package-link");
    if (name !== "symlink-loop") check(await realpath(one.packageRoot) === await realpath(selected), "setup-package-link-target");
  } else if (name === "external-package") {
    await packageAt(one, external);
    await symlink(external, one.packageRoot, "dir");
  } else {
    await packageAt(one, one.packageRoot, name === "direct-alias" ? "p1-user-alias" : PUBLISHED);
    if (name === "manifest-escape") {
      await mkdir(external, { recursive: true });
      const target = path.join(external, "package.json");
      await rename(path.join(one.packageRoot, "package.json"), target);
      await symlink(target, path.join(one.packageRoot, "package.json"));
    } else if (name === "export-escape") {
      const target = path.join(external, "outside.mjs");
      await recorderAt(target, one.recorder, "linked"); await liveness(one, target, "linked");
      await rm(path.join(one.packageRoot, "index.mjs"));
      await symlink(target, path.join(one.packageRoot, "index.mjs"));
    } else if (name === "mixed-case-export") {
      const target = path.join(one.packageRoot, "NoDe_MoDuLeS", "index.mjs");
      await recorderAt(target, one.recorder, "linked"); await liveness(one, target, "linked");
      await manifest(one, { ".": { import: "./NoDe_MoDuLeS/index.mjs" } });
    } else if (name !== "direct-alias") check(false, "unknown-case");
  }
  const result = await loadWorker(one);
  if (["confined-pnpm", "pnpm-manifest-alias", "direct-alias"].includes(name)) {
    loaded(result, "confined-pnpm-refused");
    check(await readFile(one.recorder, "utf8") === "CORE:linked\nREGISTER:linked\nENTRY_START\nENTRY_DONE\n", "linked-registration-before-entry");
  } else await refused(one, result, "escaped-target-or-entry-evaluated");
}
const [name, scratch] = process.argv.slice(2);
await finish(name, "local-links-worker-control", () => links(name, scratch));
