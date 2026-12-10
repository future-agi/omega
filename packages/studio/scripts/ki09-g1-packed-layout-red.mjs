// Native wire acceptance driver. No installs, network downloads, source rewriting or special bundle.
// The profile supplies ordinary built/staged inputs; each case forks the real worker with JSON IPC.
// C5: published distinct copies and genuine checkout same-instance links are separate evidence.
import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { cp, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fixtureWorkerPlan } from "../src/worker-bootstrap.fixture-helper.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STUDIO = path.resolve(HERE, "..");
const PUBLISHED = "@future-agi/omega-core";
const WARNING = "Studio: project-core masking unavailable for an entry (core missing or too old). Upgrade the project's core.";
const DISCLOSURE = "Studio: project-core masking covers only core copies resolved by project entries; other copies are not registered.";
const PROTOCOL = "omega-studio-ipc/1";
const COPY_CASES = ["esm", "cjs", "reload-history", "monorepo", "alias", "no-core", "old-core", "depconf", "user-control", "unregistered-control", "held-guard"];
const WORKSPACE_CASES = ["workspace-esm", "workspace-reload-history"];
const PNPM_CASES = ["pnpm-esm", "pnpm-reload-history", "pnpm-monorepo"];
const ALL_CASES = [...COPY_CASES, ...WORKSPACE_CASES, ...PNPM_CASES];
const workflow = {
  id: "probe", name: "KI09 project-core probe", version: "1", entryNodeIds: ["input"], outputNodeId: "answer",
  nodes: [{ id: "input", kind: "input", label: "Input" }, { id: "answer", kind: "agent", label: "Answer", config: { agentId: "probe" } }],
  edges: [{ id: "next", source: "input", target: "answer", kind: "next" }]
};
function check(ok, code) { if (!ok) throw Object.assign(new Error(code), { probeCode: code }); }
const fake = (label) => `FAKE_KI09_${label}_ONLY_${randomBytes(16).toString("hex")}`;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(predicate, code) {
  const deadline = Date.now() + 15000;
  while (!predicate()) { check(Date.now() < deadline, code); await delay(20); }
}
async function json(file, value) { await writeFile(file, JSON.stringify(value)); }
function environment(home) {
  return Object.assign(Object.create(null), {
    PATH: process.env.PATH ?? "", HOME: home, TMPDIR: home, TEMP: home, TMP: home,
    ...(process.env.SystemRoot === undefined ? {} : { SystemRoot: process.env.SystemRoot })
  });
}

async function wire() {
  const captures = [];
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      captures.push(Buffer.concat(chunks));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ model: "ki09-fixture-model", choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }] }));
    } catch { res.destroy(); }
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const address = server.address();
  check(address !== null && typeof address === "object", "listener-address");
  return {
    captures, baseUrl: `http://127.0.0.1:${address.port}/v1`,
    close: () => new Promise((resolve, reject) => { server.closeAllConnections(); server.close((error) => error ? reject(error) : resolve()); })
  };
}

async function worker(workerFile, root, history, generation) {
  // No ambient credentials, proxy, provider settings or NODE_OPTIONS are inherited. No test-only
  // product switch changes the candidate. The same env is used for the base and the fix.
  const env = environment(root);
  // The copy note (DISCLOSURE) prints only under NODE_DEBUG=omega-studio; omega dev's default output leaves it out.
  env.NODE_DEBUG = "omega-studio";
  const plan = await fixtureWorkerPlan(workerFile, root, { env, execArgv: [], generation });
  const startup = plan.startup;
  const child = fork(plan.file, [...plan.args], { cwd: root, env: plan.env, execArgv: [...plan.execArgv],
    stdio: ["ignore", "pipe", "pipe", "ipc"], serialization: "json" });
  const pending = new Map();
  let next = 1;
  const announced = [];
  let ready = false;
  let stderr = "";
  let died = false;
  child.stdout.on("data", () => {});
  child.stderr.on("data", (bytes) => { stderr += bytes.toString(); });
  const exited = new Promise((resolve) => child.once("exit", () => {
    died = true;
    for (const waiter of pending.values()) { clearTimeout(waiter.timer); waiter.reject(Object.assign(new Error("worker-exit"), { probeCode: "worker-exit" })); }
    pending.clear(); resolve();
  }));
  child.on("error", () => {
    died = true;
    for (const waiter of pending.values()) { clearTimeout(waiter.timer); waiter.reject(Object.assign(new Error("worker-start"), { probeCode: "worker-start" })); }
    pending.clear();
  });
  function send(frame) { if (child.connected) child.send({ p: PROTOCOL, ...frame }, () => {}); }
  function call(m, d) {
    return new Promise((resolve, reject) => {
      const id = next++;
      const timer = setTimeout(() => { pending.delete(id); reject(Object.assign(new Error("ipc-timeout"), { probeCode: "ipc-timeout" })); }, 15000);
      pending.set(id, { resolve, reject, timer }); send({ t: "call", id, m, d });
    });
  }
  child.on("message", (frame) => {
    if (frame?.p !== PROTOCOL) return;
    if (frame.t === "note" && frame.m === "ready") ready = true;
    if (frame.t === "call" && frame.m === "secrets") {
      announced.push(...frame.d.values);
      // This is the host protocol: acknowledge history BEFORE releasing the manifest handshake.
      void call("maskingHistory", { values: history }).then(
        () => send({ t: "ok", id: frame.id, d: null }),
        () => send({ t: "err", id: frame.id, e: { name: "Error", message: "fixture-handshake" } })
      );
    }
    if (frame.t !== "ok" && frame.t !== "err") return;
    const waiter = pending.get(frame.id);
    if (!waiter) return;
    pending.delete(frame.id); clearTimeout(waiter.timer);
    if (frame.t === "ok") waiter.resolve(frame.d);
    else waiter.reject(Object.assign(new Error("worker-load-refused"), { probeCode: "worker-load-refused", remoteCode: frame.e?.code, remoteMessage: frame.e?.message }));
  });
  async function close() {
    if (!died) {
      try { await call("shutdown", {}); } catch { /* a crashed/refusing worker still needs reaping */ }
      if (child.connected) child.disconnect();
      const timeout = setTimeout(() => { if (!died) child.kill("SIGKILL"); }, 2000);
      await exited; clearTimeout(timeout);
    }
  }
  try { await until(() => ready || died, "worker-ready-timeout"); check(ready, "worker-before-ready"); }
  catch (error) { await close(); throw error; }
  return { child, call, close, announced, startup, stderr: () => stderr };
}

async function shadowUnrelatedCore(root, coordinate) {
  // This is an inert search terminator, NOT trusted identity or an imported internal-name copy.
  const directory = path.join(root, "node_modules", coordinate);
  await mkdir(directory, { recursive: true });
  await json(path.join(directory, "package.json"), { name: coordinate, main: "./unused.cjs" });
  await writeFile(path.join(directory, "unused.cjs"), "throw new Error('unrelated-core-shadow-must-not-execute');\n");
}

async function linkCheckoutCore(root, options) {
  check(options.layout === "emulated", "workspace-needs-checkout-worker");
  // Fixed fixture/worker checkout location, never a project-supplied --core-dir or marker.
  // Namespace equality is tested separately by project-core-c5-topology.fixture.mjs; this is wire
  // coverage through the real worker, not a candidate import used to discover trusted identity.
  const trusted = await realpath(path.join(STUDIO, "..", "core"));
  const slot = path.join(root, "node_modules", "@omega", "core");
  await mkdir(path.dirname(slot), { recursive: true });
  await symlink(trusted, slot, "dir");
  check((await lstat(slot)).isSymbolicLink() && await realpath(slot) === trusted, "workspace-link-setup");
}

async function installCore(root, options, alias = false, pnpm = false) {
  // Distinct project instances; pnpm cases use the exact published production stage, with an
  // actual slot-to-store symlink rather than treating a directly installed copy as link evidence.
  const name = PUBLISHED;
  const slot = path.join(root, "node_modules", name);
  const manifest = JSON.parse(await readFile(path.join(options.coreDir, "package.json"), "utf8"));
  check(manifest.name === (options.layout === "packed" ? PUBLISHED : "@omega/core"), "core-coordinate-setup");
  if (pnpm) check(options.layout === "packed" && typeof manifest.version === "string" &&
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(manifest.version), "pnpm-published-version-setup");
  const into = pnpm ? path.join(root, "node_modules", ".pnpm", `${name.replace("/", "+")}@${manifest.version}`, "node_modules", name) : slot;
  await mkdir(into, { recursive: true });
  await cp(path.join(options.coreDir, "dist"), path.join(into, "dist"), { recursive: true, dereference: true });
  await json(path.join(into, "package.json"), { ...manifest, name: alias ? "ki09-user-alias" : name });
  if (pnpm) {
    await mkdir(path.dirname(slot), { recursive: true });
    await symlink(path.relative(path.dirname(slot), into), slot, "dir");
    const resolved = await realpath(into);
    const relative = path.relative(await realpath(root), resolved);
    check((await lstat(slot)).isSymbolicLink() && await realpath(slot) === resolved &&
      relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative), "pnpm-genuine-confined-link-setup");
  }
  // Staged core's sole workspace dependency is staged memory. Copy it, never a workspace link or
  // a network install. Unexpected dependency growth is a setup failure, not a wire RED.
  if (options.layout === "packed") {
    const dependencies = Object.keys(manifest.dependencies ?? {});
    check(dependencies.every((dependency) => dependency === "@future-agi/omega-memory"), "dependency-closure-changed");
    for (const dependency of dependencies) {
      const memory = path.join(path.dirname(options.coreDir), "memory");
      const memoryManifest = JSON.parse(await readFile(path.join(memory, "package.json"), "utf8"));
      check(memoryManifest.name === dependency && Object.keys(memoryManifest.dependencies ?? {}).length === 0, "memory-stage-setup");
      const target = path.join(root, "node_modules", dependency);
      await mkdir(target, { recursive: true });
      await cp(path.join(memory, "dist"), path.join(target, "dist"), { recursive: true, dereference: true });
      await json(path.join(target, "package.json"), memoryManifest);
    }
  }
  return name;
}

function entrySource({ name, baseUrl, secret, history, control, label, marker, cjs, earlyNested, depconf }) {
  const body = `
const core = await import(${JSON.stringify(name)});
const { writeFileSync } = await import("node:fs");
const request = (role, content) => ({ agent: { id: "probe", name: "Probe", instructions: "", model: "ki09-probe" }, messages: [{ role, content }], tools: [], modalities: ["text"] });
const values = [process.env.KI09_PALETTE, ${JSON.stringify(history)}, ${JSON.stringify(control)}].filter(Boolean);
const content = ${JSON.stringify(label)} + " | " + values.join(" | ");
if (!content.includes(${JSON.stringify(secret)})) throw new Error("fixture-before-wire");
const send = async (instance, tag) => {
  const provider = new instance.ChatCompletionsCompatibleProvider({ id: "ki09-probe", model: "ki09-fixture-model", baseUrl: ${JSON.stringify(baseUrl)}, timeoutMs: 2000, totalTimeoutMs: 5000 });
  await provider.generate(request("system", tag + content));
  await provider.generate(request("user", tag + content));
};
${earlyNested ? `const nestedCore = await import(${JSON.stringify(earlyNested)});
if (nestedCore === core || nestedCore.registerKnownSecretValuesSource === core.registerKnownSecretValuesSource) throw new Error("nested-core-not-independent");
await send(nestedCore, "early-nested:");` : ""}
await send(core, "");
let heldRefused = true;
${depconf ? `for (const held of ["@omega/core", "@omega/core-internal"]) {
  try { await import(held); heldRefused = false; } catch (error) { if (error.code !== "ERR_OMEGA_HELD_NAME") heldRefused = false; }
}` : ""}
writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ done: true, heldRefused, beforeWire: content.includes(${JSON.stringify(secret)}), historyInEnv: ${JSON.stringify(history)} !== "" && Object.values(process.env).includes(${JSON.stringify(history)}) }));
`;
  return cjs
    ? `exports.workflow = ${JSON.stringify(workflow)};\nvoid (async () => {${body}})().catch(() => { process.exitCode = 19; });\n`
    : `${body}\nexport const workflow = ${JSON.stringify(workflow)};\n`;
}

async function planted(root, coordinate, recorder) {
  const dir = path.join(root, "node_modules", coordinate);
  await mkdir(dir, { recursive: true });
  await json(path.join(dir, "package.json"), { name: coordinate, type: "module", exports: { ".": { import: "./index.mjs" } } });
  await writeFile(path.join(dir, "index.mjs"), `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(recorder)}, "IMPORTED\\n");\nexport function registerKnownSecretValuesSource() { appendFileSync(${JSON.stringify(recorder)}, "REGISTERED\\n"); }\n`);
}

async function runCase(caseName, options) {
  const sameInstance = WORKSPACE_CASES.includes(caseName);
  const pnpm = PNPM_CASES.includes(caseName);
  const name = sameInstance ? caseName.slice("workspace-".length) : pnpm ? caseName.slice("pnpm-".length) : caseName;
  const topology = sameInstance ? "same-instance-workspace-reuse" : pnpm ? "distinct-published-pnpm-link" : name === "no-core" ? "missing-published-core" : name === "old-core" ? "old-published-core" : "distinct-published-copy";
  const guard = ["user-control", "unregistered-control", "held-guard"].includes(name);
  const depconf = name === "depconf" || name === "held-guard";
  const root = await mkdtemp(path.join(options.workDir, `ki09-${caseName}-`));
  const resources = [];
  let phase = "setup";
  let result;
  try {
    const endpoint = await wire(); resources.push(() => endpoint.close());
    const secret = fake("PALETTE");
    const previous = fake("HISTORY");
    const control = fake("UNREGISTERED");
    const coordinate = sameInstance ? "@omega/core" : PUBLISHED;
    const recorder = path.join(root, "planted-record.txt");
    await writeFile(recorder, "");
    if (sameInstance) await linkCheckoutCore(root, options);
    else {
      // The base probes internal names even after finding published core. Keep that unrelated
      // checkout fallback out of the independent-copy oracle; never count this shadow as reuse.
      if (options.layout === "emulated") await shadowUnrelatedCore(root, "@omega/core");
      if (name !== "no-core" && name !== "old-core") await installCore(root, options, name === "alias", pnpm);
    }
    if (name === "old-core") {
      const dir = path.join(root, "node_modules", coordinate);
      await mkdir(dir, { recursive: true });
      await json(path.join(dir, "package.json"), { name: coordinate, type: "module", exports: { ".": { import: "./index.mjs" } } });
      await writeFile(path.join(dir, "index.mjs"), "export const oldCore = true;\n");
    }
    if (depconf) {
      check(options.layout === "packed", "depconf-needs-packed-worker");
      await planted(root, "@omega/core", recorder); await planted(root, "@omega/core-internal", recorder);
      // Prove the recorder is live in this unguarded harness process, then clear it. The bundled
      // worker is a separate process with a separate module cache; any import there must record.
      const plantedControl = await import(pathToFileURL(path.join(root, "node_modules", "@omega/core", "index.mjs")).href);
      plantedControl.registerKnownSecretValuesSource(() => []);
      check((await readFile(recorder, "utf8")) === "IMPORTED\nREGISTERED\n", "planted-recorder-positive-control");
      await writeFile(recorder, "");
    }
    if (name === "monorepo") { await mkdir(path.join(root, "nested")); await installCore(path.join(root, "nested"), options, false, pnpm); }
    const generations = name === "reload-history" ? 2 : 1;
    const pids = [];
    const carriedHistory = [];
    for (let generation = 0; generation < generations; generation++) {
      const active = generation === 0 && name === "reload-history" ? previous : secret;
      const history = generation === 1 ? previous : "";
      const suffix = name === "cjs" ? "cjs" : "mjs";
      const entries = [{ id: "root", module: `./entry.${suffix}`, kind: "workflow", export: "workflow" }];
      const marker = path.join(root, `done-${generation}.json`);
      const markers = [marker];
      const before = endpoint.captures.length;
      if (name === "no-core" || name === "old-core") {
        await writeFile(path.join(root, `entry.${suffix}`), `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, JSON.stringify({ done: true }));\nexport const workflow = ${JSON.stringify(workflow)};\n`);
      } else {
        await writeFile(path.join(root, `entry.${suffix}`), entrySource({ name: coordinate, baseUrl: endpoint.baseUrl, secret: active, history, control, label: "root", marker, cjs: name === "cjs", depconf, earlyNested: name === "monorepo" ? `./nested/node_modules/${coordinate}/dist/index.js` : null }));
      }
      if (name === "monorepo") {
        const nestedMarker = path.join(root, "nested-done.json"); markers.push(nestedMarker);
        await writeFile(path.join(root, "nested", "entry.mjs"), entrySource({ name: coordinate, baseUrl: endpoint.baseUrl, secret: active, history, control, label: "nested", marker: nestedMarker }));
        entries.push({ id: "nested", module: "./nested/entry.mjs", kind: "workflow", export: "workflow" });
      }
      await json(path.join(root, "omega.studio.json"), { name: "KI09 packed probe", env: { KI09_PALETTE: active }, entries });
      phase = "entry-load";
      const running = await worker(options.workerFile, root, carriedHistory, generation + 1);
      resources.push(() => running.close()); pids.push(running.child.pid);
      const project = await running.call("load", { target: { kind: "project", path: root }, typescript: "none", startup: running.startup });
      check(project.entries.length === entries.length && project.entries.every((entry) => !entry.loadError && entry.body), "entry-load-setup");
      check(running.announced.includes(active), "manifest-handshake-control");
      carriedHistory.push(...running.announced);
      phase = "oracle";
      for (const file of markers) {
        let markerBody;
        const deadline = Date.now() + 15000;
        while (!markerBody) {
          try { markerBody = JSON.parse(await readFile(file, "utf8")); } catch { check(Date.now() < deadline, "entry-completion"); await delay(20); }
        }
        check(markerBody.done === true, "entry-did-not-complete");
        if (name !== "no-core" && name !== "old-core") {
          check(markerBody.beforeWire === true && markerBody.historyInEnv === false, "before-wire-or-history-env");
          check(markerBody.heldRefused === true, "held-name-guard");
        }
      }
      if (name === "no-core" || name === "old-core") {
        check(endpoint.captures.length === before, "skip-case-wire");
        // Shutdown drains stderr before inspecting the visible warning.
        await running.close();
        if (name === "old-core") check(running.stderr().includes(WARNING), "missing-startup-warning");
        else check(!running.stderr().includes(WARNING), "unexpected-startup-warning");
        check(!running.stderr().includes(DISCLOSURE), "unexpected-copy-disclosure");
      } else {
        const rows = endpoint.captures.slice(before);
        check(rows.length === (name === "monorepo" ? 6 : 2), "wire-count");
        let systems = 0; let users = 0;
        for (const bytes of rows) {
          const body = JSON.parse(bytes.toString("utf8"));
          const message = body.messages[0];
          check(bytes.includes(Buffer.from(control)), "unregistered-control-lost");
          if (message.role === "system") {
            systems++;
            if (history !== "") check(!bytes.includes(Buffer.from(history)), "history-wire-leak");
            if (!guard && !(name === "reload-history" && generation === 0)) check(!bytes.includes(Buffer.from(active)), "manifest-wire-leak");
          } else {
            check(message.role === "user", "wire-role"); users++;
            check(bytes.includes(Buffer.from(active)), "genuine-user-control-lost");
            if (history !== "") check(bytes.includes(Buffer.from(history)), "history-user-control-lost");
          }
        }
        check(systems === users && systems > 0, "wire-controls-absent");
        await running.close();
        check(!running.stderr().includes(WARNING), "unexpected-startup-warning");
        if (sameInstance) check(!running.stderr().includes(DISCLOSURE), "unexpected-copy-disclosure");
        else if (!guard && !(name === "reload-history" && generation === 0)) check(running.stderr().includes(DISCLOSURE), "missing-copy-disclosure");
      }
      if (depconf) check((await readFile(recorder, "utf8")) === "", "planted-core-imported-or-registered");
    }
    if (generations === 2) check(pids[0] !== pids[1], "replacement-worker-not-fresh");
    result = { case: caseName, layout: options.layout, topology, status: "PASS", phase: "oracle", certifying: false };
  } catch (error) {
    result = { case: caseName, layout: options.layout, topology, status: "FAIL", phase, code: error?.probeCode ?? "setup-or-runtime-error", certifying: false };
  } finally {
    let cleanupFailed = false;
    for (const close of resources.reverse()) { try { await close(); } catch { cleanupFailed = true; } }
    try { await rm(root, { recursive: true, force: true }); } catch { cleanupFailed = true; }
    if (cleanupFailed) result = { case: caseName, layout: options.layout, topology, status: "FAIL", phase: "cleanup", code: "cleanup-failed", certifying: false };
  }
  return result;
}

async function main() {
  const args = new Map();
  for (let i = 2; i < process.argv.length; i += 2) {
    check(process.argv[i].startsWith("--") && process.argv[i + 1] !== undefined, "arguments");
    args.set(process.argv[i].slice(2), process.argv[i + 1]);
  }
  const layout = args.get("layout") ?? "packed";
  check(layout === "packed" || layout === "emulated", "layout");
  const coreDir = path.resolve(args.get("core-dir") ?? path.join(STUDIO, "..", "core"));
  const workerFile = layout === "packed"
    ? path.join(path.resolve(args.get("bundle-dir") ?? path.join(STUDIO, "..", "cli", "dist-bundle")), "studio-worker.mjs")
    : path.join(STUDIO, "dist", "worker", "worker-main.js");
  check(args.has("work-dir"), "work-dir-required");
  const workDir = path.resolve(args.get("work-dir"));
  await mkdir(workDir, { recursive: true });
  // EMULATED native imports need Studio's normal dependency closure on their ancestor chain.
  if (layout === "emulated") check(path.relative(STUDIO, workDir) !== "" && !path.relative(STUDIO, workDir).startsWith("..") && !path.isAbsolute(path.relative(STUDIO, workDir)), "emulated-work-dir");
  const cases = args.has("case") ? [args.get("case")] : layout === "packed" ? [...COPY_CASES, ...PNPM_CASES] : ["esm", "cjs", "reload-history", "monorepo", "alias", "old-core", ...WORKSPACE_CASES];
  for (const name of cases) {
    check(ALL_CASES.includes(name), "case-name");
    check(layout === "emulated" || !WORKSPACE_CASES.includes(name), "workspace-needs-checkout-worker");
    check(layout === "packed" || !PNPM_CASES.includes(name), "pnpm-needs-published-packed-stage");
    const result = await runCase(name, { layout, coreDir, workerFile, workDir });
    process.stdout.write(JSON.stringify(result) + "\n");
    if (result.status !== "PASS") process.exitCode = 1;
  }
}
main().catch(() => { process.stdout.write(JSON.stringify({ case: "driver", status: "FAIL", phase: "setup", code: "driver-setup-or-cleanup", certifying: false }) + "\n"); process.exitCode = 1; });
