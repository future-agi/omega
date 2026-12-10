// G1/tsx compatibility obligations through the ordinary B2 launcher. The launcher now uses
// native type stripping, never a tsx preload (L06). Explicit required preloads assert the exact
// earlier B2 refusal below. The original enum-positive and tsconfig/TSX_ G1 assertions remain
// deliberately intact: without an agreed contract migration those obligations are unresolved,
// not passing native-TypeScript evidence. Recorder controls only, not provider masking.
import { execFile } from "node:child_process";
import { cp, lstat, mkdir, readFile, realpath, stat, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  PUBLISHED, bundledWorker, check, environment, json, liveness, loaded, recorderAt, refused, launchRefused, withPhase
} from "./project-core-conditions.fixture.mjs";

const run = promisify(execFile);
const KIND = "local-studio-tsx-worker-control";
const repo = fileURLToPath(new URL("../../../", import.meta.url));
const RECORDED = "CORE:import\nREGISTER:import\nENTRY_START\nENTRY_DONE\n";
const WORKFLOW = {
  id: "probe", name: "P1 probe", version: "1", entryNodeIds: ["input"], outputNodeId: "answer",
  nodes: [{ id: "input", kind: "input", label: "Input" }, { id: "answer", kind: "agent", label: "Answer", config: { agentId: "probe" } }],
  edges: [{ id: "next", source: "input", target: "answer", kind: "next" }]
};
// omega init's tsconfig.json (init-command.ts tsconfigJson): no paths, baseUrl, allowJs or extends.
const INIT_TSCONFIG = {
  compilerOptions: {
    target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", strict: true, skipLibCheck: true, noEmit: true, types: ["node"]
  },
  include: ["quickstart.ts", "tools.ts", "skills.ts", "scripts/**/*.ts"]
};
// Studio's own pair with omega init's tsconfig: published copy and pnpm layouts load.
const POSITIVE = ["published-copy-studio-tsx", "pnpm-studio-tsx"];
const NEGATIVE = [
  "user-import-node-options", "user-import-parent-execargv", "other-tsx-copy", "tsconfig-paths-core",
  "tsx-tsconfig-path-env", "tsconfig-extends", "two-studio-pairs", "import-equals-form", "tsconfig-comment",
  "allowjs-refused", "ancestor-paths-refused", "baseurl-only-refused", "entry-dir-remap-refused",
  "dangling-tsconfig-link-refused", "tsconfig-directory-refused", "other-tsx-env-refused"
];

// Only these fixture-owned labels reach the terminal; native messages, stacks and values never do.
const failureCodes = new Set([
  "fixture-setup-or-runtime", "unknown-case", "setup-repo-tsx-missing", "setup-bundled-worker-missing",
  "setup-recorder-file-missing", "setup-recorder-liveness", "setup-studio-tsx-choice", "setup-other-tsx-copy",
  "setup-tsx-remap-control", "setup-tsx-allowjs-control", "setup-pnpm-slot-link", "setup-parent-execargv", "setup-worker-exited",
  "setup-launcher-channel", "setup-launcher-child-identity", "setup-launcher-handshake-values",
  "setup-launcher-history-timeout", "setup-launcher-load-handshake", "setup-launcher-shutdown-timeout",
  "setup-launcher-close-timeout", "setup-launcher-cleanup", "unexpected-load-error", "entry-not-loaded-or-not-registered",
  "typed-value-free-refusal-missing", "unsafe-resolution-treated-as-old-core", "studio-tsx-positive-refused",
  "studio-tsx-registration-before-entry", "refused-loader-core-or-entry-evaluated",
  "launch-refusal-missing", "launch-refusal-forked", "launch-refusal-effects"
]);
const phases = new Set([
  "fixture-setup-or-runtime", "project-setup", "recorder-stat", "recorder-liveness", "tsx-setup", "tsx-remap-control", "tsx-allowjs-control",
  "bundled-worker-stat", "launcher-stage", "launcher-studio-copy", "launcher-bundle-copy", "launcher-bundle-stat",
  "launcher-import", "launcher-choice", "launcher-start", "launcher-cleanup", "launcher-close"
]);
const errorNames = new Set(["Error", "TypeError", "SyntaxError", "RangeError", "ModuleScopeError"]);
const errorCodes = new Set([
  "ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP", "EEXIST", "ENOSPC", "EIO",
  "ERR_MODULE_NOT_FOUND", "MODULE_NOT_FOUND", "ERR_UNKNOWN_FILE_EXTENSION", "ERR_INVALID_ARG_VALUE",
  "ERR_INVALID_ARG_TYPE", "ERR_OMEGA_MODULE_SCOPE", "ERR_IPC_CHANNEL_CLOSED", "ERR_IPC_DISCONNECTED"
]);

function bounded(promise, code) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error(code), { probeCode: code })), 15000); })
  ]).finally(() => clearTimeout(timer));
}
// Parent IPC disconnect can omit close; exit AND every real pipe drained is the same completion.
function workerClosed(child) {
  const pipes = [child.stdout, child.stderr].filter((pipe) => pipe !== null);
  return new Promise((resolve) => {
    let exited = child.exitCode !== null || child.signalCode !== null;
    const drained = () => { if (exited && pipes.every((pipe) => pipe.readableEnded)) resolve(); };
    child.once("close", resolve);
    child.once("exit", () => { exited = true; drained(); });
    for (const pipe of pipes) pipe.once("end", drained);
    drained();
  });
}

async function tsxProject(scratch, nestedEntry) {
  return withPhase("project-setup", async () => {
    // A private parent lets a case plant an ancestor config without changing another test's files.
    await mkdir(path.join(scratch, "project"));
    const root = await realpath(path.join(scratch, "project"));
    const module = nestedEntry ? "./entries/entry.ts" : "./entry.ts";
    const entry = path.join(root, module);
    await mkdir(path.dirname(entry), { recursive: true });
    const recorder = path.join(root, "events.txt");
    await writeFile(recorder, "");
    // Declared as omega init declares it (init-command.ts packageJson devDependencies).
    await json(path.join(root, "package.json"), { name: "studio-tsx-probe", type: "module", devDependencies: { tsx: "^4.19.4" } });
    await json(path.join(root, "omega.studio.json"), {
      name: "Studio tsx probe", env: { G1_P1_SETUP: "synthetic-p1-control" },
      entries: [{ id: "probe", kind: "workflow", module, export: "workflow" }]
    });
    // An enum, which Node's type stripping refuses: a loaded entry was loaded by the project's tsx.
    await writeFile(entry, [
      'import { appendFileSync } from "node:fs";',
      'enum Mark { Start = "ENTRY_START", Done = "ENTRY_DONE" }',
      `appendFileSync(${JSON.stringify(recorder)}, Mark.Start + "\\n");`,
      `const core = await import(${JSON.stringify(PUBLISHED)});`,
      'if (core.registered !== true) throw new Error("entry-core-not-registered");',
      `appendFileSync(${JSON.stringify(recorder)}, Mark.Done + "\\n");`,
      `export const workflow = ${JSON.stringify(WORKFLOW)};`,
      ""
    ].join("\n"));
    const modules = path.join(root, "node_modules");
    await mkdir(path.join(modules, "@future-agi"), { recursive: true });
    return { root, entry, recorder, modules, slot: path.join(modules, PUBLISHED) };
  });
}

// The published core's conditional root export (as stage-npm keeps it): types first, then import.
async function corePackage(one, directory) {
  await withPhase("project-setup", async () => {
    await mkdir(directory, { recursive: true });
    await json(path.join(directory, "package.json"), {
      name: PUBLISHED, version: "0.0.0", type: "module", exports: { ".": { types: "./types.mjs", import: "./import.mjs" } }
    });
  });
  for (const label of ["import", "types"]) {
    const file = path.join(directory, `${label}.mjs`);
    await withPhase("project-setup", () => recorderAt(file, one.recorder, label));
    await liveness(one, file, label);
  }
}

function repoTsxPackage() {
  // The repo root declares tsx; its resolution is the real dist/loader.mjs of that package.
  try { return path.resolve(createRequire(path.join(repo, "package.json")).resolve("tsx"), "..", ".."); }
  catch (error) { throw Object.assign(error, { probeCode: "setup-repo-tsx-missing" }); }
}

// Under the loader the worker would run, from the project, the core specifier really resolves to the shadow file.
async function remapControl(one, loader, extraEnv, shadow) {
  await withPhase("tsx-remap-control", async () => {
    const { stdout } = await run(process.execPath, ["--import", loader, "--input-type=module", "-e",
      `process.stdout.write(import.meta.resolve(${JSON.stringify(PUBLISHED)}));`], {
      cwd: one.root, env: Object.assign(environment(one.root), extraEnv), timeout: 15000
    });
    check(stdout === pathToFileURL(shadow).href, "setup-tsx-remap-control");
  });
}

// Prove allowJs splits the bridge's file-URL import from the entry's bare import, and that the sibling really runs.
// This is a setup control in a fresh process, not the subject worker; reset its recorder before checking refusal.
async function allowJsControl(one, loader) {
  await withPhase("tsx-allowjs-control", async () => {
    const native = pathToFileURL(path.join(one.slot, "import.mjs")).href;
    const sibling = pathToFileURL(path.join(one.slot, "import.mts")).href;
    const { stdout } = await run(process.execPath, ["--import", loader, "--input-type=module", "-e", [
      `process.stdout.write(JSON.stringify([import.meta.resolve(${JSON.stringify(PUBLISHED)}), import.meta.resolve(process.argv[1])]));`,
      "const core = await import(process.argv[1]); core.registerKnownSecretValuesSource(() => []);"
    ].join("\n"), native], { cwd: one.root, env: environment(one.root), timeout: 15000 });
    check(stdout === JSON.stringify([native, sibling]), "setup-tsx-allowjs-control");
    check(await readFile(one.recorder, "utf8") === "CORE:allowjs\nREGISTER:allowjs\n", "setup-tsx-allowjs-control");
    await writeFile(one.recorder, "");
  });
}

// Copy ordinary built bytes into a private package so forkOwnScript's package boundary holds for the ordinary worker
// (as the conditions fixture's launcher cases do). No source rewriting, generator switch or fake launch helper.
async function stageLauncher(one) {
  await withPhase("bundled-worker-stat", async () => {
    let info;
    try { info = await stat(bundledWorker); }
    catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") throw Object.assign(error, { probeCode: "setup-bundled-worker-missing" });
      throw error;
    }
    check(info.isFile(), "setup-bundled-worker-missing");
  });
  const stage = path.join(one.root, "launcher");
  const dist = fileURLToPath(new URL("../dist", import.meta.url));
  await withPhase("launcher-stage", async () => {
    await mkdir(stage);
    await json(path.join(stage, "package.json"), { name: "studio-tsx-launcher-fixture", type: "module" });
    await symlink(fileURLToPath(new URL("../node_modules", import.meta.url)), path.join(stage, "node_modules"), "dir");
  });
  await withPhase("launcher-studio-copy", () => cp(dist, path.join(stage, "dist"), { recursive: true }));
  const bundle = path.join(stage, "dist-bundle");
  await withPhase("launcher-bundle-copy", async () => {
    try { await cp(path.dirname(bundledWorker), bundle, { recursive: true }); }
    catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") throw Object.assign(error, { probeCode: "setup-bundled-worker-missing" });
      throw error;
    }
  });
  const entry = path.join(bundle, "studio-worker.mjs");
  await withPhase("launcher-bundle-stat", async () => check((await stat(entry)).isFile(), "setup-bundled-worker-missing"));
  const { spawnStudioWorker } = await withPhase("launcher-import", () => import(pathToFileURL(path.join(stage, "dist", "worker", "spawn.js")).href));
  const { chooseStudioTypeScript } = await withPhase("launcher-import", () => import(pathToFileURL(path.join(stage, "dist", "worker", "typescript.js")).href));
  const { StudioLaunchRefusal, validateCliStartup } = await withPhase("launcher-import",
    () => import(pathToFileURL(path.join(stage, "dist", "worker", "launch-policy.js")).href));
  return { spawnStudioWorker, chooseStudioTypeScript, StudioLaunchRefusal, validateCliStartup, entry };
}

// The production launcher with its ready/load handshake. `parentFlags` model the CLI's
// own execArgv and must pass its actual L04b preflight; B2 never forwards parent preloads.
// Extra worker NODE_OPTIONS is separately checked by spawnStudioWorker before fork.
async function startWorker(one, staged, typescript, extraEnv, parentFlags) {
  const env = Object.assign(environment(one.root), extraEnv);
  let handshakes = 0, worker, error, child, channel, closed;
  const controller = new AbortController();
  const before = process.execArgv.length;
  process.execArgv.push(...parentFlags);
  try {
    check(parentFlags.every((flag, index) => process.execArgv[before + index] === flag), "setup-parent-execargv");
    staged.validateCliStartup(process.execArgv, process.env.NODE_OPTIONS);
    worker = await staged.spawnStudioWorker({
      entry: staged.entry, target: { kind: "project", path: one.root }, typescript, env, timeoutMs: 15000,
      generationId: "1", sessionRevision: 0, signal: controller.signal
    }, (ipc) => {
      child = ipc.channel;
      check(child !== null && typeof child === "object" && typeof child.once === "function" &&
        child.stdin !== null && child.stdout !== null && child.stderr !== null &&
        typeof child.stdout?.once === "function" && typeof child.stderr?.once === "function", "setup-launcher-channel");
      channel = ipc;
      closed = workerClosed(child);
      child.once("error", (caught) => ipc.close(caught));
      child.once("exit", () => ipc.close(new Error("setup-worker-exited")));
      ipc.handle("secrets", async ({ values }) => {
        handshakes++;
        check(values.includes("synthetic-p1-control"), "setup-launcher-handshake-values");
        await bounded(ipc.call("maskingHistory", { values: [] }), "setup-launcher-history-timeout");
        return null;
      });
    });
  } catch (caught) { error = caught; }
  finally { process.execArgv.splice(before); controller.abort(); }
  // The launcher kills a rejected load itself. Drain that child too; a successful load still needs a graceful shutdown.
  if (closed !== undefined) {
    let forced = false, cleanupError;
    try {
      if (worker !== undefined) {
        check(worker.child === child, "setup-launcher-child-identity");
        try { await bounded(worker.ipc.call("shutdown", {}), "setup-launcher-shutdown-timeout"); }
        catch (caught) { cleanupError = caught; }
      }
    } finally {
      if (child.connected) child.disconnect();
      const timer = setTimeout(() => { forced = true; child.kill("SIGKILL"); }, 2000);
      try { await withPhase("launcher-close", () => bounded(closed, "setup-launcher-close-timeout")); }
      finally { clearTimeout(timer); channel.close(new Error("fixture-complete")); }
    }
    await withPhase("launcher-cleanup", async () => check(!forced && cleanupError === undefined, "setup-launcher-cleanup"));
  } else if (error !== undefined) {
    if (!(error instanceof staged.StudioLaunchRefusal)) throw Object.assign(error, { probePhase: "launcher-start" });
    check(child === undefined && handshakes === 0, "launch-refusal-forked");
    return { error, launchRefusal: true, forked: false };
  }
  check(handshakes === 1, "setup-launcher-load-handshake");
  return { project: worker?.project, error, forked: true };
}

async function studioTsx(name, scratch) {
  check(POSITIVE.includes(name) || NEGATIVE.includes(name), "unknown-case");
  const nestedEntry = ["entry-dir-remap-refused", "dangling-tsconfig-link-refused", "tsconfig-directory-refused"].includes(name);
  const one = await tsxProject(scratch, nestedEntry);
  await withPhase("project-setup", async () => {
    // spawnStudioWorker inherits this cwd. Its clean nearest config must not hide a higher one from G1.
    process.chdir(one.root);
    await json(path.join(path.dirname(one.root), "tsconfig.json"), INIT_TSCONFIG);
  });
  const repoTsx = await withPhase("tsx-setup", async () => repoTsxPackage());
  const repoLoader = await withPhase("tsx-setup", async () => pathToFileURL(await realpath(path.join(repoTsx, "dist", "loader.mjs"))).href);
  await withPhase("tsx-setup", async () => {
    const installed = path.join(one.modules, "tsx");
    if (name === "other-tsx-copy") {
      // Another tsx copy: the project's own files, not the repo's link (only resolved, never run here).
      await mkdir(installed);
      await cp(path.join(repoTsx, "package.json"), path.join(installed, "package.json"));
      await cp(path.join(repoTsx, "dist"), path.join(installed, "dist"), { recursive: true });
    } else await symlink(repoTsx, installed, "dir");
  });
  if (name === "pnpm-studio-tsx") {
    const stored = path.join(one.modules, ".pnpm", "@future-agi+omega-core@0.0.0", "node_modules", PUBLISHED);
    await corePackage(one, stored);
    await withPhase("project-setup", async () => {
      await symlink(stored, one.slot, "dir");
      check((await lstat(one.slot)).isSymbolicLink() && await realpath(one.slot) === stored, "setup-pnpm-slot-link");
    });
  } else await corePackage(one, one.slot);

  let tsconfig = `${JSON.stringify(INIT_TSCONFIG, null, 2)}\n`;
  const extraEnv = {};
  let shadow;
  if (name === "tsconfig-paths-core" || name === "tsx-tsconfig-path-env") {
    shadow = path.join(one.root, "shadow", "core.mjs");
    await withPhase("project-setup", async () => { await mkdir(path.dirname(shadow)); await recorderAt(shadow, one.recorder, "shadow"); });
    await liveness(one, shadow, "shadow");
    const remapping = `${JSON.stringify({
      ...INIT_TSCONFIG, compilerOptions: { ...INIT_TSCONFIG.compilerOptions, paths: { [PUBLISHED]: ["./shadow/core.mjs"] } }
    }, null, 2)}\n`;
    if (name === "tsconfig-paths-core") tsconfig = remapping;
    else {
      // The project's own tsconfig stays omega init's; the variable names another one.
      const named = path.join(one.root, "tsconfig.remap.json");
      await withPhase("project-setup", () => writeFile(named, remapping));
      extraEnv.TSX_TSCONFIG_PATH = named;
    }
  }
  if (name === "allowjs-refused") {
    tsconfig = `${JSON.stringify({
      ...INIT_TSCONFIG, compilerOptions: { ...INIT_TSCONFIG.compilerOptions, allowJs: true }
    }, null, 2)}\n`;
    await withPhase("project-setup", () => recorderAt(path.join(one.slot, "import.mts"), one.recorder, "allowjs"));
  }
  if (name === "baseurl-only-refused") {
    // Isolate baseUrl: no paths or extends key accompanies it.
    tsconfig = `${JSON.stringify({
      ...INIT_TSCONFIG, compilerOptions: { ...INIT_TSCONFIG.compilerOptions, baseUrl: "." }
    }, null, 2)}\n`;
  }
  if (name === "ancestor-paths-refused" || name === "entry-dir-remap-refused") {
    const entryOnly = name === "entry-dir-remap-refused";
    const config = path.join(entryOnly ? path.dirname(one.entry) : path.dirname(one.root), "tsconfig.json");
    const target = path.join(one.root, "shadow", "core.mjs");
    await withPhase("project-setup", () => recorderAt(target, one.recorder, "shadow"));
    await liveness(one, target, "shadow");
    await withPhase("project-setup", () => json(config, {
      compilerOptions: { paths: { [PUBLISHED]: [entryOnly ? "../shadow/core.mjs" : "./project/shadow/core.mjs"] } }
    }));
    // The cwd config stays clean. These cases exercise G1's ancestor / entry walks, not a cwd remap control.
  }
  if (name === "dangling-tsconfig-link-refused") {
    // Keep the bad config off the preload's cwd chain, so a preload crash cannot stand in for a typed G1 refusal.
    await withPhase("project-setup", () => symlink("missing-tsconfig.json", path.join(path.dirname(one.entry), "tsconfig.json"), "file"));
  }
  if (name === "tsconfig-directory-refused") {
    await withPhase("project-setup", () => mkdir(path.join(path.dirname(one.entry), "tsconfig.json")));
  }
  if (name === "other-tsx-env-refused") extraEnv.TSX_G1_CONTROL = "1";
  if (name === "tsconfig-extends") {
    // The extended file is itself clean; an extends chain is refused, not followed.
    await withPhase("project-setup", () => writeFile(path.join(one.root, "tsconfig.base.json"), tsconfig));
    tsconfig = `${JSON.stringify({ extends: "./tsconfig.base.json", include: INIT_TSCONFIG.include }, null, 2)}\n`;
  }
  if (name === "tsconfig-comment") tsconfig = `// A comment tsx reads past and JSON does not: refused, never guessed.\n${tsconfig}`;
  await withPhase("project-setup", () => writeFile(path.join(one.root, "tsconfig.json"), tsconfig));
  if (shadow !== undefined) await remapControl(one, repoLoader, extraEnv, shadow);
  if (name === "allowjs-refused") await allowJsControl(one, repoLoader);

  const staged = await stageLauncher(one);
  // Studio's own choice for this project (typescript.ts), as the host computes it.
  const choice = await withPhase("launcher-choice", async () => staged.chooseStudioTypeScript(one.root));
  const projectLoader = name === "other-tsx-copy" ? pathToFileURL(path.join(one.modules, "tsx", "dist", "loader.mjs")).href : repoLoader;
  check(choice.loader === "tsx" && choice.execArgv.length === 2 && choice.execArgv[0] === "--import" &&
    choice.execArgv[1] === projectLoader, "setup-studio-tsx-choice");
  if (name === "other-tsx-copy") check(projectLoader !== repoLoader, "setup-other-tsx-copy");

  // The host's typescript option is the seam for a pair Studio did not compute for this root.
  let typescript = choice;
  if (name === "other-tsx-copy") typescript = { loader: "tsx", execArgv: ["--import", repoLoader] };
  if (name === "two-studio-pairs") typescript = { loader: "tsx", execArgv: [...choice.execArgv, ...choice.execArgv] };
  if (name === "import-equals-form") typescript = { loader: "tsx", execArgv: [`--import=${choice.execArgv[1]}`] };
  if (name === "user-import-node-options") extraEnv.NODE_OPTIONS = `--import ${choice.execArgv[1]}`;
  const parentFlags = name === "user-import-parent-execargv" ? [...choice.execArgv] : [];
  const result = await startWorker(one, staged, typescript, extraEnv, parentFlags);
  const launchRefusals = {
    "user-import-node-options": { code: "STARTUP_PRELOAD_FORBIDDEN", stage: "fork", source: "supplied.NODE_OPTIONS", option: "--import" },
    "user-import-parent-execargv": { code: "STARTUP_PRELOAD_FORBIDDEN", stage: "cli-start", source: "process.execArgv", option: "--import" },
    "two-studio-pairs": { code: "TYPESCRIPT_PRELOAD_REQUIRED", stage: "fork", source: "options.execArgv", option: "--import" },
    "import-equals-form": { code: "TYPESCRIPT_PRELOAD_REQUIRED", stage: "fork", source: "options.execArgv", option: "--import" }
  };
  if (Object.hasOwn(launchRefusals, name)) return launchRefused(one, result, launchRefusals[name]);
  if (POSITIVE.includes(name)) {
    loaded(result, "studio-tsx-positive-refused");
    check(await readFile(one.recorder, "utf8") === RECORDED, "studio-tsx-registration-before-entry");
  } else await refused(one, result, "refused-loader-core-or-entry-evaluated");
}

async function finish(name, operation) {
  try {
    await operation();
    process.stdout.write(JSON.stringify({ case: name, status: "PASS", kind: KIND, certifying: false }) + "\n");
  } catch (error) {
    const nativeName = error?.errorName ?? error?.name;
    const nativeCode = error?.errorCode ?? error?.code;
    process.stdout.write(JSON.stringify({
      case: name, status: "FAIL", code: failureCodes.has(error?.probeCode) ? error.probeCode : "fixture-setup-or-runtime",
      phase: phases.has(error?.probePhase) ? error.probePhase : "fixture-setup-or-runtime",
      errorName: errorNames.has(nativeName) ? nativeName : "UNCLASSIFIED",
      errorCode: errorCodes.has(nativeCode) ? nativeCode : nativeCode === undefined ? "NONE" : "UNCLASSIFIED",
      kind: KIND, certifying: false
    }) + "\n");
    process.exitCode = 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [name, scratch] = process.argv.slice(2);
  await finish(name, () => studioTsx(name, scratch));
}
