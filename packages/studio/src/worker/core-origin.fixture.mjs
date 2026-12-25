// Deterministic fault schedule around exact ordinary-built producer and vouched loader bytes.
// No source rewrite, candidate-discovery import, provider, or bundled-runtime claim.
import { mkdir, readFile, realpath, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

function check(value, label) { if (!value) throw new Error(label); }
const producerUrl = new URL("../../dist/worker/core-origin.js", import.meta.url);
const scopeUrl = new URL("../../dist/module-scope.js", import.meta.url);

export async function originControl(name, scratch) {
  if (name === "origin-native") {
    // Real checkout import: preserve the earlier positive and exact namespace assertion.
    const { registerWorkerCore, hardenOmegaEntryPoint } = await import(producerUrl.href);
    const binding = registerWorkerCore(() => []);
    try {
      check(binding.core.origin.mode === "native-esm", "native-origin-required");
      check(binding.core.origin.url === import.meta.resolve("@omega/core"), "native-resolution-identity");
      const core = await import(binding.core.origin.url);
      check(binding.core.namespace === core && hardenOmegaEntryPoint === core.hardenOmegaEntryPoint, "native-retained-namespace");
    } finally { binding.stop(); }
    return;
  }
  const supported = new Set([
    "identity-native", "identity-mismatch", "identity-second-instance", "identity-other-realm",
    "import-throws", "import-rejects", "import-nonobject", "import-null", "import-missing-binding",
    "origin-simulated-bundle", "origin-resolve-throws", "origin-resolve-nonfile",
    "origin-resolve-missing", "origin-nonfile-parent"
  ]);
  check(supported.has(name), "unknown-origin-control");
  const { SourceTextModule, SyntheticModule, createContext } = await import("node:vm");
  const root = await realpath(scratch);
  // A tiny actual ESM package defines its own registration binding. Loading THIS package with
  // a query creates a second instance, unlike a query on a barrel that just re-exports a cache.
  const coreRoot = path.join(root, "worker-core");
  await mkdir(coreRoot);
  await writeFile(path.join(coreRoot, "package.json"), JSON.stringify({
    name: "@omega/core", type: "module", exports: { ".": { import: "./index.mjs" } }
  }));
  const coreText = `export let registrations = 0, stops = 0;
export function registerKnownSecretValuesSource(source) {
  if (!Array.isArray(source())) throw new Error("source-shape");
  registrations++;
  return () => { stops++; };
}
export function hardenOmegaEntryPoint() {}
`;
  const coreFile = path.join(coreRoot, "index.mjs");
  await writeFile(coreFile, coreText);
  const coreUrl = pathToFileURL(coreFile).href;
  const first = await import(coreUrl);
  let retained = first;
  if (name === "identity-second-instance") {
    retained = await import(coreUrl + "?second-instance");
    check(retained !== first && retained.registerKnownSecretValuesSource !== first.registerKnownSecretValuesSource,
      "setup-second-instance-must-have-distinct-binding");
  } else if (name === "identity-other-realm") {
    const other = new SourceTextModule(coreText, { context: createContext({}), identifier: coreUrl });
    await other.link(() => { throw new Error("unexpected-realm-import"); });
    await other.evaluate();
    retained = other.namespace;
    check(retained.registerKnownSecretValuesSource !== first.registerKnownSecretValuesSource, "setup-realm-binding-must-differ");
  } else if (name === "identity-mismatch" || name === "import-missing-binding") {
    const other = new SyntheticModule(["registerKnownSecretValuesSource"], function () {
      this.setExport("registerKnownSecretValuesSource", name === "identity-mismatch" ? () => () => {} : undefined);
    });
    await other.link(() => { throw new Error("unexpected-synthetic-import"); });
    await other.evaluate();
    retained = other.namespace;
  }

  const project = path.join(root, "project");
  const entry = path.join(project, "entry.mjs");
  const entryUrl = pathToFileURL(entry).href;
  const slot = path.join(project, "node_modules/@omega/core");
  await mkdir(path.dirname(slot), { recursive: true });
  await writeFile(entry, "throw new Error('entry-must-not-execute');\n");
  await symlink(coreRoot, slot, "dir");
  const published = path.join(project, "node_modules/@future-agi/omega-core");
  await mkdir(published, { recursive: true });
  await writeFile(path.join(published, "package.json"), JSON.stringify({
    name: "@future-agi/omega-core", type: "module", exports: { ".": { import: "./index.mjs" } }
  }));
  const marker = path.join(root, "published-evaluated");
  await writeFile(path.join(published, "index.mjs"),
    `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "A");\nexport const published = true;\n`);
  const publishedUrl = pathToFileURL(path.join(published, "index.mjs")).href;
  let resolves = 0, namespaceLoads = 0, publishedLoads = 0;
  // This is an unprotected VM identity control, not a protected-worker launch. B2 added
  // two static dependencies to module-scope; link their REAL built namespaces, not guard
  // stubs. The VM-only flag is never added to the protected worker's startup profile.
  const bridge = await import("../../dist/boundary/private-runtime-bridge.js");
  const launchPolicy = await import("../../dist/worker/launch-policy.js");
  check(!bridge.protectedWorkerProcess(), "identity-control-is-not-a-protected-worker");
  let authorityRefusal;
  try { bridge.requireBootstrapCapability(Object.freeze({})); }
  catch (error) { authorityRefusal = error; }
  check(authorityRefusal?.code === "NO_WORKER_AUTHORITY", "real-bootstrap-capability-check-retained");
  const runtimeDependencies = new Map([
    ["./boundary/private-runtime-bridge.js", bridge],
    ["./worker/launch-policy.js", launchPolicy]
  ]);
  const dependencyCache = new Map();
  async function dependency(specifier) {
    if (dependencyCache.has(specifier)) return dependencyCache.get(specifier);
    check(specifier.startsWith("node:") || runtimeDependencies.has(specifier), "unexpected-static-dependency");
    const namespace = runtimeDependencies.get(specifier) ?? await import(specifier);
    const module = new SyntheticModule(Object.keys(namespace), function () {
      for (const [key, value] of Object.entries(namespace)) this.setExport(key, value);
    });
    dependencyCache.set(specifier, module);
    return module;
  }
  const admission = new SyntheticModule(["admittedProjectCoreRoot", "admittedWorkspaceRoot"], function () {
    this.setExport("admittedProjectCoreRoot", (url) => url === entryUrl ? project : undefined);
    this.setExport("admittedWorkspaceRoot", () => undefined);
  });
  const scope = new SourceTextModule(await readFile(scopeUrl, "utf8"), {
    identifier: scopeUrl.href,
    initializeImportMeta(meta) { meta.url = scopeUrl.href; },
    importModuleDynamically(specifier) {
      // This hook belongs to the actual module-scope bytes, NOT the producer. It is also the
      // import() failure seam: both a synchronous throw and a rejected promise are exercised.
      if (specifier === publishedUrl) { publishedLoads++; return import(specifier); }
      check(specifier === coreUrl, "loader-must-use-worker-resolved-url");
      namespaceLoads++;
      if (name === "import-throws") throw new Error("synthetic-import-throw");
      if (name === "import-rejects") return Promise.reject(new Error("synthetic-import-rejection"));
      if (name === "import-nonobject") return 7;
      if (name === "import-null") return null;
      return retained;
    }
  });
  await scope.link((specifier) => specifier === "./worker/project-core-entry-scope.js" ? admission : dependency(specifier));
  await scope.evaluate();
  const staticCore = new SyntheticModule(["registerKnownSecretValuesSource", "hardenOmegaEntryPoint"], function () {
    this.setExport("registerKnownSecretValuesSource", first.registerKnownSecretValuesSource);
    this.setExport("hardenOmegaEntryPoint", first.hardenOmegaEntryPoint);
  });
  const metaUrl = name === "origin-nonfile-parent" ? "data:text/javascript,core-origin.js" :
    name === "origin-simulated-bundle" ? pathToFileURL(path.join(root, "studio-worker.mjs")).href : producerUrl.href;
  const producer = new SourceTextModule(await readFile(producerUrl, "utf8"), {
    identifier: metaUrl,
    initializeImportMeta(meta) {
      meta.url = metaUrl;
      if (name !== "origin-resolve-missing") meta.resolve = (specifier) => {
        check(specifier === "@omega/core", "resolution-must-use-static-specifier");
        resolves++;
        if (name === "origin-resolve-throws") throw new Error("synthetic-resolution-failure");
        return name === "origin-resolve-nonfile" ? "data:text/javascript,export{}" : coreUrl;
      };
    },
    importModuleDynamically() { throw new Error("producer-must-not-own-dynamic-import"); }
  });
  await producer.link((specifier) => {
    if (specifier === "@omega/core") return staticCore;
    if (specifier === "../module-scope.js") return scope;
    return dependency(specifier);
  });
  await producer.evaluate();
  const binding = producer.namespace.registerWorkerCore(() => []);
  try {
    check(first.registrations === 1, "static-registration-required-in-every-mode");
    check(producer.namespace.hardenOmegaEntryPoint === first.hardenOmegaEntryPoint, "named-harden-binding");
    const skipResolve = ["origin-simulated-bundle", "origin-resolve-missing", "origin-nonfile-parent"].includes(name);
    const skipLoad = skipResolve || ["origin-resolve-throws", "origin-resolve-nonfile"].includes(name);
    check(resolves === (skipResolve ? 0 : 1), "resolution-call-count");
    check(namespaceLoads === (skipLoad ? 0 : 1), "lazy-native-namespace-call-count");
    const startup = { execArgv: [], nodeOptions: "", preserveSymlinks: "", preserveSymlinksMain: "" };
    if (name === "identity-native") {
      check(binding.core.origin.mode === "native-esm" && binding.core.origin.url === coreUrl && binding.core.namespace === first,
        "native-requires-exact-namespace-binding");
      const cores = await scope.namespace.importProjectDependency(entryUrl, startup, binding.core);
      check(cores.length === 2 && cores.includes(first) && publishedLoads === 1, "native-both-coordinates-required");
      check(await readFile(marker, "utf8") === "A", "published-positive-liveness");
      check(first.registrations === 1, "bridge-must-not-reregister-retained-core");
    } else {
      check(binding.core.origin.mode === "embedded-bundle" && !Object.hasOwn(binding.core.origin, "url") &&
        binding.core.namespace === undefined, "fault-must-not-retain-native-namespace");
      let error;
      try { await scope.namespace.importProjectDependency(entryUrl, startup, binding.core); }
      catch (caught) { error = caught; }
      check(error instanceof scope.namespace.ModuleScopeError && error.code === "ERR_OMEGA_MODULE_SCOPE" &&
        error.message === "Studio refused this project's own Omega core (the @omega/core or @future-agi/omega-core in the project's node_modules). Studio loads that copy only when it can confirm it is the Omega core this omega serve or omega dev runs, or a published copy that passes Studio's checks, and it could not confirm either here (or could not check the project's node_modules safely). Serve the project with the omega that created it, or remove the project's node_modules copy of the core.", "typed-case-b-refusal-required");
      check(publishedLoads === 0, "case-b-refusal-must-precede-case-a-import");
      let missing = false;
      try { await stat(marker); } catch (caught) { if (caught?.code === "ENOENT") missing = true; else throw caught; }
      check(missing, "published-must-not-evaluate-before-refusal");
    }
  } finally { binding.stop(); }
  check(first.stops === 1, "registration-cleanup");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [name, scratch] = process.argv.slice(2);
  try {
    await originControl(name, scratch);
    process.stdout.write(JSON.stringify({ case: name, status: "PASS", kind: "local-origin-identity-control", certifying: false }) + "\n");
  } catch {
    // Do not forward paths, module exception messages or environment values from a failed control.
    process.stdout.write(JSON.stringify({ case: name, status: "FAIL", kind: "local-origin-identity-control", certifying: false }) + "\n");
    process.exitCode = 1;
  }
}
