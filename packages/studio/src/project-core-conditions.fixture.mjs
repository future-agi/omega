// B2 validates raw startup inputs before the ordinary worker starts. Executable conditions/preloads
// now assert an exact pre-fork launch refusal; permitted flags reach the worker canonically.
// G1 malformed/missing-descriptor controls remain separate from actual native startup inputs.
// Recorder/registration controls only, not production provider masking or C3/C5 acceptance.
import { execFile, fork } from "node:child_process";
import { cp, mkdir, readFile, realpath, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { fixtureWorkerPlan, isFixtureLaunchRefusal } from "./worker-bootstrap.fixture-helper.mjs";

const run = promisify(execFile);
export const PUBLISHED = "@future-agi/omega-core";
export const REFUSAL = "Studio refused this project's own Omega core (the @omega/core or @future-agi/omega-core in the project's node_modules). Studio loads that copy only when it can confirm it is the Omega core this omega serve or omega dev runs, or a published copy that passes Studio's checks, and it could not confirm either here (or could not check the project's node_modules safely). Serve the project with the omega that created it, or remove the project's node_modules copy of the core.";
export const bundledWorker = fileURLToPath(new URL("../../cli/dist-bundle/studio-worker.mjs", import.meta.url));
export const checkoutWorker = fileURLToPath(new URL("../dist/worker/worker-main.js", import.meta.url));
const PROTOCOL = "omega-studio-ipc/1";
const WARNING = "Studio: project-core masking unavailable for an entry (core missing or too old). Upgrade the project's core.";
const DISCLOSURE = "Studio: project-core masking covers only core copies resolved by project entries; other copies are not registered.";
const workflow = {
  id: "probe", name: "P1 probe", version: "1", entryNodeIds: ["input"], outputNodeId: "answer",
  nodes: [{ id: "input", kind: "input", label: "Input" }, { id: "answer", kind: "agent", label: "Answer", config: { agentId: "probe" } }],
  edges: [{ id: "next", source: "input", target: "answer", kind: "next" }]
};
export function check(ok, code) { if (!ok) throw Object.assign(new Error(code), { probeCode: code }); }
// Only these fixture-owned labels may reach the terminal; native messages, stacks and values never do.
const failureCodes = new Set([
  "fixture-setup-or-runtime", "setup-bundled-worker-missing", "setup-checkout-worker-missing",
  "setup-recorder-file-missing", "setup-recorder-liveness", "setup-worker-ready-timeout",
  "setup-worker-exited", "setup-ipc-timeout", "setup-worker-load-handshake", "setup-worker-cleanup",
  "setup-worker-close-timeout", "setup-worker-pipes", "setup-launcher-channel", "setup-launcher-child-identity",
  "setup-launcher-handshake-values", "setup-launcher-history-timeout", "setup-launcher-load-handshake",
  "setup-launcher-shutdown-timeout", "setup-launcher-close-timeout", "setup-launcher-cleanup",
  "setup-case-probe-file", "setup-case-variant-target-mismatch", "setup-unexpected-not-run",
  "unexpected-load-error", "entry-not-loaded-or-not-registered", "typed-value-free-refusal-missing",
  "unsafe-resolution-treated-as-old-core", "condition-divergent-core-evaluated", "unknown-case",
  "native-condition-positive-refused", "condition-registration-before-entry", "condition-disclosure",
  "setup-checkout-core-coordinate", "setup-genuine-workspace-link", "setup-different-workspace-link",
  "setup-combined-workspace-link", "setup-combined-native-origin", "setup-combined-entry-admission",
  "setup-real-package-link", "setup-package-link-target", "setup-bundle-resolve-must-succeed",
  "embedded-workspace-entry-executed", "trusted-workspace-link-refused", "workspace-entry-not-loaded",
  "different-workspace-core-or-entry-executed", "combined-retained-workspace-namespace-missing",
  "combined-published-namespace-missing", "combined-bridge-unexpected-effects", "combined-core-or-entry-executed",
  "combined-native-workspace-refused", "combined-registration-before-entry", "confined-pnpm-refused",
  "linked-registration-before-entry", "escaped-target-or-entry-evaluated", "origin-retained-namespace",
  "origin-native-identity", "bundle-retained-namespace", "bundle-invented-native-origin", "origin-source-shape",
  "origin-fixed-specifier", "origin-unexpected-import", "origin-registration-binding", "origin-fault-not-embedded",
  "origin-resolution-control", "origin-registration-cleanup", "setup-canonical-startup",
  "launch-refusal-missing", "launch-refusal-forked", "launch-refusal-effects"
]);
const phases = new Set([
  "fixture-setup-or-runtime", "project-setup", "recorder-stat", "recorder-liveness", "bundled-worker-stat",
  "checkout-worker-stat", "worker-fork", "worker-ready", "worker-cleanup", "worker-close",
  "launcher-stage", "launcher-studio-copy", "launcher-bundle-copy", "launcher-bundle-stat",
  "launcher-import", "launcher-start", "launcher-cleanup", "launcher-close", "case-volume-probe"
]);
const errorNames = new Set(["Error", "TypeError", "SyntaxError", "RangeError", "ModuleScopeError"]);
const errorCodes = new Set([
  "ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP", "EEXIST", "ENOSPC", "EIO",
  "ERR_MODULE_NOT_FOUND", "MODULE_NOT_FOUND", "ERR_UNKNOWN_FILE_EXTENSION", "ERR_INVALID_ARG_VALUE",
  "ERR_INVALID_ARG_TYPE", "ERR_OMEGA_MODULE_SCOPE", "ERR_IPC_CHANNEL_CLOSED", "ERR_IPC_DISCONNECTED"
]);
function stageError(phase, error) {
  return Object.assign(new Error("fixture-stage-failed"), {
    probeCode: error?.probeCode, probePhase: error?.probePhase ?? phase,
    errorName: error?.errorName ?? error?.name, errorCode: error?.errorCode ?? error?.code
  });
}
export async function withPhase(phase, operation) {
  try { return await operation(); } catch (error) { throw stageError(phase, error); }
}
function bounded(promise, code) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error(code), { probeCode: code })), 15000); })
  ]).finally(() => clearTimeout(timer));
}
async function requireWorker(file, bundled, phase) {
  return withPhase(phase, async () => {
    const code = bundled ? "setup-bundled-worker-missing" : "setup-checkout-worker-missing";
    let info;
    try { info = await stat(file); }
    catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") throw Object.assign(error, { probeCode: code });
      throw error;
    }
    check(info.isFile(), code);
  });
}
// Install synchronously immediately after fork / in the launcher's prepare callback. Parent IPC
// disconnect can omit close; exit AND all real pipes drained is the equivalent completion event.
// B2 gives the ordinary launcher fresh pipes too; drain each real stream before reporting.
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
// Identity sentinel, not a caller-supplied status string. Only the single venue-bound case may use it.
export const caseInsensitiveNotRun = Object.freeze({ reason: "setup-case-insensitive-volume-required" });
export async function json(file, value) { await writeFile(file, JSON.stringify(value)); }
export function environment(home) {
  return Object.assign(Object.create(null), {
    PATH: process.env.PATH ?? "", HOME: home, TMPDIR: home, TMP: home, TEMP: home,
    ...(process.env.SystemRoot === undefined ? {} : { SystemRoot: process.env.SystemRoot })
  });
}
export async function project(scratch, { shadow = true, coordinate = PUBLISHED, env = {}, useCore = true } = {}) {
  return withPhase("project-setup", async () => {
    const root = await realpath(scratch);
    const recorder = path.join(root, "events.txt");
    await writeFile(recorder, "");
    await json(path.join(root, "package.json"), { name: "p1-probe-project", type: "module" });
    await json(path.join(root, "omega.studio.json"), {
      name: "P1 probe", env: { G1_P1_SETUP: "synthetic-p1-control", ...env },
      entries: [{ id: "probe", kind: "workflow", module: "./entry.mjs", export: "workflow" }]
    });
    await writeFile(path.join(root, "entry.mjs"), `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(recorder)}, "ENTRY_START\\n");
${useCore ? `const core = await import(${JSON.stringify(coordinate)});
if (core.registered !== true) throw new Error("entry-core-not-registered");` : ""}
appendFileSync(${JSON.stringify(recorder)}, "ENTRY_DONE\\n");
export const workflow = ${JSON.stringify(workflow)};
`);
    // Isolates this class from F03; this deliberately unevaluated old-package shadow is NOT C5 proof.
    if (shadow) {
      const old = path.join(root, "node_modules", "@omega/core");
      await mkdir(old, { recursive: true });
      await json(path.join(old, "package.json"), { name: "@omega/core", main: "./unused.cjs" });
      await writeFile(path.join(old, "unused.cjs"), "throw new Error('workspace-shadow-must-not-execute');\n");
    }
    return { root, recorder, packageRoot: path.join(root, "node_modules", PUBLISHED) };
  });
}
export async function recorderAt(file, recorder, label) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(recorder)}, ${JSON.stringify(`CORE:${label}\n`)});
export let registered = false;
export function registerKnownSecretValuesSource(source) {
  if (typeof source !== "function" || !Array.isArray(source())) throw new Error("registration-source-shape");
  registered = true;
  appendFileSync(${JSON.stringify(recorder)}, ${JSON.stringify(`REGISTER:${label}\n`)});
}
`);
}
export async function liveness(one, file, label) {
  await withPhase("recorder-stat", async () => check((await stat(file)).isFile(), "setup-recorder-file-missing"));
  return withPhase("recorder-liveness", async () => {
    // Exact physical file in a fresh native process. No cache shared with the subject worker.
    await run(process.execPath, ["--input-type=module", "-e",
      "const core = await import(process.argv[1]); core.registerKnownSecretValuesSource(() => []);",
      pathToFileURL(file).href], { cwd: one.root, env: environment(one.root), timeout: 15000 });
    check(await readFile(one.recorder, "utf8") === `CORE:${label}\nREGISTER:${label}\n`, "setup-recorder-liveness");
    await writeFile(one.recorder, "");
  });
}
export async function manifest(one, exports, name = PUBLISHED) {
  await json(path.join(one.packageRoot, "package.json"), { name, type: "module", exports });
}
export async function loadWorker(one, file = bundledWorker, omitStartup = false, descriptorNodeOptions = undefined, descriptorExecArgv = undefined) {
  await requireWorker(file, file === bundledWorker, file === bundledWorker ? "bundled-worker-stat" : "checkout-worker-stat");
  // Unlike the historical direct-fork controls, preserve the fixture process's actual startup flags
  // AND NODE_OPTIONS. Tests supply a minimal environment, never ambient credentials or options.
  const env = environment(one.root);
  if (process.env.NODE_OPTIONS !== undefined) env.NODE_OPTIONS = process.env.NODE_OPTIONS;
  // The copy note (DISCLOSURE) prints only under NODE_DEBUG=omega-studio; omega dev's default output leaves it out.
  env.NODE_DEBUG = "omega-studio";
  let plan;
  try { plan = await fixtureWorkerPlan(file, one.root, { env, execArgv: [...process.execArgv] }); }
  catch (error) {
    if (!isFixtureLaunchRefusal(error)) throw stageError("worker-fork", error);
    return { error, launchRefusal: true, forked: false, stderr: "" };
  }
  // Native inputs always match the packet. ONLY the explicitly named descriptor controls
  // corrupt the later G1 evidence: malformed values, a missing descriptor, or a noncanonical
  // spelling that B2 has already canonicalized at fork. Never encode those into the packet.
  if (descriptorExecArgv !== undefined) {
    check(descriptorExecArgv[0] === "--max_old_space_size=4096" &&
      plan.startup.execArgv[0] === "--max-old-space-size=4096", "setup-canonical-startup");
  }
  const startup = { ...plan.startup,
    ...(descriptorNodeOptions === undefined ? {} : { nodeOptions: descriptorNodeOptions }),
    ...(descriptorExecArgv === undefined ? {} : { execArgv: descriptorExecArgv }) };
  let child;
  try {
    child = fork(plan.file, [...plan.args], {
      cwd: one.root, env: plan.env, execArgv: [...plan.execArgv],
      stdio: ["ignore", "pipe", "pipe", "ipc"], serialization: "json"
    });
  } catch (error) { throw stageError("worker-fork", error); }
  const closed = workerClosed(child);
  const pending = new Map();
  let next = 1, handshakes = 0, readySeen = false, stderr = "";
  let readyResolve, readyReject;
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  const readyTimer = setTimeout(() => readyReject(Object.assign(new Error("setup-worker-ready-timeout"), { probeCode: "setup-worker-ready-timeout" })), 15000);
  child.stdout.on("data", () => {});
  child.stderr.on("data", (bytes) => { stderr += bytes.toString(); });
  function failed(error) {
    readyReject(error);
    for (const waiter of pending.values()) { clearTimeout(waiter.timer); waiter.reject(error); }
    pending.clear();
  }
  child.once("error", failed);
  child.once("exit", () => failed(Object.assign(new Error("setup-worker-exited"), { probeCode: "setup-worker-exited" })));
  function send(frame) { if (child.connected) child.send({ p: PROTOCOL, ...frame }, () => {}); }
  function call(m, d) {
    return new Promise((resolve, reject) => {
      const id = next++;
      const timer = setTimeout(() => { pending.delete(id); reject(Object.assign(new Error("setup-ipc-timeout"), { probeCode: "setup-ipc-timeout" })); }, 15000);
      pending.set(id, { resolve, reject, timer }); send({ t: "call", id, m, d });
    });
  }
  child.on("message", (frame) => {
    if (frame?.p !== PROTOCOL) return;
    if (frame.t === "note" && frame.m === "ready") { readySeen = true; readyResolve(); }
    if (frame.t === "call" && frame.m === "secrets") {
      handshakes++;
      if (!frame.d.values.includes("synthetic-p1-control")) {
        send({ t: "err", id: frame.id, e: { name: "Error", message: "setup-handshake-values" } });
        return;
      }
      void call("maskingHistory", { values: [] }).then(
        () => send({ t: "ok", id: frame.id, d: null }),
        () => send({ t: "err", id: frame.id, e: { name: "Error", message: "setup-history-handshake" } })
      );
    }
    if (frame.t !== "ok" && frame.t !== "err") return;
    const waiter = pending.get(frame.id);
    if (!waiter) return;
    pending.delete(frame.id); clearTimeout(waiter.timer);
    if (frame.t === "ok") waiter.resolve(frame.d);
    else waiter.reject(Object.assign(new Error(frame.e?.message), { code: frame.e?.code, name: frame.e?.name }));
  });
  let result, error, forced = false, cleanupError;
  try {
    await withPhase("worker-ready", () => ready);
    try { result = await call("load", {
      target: { kind: "project", path: one.root }, typescript: "none", ...(omitStartup ? {} : { startup })
    }); }
    catch (caught) { error = caught; }
  } finally {
    clearTimeout(readyTimer);
    if (readySeen && child.connected) {
      try { await call("shutdown", {}); } catch (caught) { cleanupError = caught; }
    }
    if (child.connected) child.disconnect();
    const timer = setTimeout(() => { forced = true; child.kill("SIGKILL"); }, 2000);
    try { await withPhase("worker-close", () => bounded(closed, "setup-worker-close-timeout")); }
    finally { clearTimeout(timer); failed(new Error("fixture-complete")); }
  }
  check(readySeen && handshakes === 1, "setup-worker-load-handshake");
  await withPhase("worker-cleanup", async () => check(!forced && cleanupError === undefined, "setup-worker-cleanup"));
  return { project: result, error, stderr, forked: true };
}
export function loaded(result, refusalCode) {
  if (result.error !== undefined) {
    check(result.error.code === "ERR_OMEGA_MODULE_SCOPE" && result.error.message === REFUSAL &&
      result.error.name === "ModuleScopeError", "unexpected-load-error");
    check(false, refusalCode);
  }
  check(result.project?.entries.length === 1 && result.project.entries[0].body?.workflow?.id === "probe" &&
    result.project.entries[0].loadError === undefined, "entry-not-loaded-or-not-registered");
}
export async function refused(one, result, executedCode) {
  check(await readFile(one.recorder, "utf8") === "", executedCode);
  check(result.error?.code === "ERR_OMEGA_MODULE_SCOPE" && result.error.message === REFUSAL &&
    result.error.name === "ModuleScopeError", "typed-value-free-refusal-missing");
  // spawnStudioWorker streams its stderr directly; direct-worker cases own the disclosure assertion.
  if (result.stderr !== undefined) check(!result.stderr.includes(WARNING), "unsafe-resolution-treated-as-old-core");
}
// A parent-side refusal is not a G1 error or an early worker crash. Require the exact typed
// classifier result and prove that neither a child nor the entry/core recorder ran.
export async function launchRefused(one, result, expected) {
  check(result.forked === false, "launch-refusal-forked");
  check(await readFile(one.recorder, "utf8") === "", "launch-refusal-effects");
  const error = result.error;
  check(result.launchRefusal === true && error?.name === "StudioBoundaryRefusal" &&
    error.kind === "StudioBoundaryRefusal" && Object.entries(expected).every(([key, value]) => error[key] === value),
    "launch-refusal-missing");
}
export async function finish(name, kind, operation) {
  try {
    const result = await operation();
    if (result === caseInsensitiveNotRun) {
      check(name === "case-variant-insensitive" && kind === "local-links-worker-control", "setup-unexpected-not-run");
      process.stdout.write(JSON.stringify({ case: name, status: "NOT_RUN", reason: caseInsensitiveNotRun.reason, kind, certifying: false }) + "\n");
      return;
    }
    process.stdout.write(JSON.stringify({ case: name, status: "PASS", kind, certifying: false }) + "\n");
  } catch (error) {
    const nativeName = error?.errorName ?? error?.name;
    const nativeCode = error?.errorCode ?? error?.code;
    process.stdout.write(JSON.stringify({
      case: name, status: "FAIL", code: failureCodes.has(error?.probeCode) ? error.probeCode : "fixture-setup-or-runtime",
      phase: phases.has(error?.probePhase) ? error.probePhase : "fixture-setup-or-runtime",
      errorName: errorNames.has(nativeName) ? nativeName : "UNCLASSIFIED",
      errorCode: errorCodes.has(nativeCode) ? nativeCode : nativeCode === undefined ? "NONE" : "UNCLASSIFIED",
      kind, certifying: false
    }) + "\n");
    process.exitCode = 1;
  }
}
// Exercise the production launcher, including its ready/load handshake. Copy ordinary built bytes
// into a private package so forkOwnScript's package boundary also holds for the ordinary CLI worker.
// No source rewriting, special generator switches or fake launch helper. Dependencies remain the
// subject's installed dependencies; missing builds are setup failures, never assertion REDs.
async function loadViaLauncher(one, name) {
  await requireWorker(bundledWorker, true, "bundled-worker-stat");
  const stage = path.join(one.root, "launcher");
  const dist = fileURLToPath(new URL("../dist", import.meta.url));
  await withPhase("launcher-stage", async () => {
    await mkdir(stage);
    await json(path.join(stage, "package.json"), { name: "p1-launcher-fixture", type: "module" });
    await symlink(fileURLToPath(new URL("../node_modules", import.meta.url)), path.join(stage, "node_modules"), "dir");
  });
  await withPhase("launcher-studio-copy", () => cp(dist, path.join(stage, "dist"), { recursive: true }));
  // Stage the complete ordinary split output at its original relative layout, not just the entry.
  const bundle = path.join(stage, "dist-bundle");
  await withPhase("launcher-bundle-copy", async () => {
    try { await cp(path.dirname(bundledWorker), bundle, { recursive: true }); }
    catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") throw Object.assign(error, { probeCode: "setup-bundled-worker-missing" });
      throw error;
    }
  });
  const entry = path.join(bundle, "studio-worker.mjs");
  await requireWorker(entry, true, "launcher-bundle-stat");
  const { spawnStudioWorker } = await withPhase("launcher-import", () => import(pathToFileURL(path.join(stage, "dist", "worker", "spawn.js")).href));
  const { StudioLaunchRefusal } = await withPhase("launcher-import", () => import(pathToFileURL(path.join(stage, "dist", "worker", "launch-policy.js")).href));
  const controller = new AbortController();
  const env = environment(one.root);
  const execArgv = name === "launcher-exec-types" ? ["--conditions=types"] : [];
  if (name === "launcher-node-options-types") env.NODE_OPTIONS = "--conditions=types";
  if (name === "launcher-preserve-env") env.NODE_PRESERVE_SYMLINKS = "1";
  if (name === "launcher-preload-clears-startup") {
    const preload = path.join(stage, "clear-startup.mjs");
    await writeFile(preload, 'process.execArgv.splice(0); delete process.env.NODE_OPTIONS;\n');
    env.NODE_OPTIONS = `--conditions=types --import=${pathToFileURL(preload).href}`;
  }
  let handshakes = 0, worker, error, child, channel, closed;
  try {
    worker = await spawnStudioWorker({
      entry, target: { kind: "project", path: one.root }, typescript: { loader: "none", execArgv: [] },
      execArgv, env, timeoutMs: 15000,
      generationId: "1", sessionRevision: 0, signal: controller.signal
    }, (ipc) => {
      // Source-bound fixture observation: StudioIpc's ordinary emitted channel parameter property
      // is the real ChildProcess. prepare runs synchronously before any ready/load activity. Do not
      // wait for spawnStudioWorker's result (which is after load), replace the launcher or alter fork.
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
  finally { controller.abort(); }
  // The production launcher kills a rejected load itself. Drain that child too, but do not relabel
  // its typed refusal or equate exit with success. Successful loads still require graceful shutdown.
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
    if (!(error instanceof StudioLaunchRefusal)) throw stageError("launcher-start", error);
    check(child === undefined && handshakes === 0, "launch-refusal-forked");
    return { error, launchRefusal: true, forked: false };
  }
  check(handshakes === 1, "setup-launcher-load-handshake");
  return { project: worker?.project, error, forked: true };
}
async function conditions(name, scratch) {
  const late = ["late-node-options-types", "launcher-late-options"].includes(name) ? { NODE_OPTIONS: "--conditions=types" } :
    name === "startup-node-options-types-cleared" ? { NODE_OPTIONS: "" } : {};
  const one = await project(scratch, { env: late });
  await mkdir(one.packageRoot, { recursive: true });
  for (const label of ["import", "types"]) {
    const file = path.join(one.packageRoot, `${label}.mjs`);
    await recorderAt(file, one.recorder, label); await liveness(one, file, label);
  }
  let entry = { types: "./types.mjs", import: "./import.mjs" };
  if (name === "types-after-import") entry = { import: "./import.mjs", types: "./types.mjs" };
  if (name === "types-same-target") entry = { types: "./import.mjs", import: "./import.mjs" };
  if (name === "custom-earlier" || name === "custom-inactive-earlier") entry = { probe: "./types.mjs", import: "./import.mjs" };
  if (name === "default-earlier") entry = { default: "./types.mjs", import: "./import.mjs" };
  if (name === "node-earlier") entry = { node: "./types.mjs", import: "./import.mjs" };
  if (name === "integer-condition-key") entry = { "0": "./import.mjs", import: "./import.mjs" };
  if (name === "shorthand-default-only") entry = { default: "./import.mjs" };
  if (name === "shorthand-empty") entry = {};
  if (name === "shorthand-mixed-map") entry = { "./feature": "./import.mjs", import: "./import.mjs" };
  // Root condition sugar must take the same ordered checks as the explicit dot-root form.
  await manifest(one, name.startsWith("shorthand-") ? entry : { ".": entry });
  const grammar = { "grammar-zero-refused": "--max-old-space-size=0", "grammar-unit-refused": "--max-old-space-size=4096MB",
    "grammar-boolean-value-refused": "--no-deprecation=true", "grammar-mode-refused": "--unhandled-rejections=ignore",
    "grammar-dropped-flag-refused": "--stack-size=984" }[name];
  const result = name.startsWith("launcher-") ? await loadViaLauncher(one, name) :
    await loadWorker(one, bundledWorker, name === "missing-startup" || name === "shorthand-missing-startup", grammar,
      name === "unlisted-spelling-refused" ? [...process.execArgv] : undefined);
  // L06 now refuses every native conditions input, even one that used to be inert or
  // select the same file under G1. Record the earlier boundary explicitly, never fake
  // a G1 outcome by removing the actual option or authorizing it in the packet.
  const conditionFlags = ["types-active", "types-repeated", "types-comma-inactive", "types-after-import",
    "types-same-target", "custom-earlier", "shorthand-types-active", "launcher-exec-types"];
  const conditionEnv = ["types-env", "startup-node-options-types-cleared", "shorthand-types-env",
    "launcher-node-options-types", "launcher-preload-clears-startup"];
  if (conditionFlags.includes(name) || conditionEnv.includes(name) || name === "types-short" || name === "preload-unsupported") {
    return launchRefused(one, result, {
      code: "STARTUP_PRELOAD_FORBIDDEN", stage: "fork",
      source: conditionEnv.includes(name) ? "supplied.NODE_OPTIONS" : "options.execArgv",
      option: name === "types-short" ? "-C" : name === "preload-unsupported" ? "--import" : "--conditions"
    });
  }
  if (name === "preserve-symlinks" || name === "shorthand-unsupported-startup") {
    return launchRefused(one, result, {
      code: "STARTUP_OPTIONS_UNSUPPORTED", stage: "fork", source: "options.execArgv", option: "--preserve-symlinks"
    });
  }
  if (["custom-inactive-earlier", "default-earlier", "node-earlier", "missing-startup", "integer-condition-key",
    "launcher-preserve-env", "shorthand-missing-startup", "shorthand-default-only", "shorthand-empty", "shorthand-mixed-map",
    "unlisted-spelling-refused", "grammar-zero-refused", "grammar-unit-refused", "grammar-boolean-value-refused", "grammar-mode-refused",
    "grammar-dropped-flag-refused"].includes(name)) {
    await refused(one, result, "condition-divergent-core-evaluated");
  } else {
    check(["types-inactive", "late-node-options-types",
      "launcher-native-positive", "launcher-late-options", "shorthand-types-inactive", "heap-exec-admitted", "heap-env-admitted",
      "neutral-flags-admitted", "neutral-env-admitted", "stack-exec-admitted", "dns-exec-admitted", "dns-env-admitted"].includes(name), "unknown-case");
    loaded(result, "native-condition-positive-refused");
    check(await readFile(one.recorder, "utf8") === "CORE:import\nREGISTER:import\nENTRY_START\nENTRY_DONE\n", "condition-registration-before-entry");
    if (result.stderr !== undefined) check(!result.stderr.includes(WARNING) && result.stderr.includes(DISCLOSURE), "condition-disclosure");
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [name, scratch] = process.argv.slice(2);
  await finish(name, "local-conditions-worker-control", () => conditions(name, scratch));
}
