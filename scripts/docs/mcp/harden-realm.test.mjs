/**
 * The docs MCP server and its grep worker thread freeze the JavaScript built-in prototypes of their realm before they
 * read input (P-POLL ruling 57 (3); harden-realm.mjs). Each case starts the real server, or the real worker module, as
 * its own process. A preload stands for code that runs later in the same process, such as a dependency with a
 * prototype-pollution bug: it tries one pollution after start-up and records whether it landed.
 *
 * The last case compares the vendored freeze with @omega/core's, so it needs a built @omega/core
 * (pnpm --filter @omega/core build); CI builds before it runs this file.
 *
 *   node --test scripts/docs/mcp/harden-realm.test.mjs
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");
const SERVER = path.join(HERE, "server.mjs");
const WORKER = path.join(HERE, "tools", "_grep-worker.mjs");
const HARDEN = pathToFileURL(path.join(HERE, "harden-realm.mjs")).href;
const CORE_INTRINSICS = path.join(REPO, "packages", "core", "dist", "harden-intrinsics.js");
const CORE_ENTRY_POINT = path.join(REPO, "packages", "core", "dist", "harden-entry-point.js");

// At exit (after the command ran): one pollution of Object.prototype. For MCP mode, also whether the prototypes were
// already frozen when the first request line arrived.
const PROBE = `
import { writeFileSync } from "node:fs";
import readline from "node:readline";
const result = { lines: 0 };
const emit = readline.Interface.prototype.emit;
readline.Interface.prototype.emit = function emitWithProbe(event, ...args) {
  if (event === "line" && ++result.lines === 1) result.frozenAtFirstRequest = Object.isFrozen(Object.prototype) && Object.isFrozen(Array.prototype);
  return emit.call(this, event, ...args);
};
process.on("exit", (exitCode) => {
  result.exitCode = exitCode;
  result.frozen = Object.isFrozen(Object.prototype) && Object.isFrozen(Array.prototype) && Object.isFrozen(Uint8Array.prototype);
  try { Object.prototype.workspaceId = "w-acme"; result.attempt = "took effect"; }
  catch (error) { result.attempt = error.constructor.name + ": " + error.message; }
  result.inherited = ({}).workspaceId ?? null;
  Reflect.deleteProperty(Object.prototype, "workspaceId");
  writeFileSync(process.env.DOCS_MCP_PROBE_OUT, JSON.stringify(result));
});
`;

// For the worker thread: preloaded with --require, which a worker inherits. In the worker it wraps parentPort.postMessage,
// so it looks when the scan has run (and the pattern was read), then tries one pollution.
const WORKER_PROBE = `"use strict";
const { isMainThread, parentPort, threadId } = require("node:worker_threads");
const { writeFileSync } = require("node:fs");
if (!isMainThread) {
  const post = parentPort.postMessage;
  parentPort.postMessage = function postWithProbe(message) {
    const result = { frozen: Object.isFrozen(Object.prototype) && Object.isFrozen(Array.prototype) && Object.isFrozen(Uint8Array.prototype) };
    try { Object.prototype.workspaceId = "w-acme"; result.attempt = "took effect"; }
    catch (error) { result.attempt = error.constructor.name + ": " + error.message; }
    result.inherited = ({}).workspaceId ?? null;
    Reflect.deleteProperty(Object.prototype, "workspaceId");
    writeFileSync(process.env.DOCS_MCP_WORKER_OUT + "." + threadId + ".json", JSON.stringify(result));
    return post.call(this, message);
  };
}
`;

let dir;
let probe;
let runs = 0;

before(() => {
  dir = mkdtempSync(path.join(tmpdir(), "omega-docs-mcp-harden-"));
  probe = path.join(dir, "probe.mjs");
  writeFileSync(probe, PROBE);
});

after(() => rmSync(dir, { recursive: true, force: true }));

/** Starts the server with the probe preloaded; returns its output and what the probe saw. */
function startServer(args, { env = {}, input } = {}) {
  runs += 1;
  const out = path.join(dir, `probe-${runs}.json`);
  const run = spawnSync(process.execPath, ["--import", pathToFileURL(probe).href, SERVER, ...args], {
    cwd: dir,
    encoding: "utf8",
    timeout: 60_000,
    ...(input !== undefined ? { input } : {}),
    env: { ...process.env, NODE_NO_WARNINGS: "1", OMEGA_ALLOW_INTRINSIC_MUTATION: "", OMEGA_DOCS_SITE: path.join(dir, "no-site"), DOCS_MCP_PROBE_OUT: out, ...env }
  });
  return { ...run, result: existsSync(out) ? JSON.parse(readFileSync(out, "utf8")) : undefined };
}

test("server.mjs, from a terminal: frozen before it reads its arguments; a pollution afterwards throws and lands nowhere", () => {
  const run = startServer(["--help"]);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /server\.mjs/u);
  assert.ok(run.result, `the probe wrote nothing; stderr: ${run.stderr}`);
  assert.equal(run.result.frozen, true);
  assert.match(run.result.attempt, /^TypeError: /u);
  assert.equal(run.result.inherited, null);
  assert.equal(run.stderr, "");
});

test("server.mjs over MCP on stdio: frozen when the first request arrives, and it still answers it", () => {
  const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "harden-test", version: "0" } } };
  const run = startServer([], { input: `${JSON.stringify(initialize)}\n` });
  assert.equal(run.status, 0, run.stderr);
  const reply = JSON.parse(run.stdout.trim().split("\n")[0]);
  assert.equal(reply.id, 1);
  assert.equal(reply.result.serverInfo.name, "omega-docs");
  assert.equal(run.result.lines, 1);
  assert.equal(run.result.frozenAtFirstRequest, true);
  assert.equal(run.result.frozen, true);
  assert.match(run.result.attempt, /^TypeError: /u);
  assert.equal(run.result.inherited, null);
});

test("OMEGA_ALLOW_INTRINSIC_MUTATION=1 leaves the server unfrozen and says so on stderr; another value is reported and freezes", () => {
  const optedOut = startServer(["--help"], { env: { OMEGA_ALLOW_INTRINSIC_MUTATION: "1" } });
  assert.equal(optedOut.status, 0, optedOut.stderr);
  assert.match(optedOut.stderr, /^omega-docs: WARNING: OMEGA_ALLOW_INTRINSIC_MUTATION=1 is set, so omega-docs did NOT freeze the JavaScript built-in prototypes/u);
  assert.equal(optedOut.result.frozen, false);
  assert.equal(optedOut.result.attempt, "took effect");
  const other = startServer(["--help"], { env: { OMEGA_ALLOW_INTRINSIC_MUTATION: "yes" } });
  assert.equal(other.stderr, 'omega-docs: OMEGA_ALLOW_INTRINSIC_MUTATION="yes" is not 1, so the built-in prototypes are frozen as usual. Set it to 1 to turn the freeze off.\n');
  assert.equal(other.result.frozen, true);
});

test("grep_docs's worker thread freezes its own realm before it reads the pattern, and the scan still answers", () => {
  const workerProbe = path.join(dir, "worker-probe.cjs");
  writeFileSync(workerProbe, WORKER_PROBE);
  const twin = path.join(dir, "page.md");
  const text = "# Page\n\nalpha\nneedle 42\nomega\n";
  writeFileSync(twin, text);
  const out = path.join(dir, "worker-probe");
  // The worker as grep-docs.mjs starts it: the same module and the same workerData shape. The parent stays unfrozen.
  const driver = path.join(dir, "worker-driver.mjs");
  writeFileSync(driver, [
    'import { Worker } from "node:worker_threads";',
    `const workerData = { files: [{ slug: "page", file: ${JSON.stringify(twin)}, bytes: ${Buffer.byteLength(text)} }], pattern: "^needle\\\\s+\\\\d+$", flags: "",`,
    "  context: 0, maxMatches: 200, maxBytes: 10 * 1024 * 1024, maxLineChars: 300 };",
    `const worker = new Worker(new URL(${JSON.stringify(pathToFileURL(WORKER).href)}), { workerData });`,
    'const message = await new Promise((resolve, reject) => { worker.once("message", resolve); worker.once("error", reject); });',
    "process.stdout.write(JSON.stringify({ message, parentFrozen: Object.isFrozen(Object.prototype) }));"
  ].join("\n"));
  const run = spawnSync(process.execPath, ["--require", workerProbe, driver], {
    cwd: dir, encoding: "utf8", timeout: 60_000, env: { ...process.env, OMEGA_ALLOW_INTRINSIC_MUTATION: "", DOCS_MCP_WORKER_OUT: out }
  });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), {
    message: { matches: [{ page: "page", line: 4, text: "needle 42", before: [], after: [] }], scannedBytes: Buffer.byteLength(text), scannedPages: 1, stoppedAt: null },
    parentFrozen: false
  });
  const reports = readdirSync(dir).filter((name) => name.startsWith("worker-probe.") && name.endsWith(".json"));
  assert.equal(reports.length, 1, `no worker started, or its probe wrote nothing; stderr: ${run.stderr}`);
  const worker = JSON.parse(readFileSync(path.join(dir, reports[0]), "utf8"));
  assert.equal(worker.frozen, true, JSON.stringify(worker));
  assert.match(worker.attempt, /^TypeError: /u);
  assert.equal(worker.inherited, null);
});

test("importing server.mjs or harden-realm.mjs as a module freezes nothing", () => {
  const source = [
    `await import(${JSON.stringify(pathToFileURL(SERVER).href)});`,
    `await import(${JSON.stringify(HARDEN)});`,
    "process.stdout.write(JSON.stringify({ frozen: Object.isFrozen(Object.prototype) || Object.isFrozen(Array.prototype) }));"
  ].join("\n");
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", source], { cwd: dir, encoding: "utf8", timeout: 60_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), { frozen: false });
});

test("the vendored freeze is @omega/core's: the same function text, the same warning, the same prototypes", async () => {
  assert.ok(existsSync(CORE_INTRINSICS), `build @omega/core first (pnpm --filter @omega/core build): ${CORE_INTRINSICS}`);
  const core = await import(pathToFileURL(CORE_INTRINSICS).href);
  const coreEntry = await import(pathToFileURL(CORE_ENTRY_POINT).href);
  const vendored = await import(HARDEN);
  const text = vendored.freezeRealmIntrinsics.toString();
  assert.ok(text.startsWith("function freezeRealmIntrinsics(primordials) {"), text.slice(0, 80));
  assert.ok(core.hardenIntrinsicsSource().includes(`(${text})({ freeze: Object.freeze,`),
    "scripts/docs/mcp/harden-realm.mjs freezeRealmIntrinsics differs from packages/core/dist/harden-intrinsics.js: copy the function again");
  assert.equal(vendored.intrinsicMutationOptOutWarning("omega-docs"), coreEntry.intrinsicMutationOptOutWarning("omega-docs"));
  // Each in a fresh process: the report of this realm's freeze, by name.
  const report = (module, call) => {
    const run = spawnSync(process.execPath, ["--input-type=module", "-e",
      `const m = await import(${JSON.stringify(module)}); process.stdout.write(JSON.stringify(m.${call}()));`], { encoding: "utf8", timeout: 60_000 });
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout);
  };
  const fromCore = report(pathToFileURL(CORE_INTRINSICS).href, "hardenIntrinsics");
  assert.deepEqual(report(HARDEN, "hardenRealm"), fromCore);
  assert.ok(fromCore.frozen.includes("Object.prototype") && !fromCore.frozen.includes("RegExp.prototype"));
});
