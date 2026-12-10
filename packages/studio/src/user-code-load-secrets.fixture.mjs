// Native integration fixture, invoked only by user-code-load-secrets.test.ts. No mocks of the loader,
// registry, masker, serializer, fetch or wire provider. Each invocation owns one Node test and cleanup.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, test } from "node:test";
import * as core from "@omega/core";
import { discoverStudioProject, loadStudioProject, startStudioServer, StudioWorkerHost } from "../dist/index.js";
import { StudioSessionKeys } from "../dist/keys/session-keys.js";
import { studioProvider } from "../dist/keys/providers.js";

const name = process.argv[2];
const scratch = process.argv[3];
assert.ok(scratch, "The test wrapper must supply its private scratch directory");
const cleanups = [];
afterEach(async () => {
  const errors = [];
  for (const close of cleanups.reverse()) {
    try { await close(); } catch (error) { errors.push(error); }
  }
  assert.equal(errors.length, 0, "Every listener, Studio server and worker must close");
});

const fake = (label) => `FAKE_KI09_${label}_FOR_TEST_ONLY_${randomBytes(12).toString("hex")}`;
const manifestValue = fake("MANIFEST");
const entryValue = fake("ENTRY");
const shadowedValue = fake("SHADOWED_MANIFEST");
const shellValue = fake("SHELL_CONTROL");
const undeclaredValue = fake("UNDECLARED_CONTROL");
const coreUrl = import.meta.resolve("@omega/core");
const workflow = {
  id: "probe", name: "KI09 probe", version: "1", entryNodeIds: ["input"], outputNodeId: "answer",
  nodes: [
    { id: "input", kind: "input", label: "Input" },
    { id: "answer", kind: "agent", label: "Answer", config: { agentId: "ki09-agent" } }
  ],
  edges: [{ id: "next", source: "input", target: "answer", kind: "next" }]
};
const agent = { id: "ki09-agent", name: "KI09 probe", instructions: "", model: "ki09-probe" };
const request = (messages) => ({ agent, messages, tools: [], modalities: ["text"] });

function fakeStudioToken() {
  // Matches StudioTokenCheck's 43-character base64url contract, but visibly fake and runtime-generated.
  const prefix = "FAKE_KI09_";
  return prefix + randomBytes(32).toString("base64url").slice(0, 43 - prefix.length);
}

function projectFixture(wireMode, baseUrl) {
  const root = mkdtempSync(path.join(scratch, "project-"));
  const report = path.join(root, "probe.json");
  const beforeWire = path.join(root, "before-wire.json");
  const historyInput = path.join(root, "history-input.json");
  writeFileSync(historyInput, JSON.stringify({ enabled: false }));
  writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({
    name: "KI09 native fixture",
    env: { KI09_MANIFEST_VALUE: manifestValue, KI09_SHADOW_VALUE: shadowedValue },
    entries: [{ id: "probe", kind: "workflow", module: "./entry.mjs", export: "workflow", env: { KI09_ENTRY_VALUE: entryValue } }]
  }));
  // Only fake manifest data and a local endpoint enter the module. The server token is neither in this
  // source nor in its env, arguments, injected context or any test-only registration in the worker.
  writeFileSync(path.join(root, "entry.mjs"), `
import * as core from ${JSON.stringify(coreUrl)};
import { readFileSync, writeFileSync } from "node:fs";
const initial = { env: { ...process.env }, known: core.knownSecretValuesNow(), registeredOnly: core.knownSecretValuesNow({}) };
let context;
globalThis.KI09_GLOBAL_CONTROL = { nested: process.env.KI09_MANIFEST_VALUE };
// Snapshot the complete reachable OWN-DATA graph, including non-enumerable properties and functions'
// own data, without evaluating getters or traversing closures. Explicit core calls probe its private
// registry. A cycle marker is a reference already visited, not a depth/budget truncation.
function ownData(root) {
  const seen = new WeakSet();
  const rows = [];
  const pending = [["$", root]];
  while (pending.length > 0) {
    const [at, value] = pending.pop();
    if ((typeof value !== "object" || value === null) && typeof value !== "function") {
      rows.push([at, typeof value === "symbol" || typeof value === "bigint" ? String(value) : value]);
      continue;
    }
    if (seen.has(value)) continue;
    seen.add(value);
    for (const key of Reflect.ownKeys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor && "value" in descriptor) pending.push([at + "." + String(key), descriptor.value]);
      else rows.push([at + "." + String(key), "[accessor-not-invoked]"]);
    }
  }
  return rows;
}
export function probe() {
  return {
    pid: process.pid, initial, env: { ...process.env }, context: ownData(context),
    contextKeys: Reflect.ownKeys(context ?? {}).map(String), approveToolType: typeof context?.approveTool,
    globals: ownData(globalThis), known: core.knownSecretValuesNow(), registeredOnly: core.knownSecretValuesNow({})
  };
}
const wireMode = ${JSON.stringify(wireMode ?? null)};
if (wireMode !== null && wireMode !== "history") {
  const raw = process.env.KI09_MANIFEST_VALUE;
  const pieces = ["KI09 prefix ", raw.slice(0, 13), raw.slice(13), " suffix"];
  const agent = ${JSON.stringify(agent)};
  const makeRequest = (messages) => ({ agent, messages, tools: [], modalities: ["text"] });
  // This is the real composed-text builder, not a role cast. A bound origin causes core to attach
  // private WeakSet/WeakMap provenance and the joined fragment master (provider-secret-mask.ts:792-799).
  const message = wireMode === "composed"
    ? core.deriveProviderTextMessage(core.maskModelRequestForProvider(makeRequest([])), { role: "user", content: "" }, pieces)
    : { role: wireMode === "system" ? "system" : "user", content: pieces.join("") };
  writeFileSync(${JSON.stringify(beforeWire)}, JSON.stringify({ raw, contentBeforeBuilder: pieces.join(""), role: message.role }));
  const provider = new core.ChatCompletionsCompatibleProvider({
    id: "ki09-probe", model: "ki09-fixture-model", baseUrl: ${JSON.stringify(baseUrl ?? null)}, timeoutMs: 2000, totalTimeoutMs: 5000
  });
  await provider.generate(makeRequest([message]));
}
if (wireMode === "history") {
  // Saved user data, NOT manifest/env data and NOT a test-owned secret source. Read only after
  // the first-import registry snapshot; the real host is the sole source of historical registration.
  const input = JSON.parse(readFileSync(${JSON.stringify(historyInput)}, "utf8"));
  if (input.enabled) {
    const agent = ${JSON.stringify(agent)};
    const makeRequest = (messages) => ({ agent, messages, tools: [], modalities: ["text"] });
    const pieces = ["history ", ...input.values.flatMap((value) => [value, " | "]), input.control, " end"];
    const content = pieces.join("");
    writeFileSync(${JSON.stringify(beforeWire)}, JSON.stringify({ pid: process.pid, initial, content }));
    const provider = new core.ChatCompletionsCompatibleProvider({
      id: "ki09-probe", model: "ki09-fixture-model", baseUrl: ${JSON.stringify(baseUrl ?? null)}, timeoutMs: 2000, totalTimeoutMs: 5000
    });
    // Same pre-seal bytes: system, privately-provenanced composed user, then genuine user text.
    await provider.generate(makeRequest([{ role: "system", content }]));
    const composed = core.deriveProviderTextMessage(core.maskModelRequestForProvider(makeRequest([])), { role: "user", content: "" }, pieces);
    await provider.generate(makeRequest([composed]));
    await provider.generate(makeRequest([{ role: "user", content }]));
  }
}
export const workflow = ${JSON.stringify(workflow)};
export function app(hooks) {
  context = hooks;
  writeFileSync(${JSON.stringify(report)}, JSON.stringify(probe()));
  // A diagnostic provider is used ONLY to obtain a fresh live module probe over the normal tryCall
  // path, never for RG1's wire claim. RG1 above always calls the real core HTTP provider at import time.
  const diagnostic = { id: "ki09-probe", supports: ["text"], async generate() { return { content: JSON.stringify(probe()) }; } };
  return {
    providers: new Map([[diagnostic.id, diagnostic]]),
    async runWorkflow() { throw new Error("The diagnostic fixture does not run workflows"); },
    async resumeWorkflow() { throw new Error("The diagnostic fixture does not resume workflows"); }
  };
}
`);
  return { root, report, beforeWire, historyInput };
}

async function startWorker(fixture, extraEnv = {}) {
  const worker = await StudioWorkerHost.start({
    target: { kind: "project", path: fixture.root }, root: fixture.root, reload: "restart",
    env: { ...process.env, ...extraEnv, KI09_SHADOW_VALUE: shellValue, KI09_UNDECLARED_VALUE: undeclaredValue }
  });
  cleanups.push(() => worker.close());
  assert.equal(worker.info().state, "ready");
  assert.equal(worker.project.entries.length, 1);
  assert.equal(worker.project.entries[0].loadError, undefined, "The real entry must load, not merely be attempted");
  assert.ok(worker.project.entries[0].body?.fixture);
  return worker;
}

async function startServer(options) {
  const server = await startStudioServer({ store: new core.InMemoryWorkflowRunStore(), host: "127.0.0.1", port: 0, ...options });
  cleanups.push(() => server.close());
  assert.equal(server.host, "127.0.0.1");
  assert.ok(server.port > 0);
  return server;
}

async function liveProbe(worker) {
  const reply = await worker.project.entries[0].body.fixture.app.tryModelCall({
    entryId: "probe", model: "ki09-probe", agent, messages: [{ role: "user", content: "Probe own state" }], tools: [], timeoutMs: 2000
  });
  assert.equal(reply.ok, true, "A fresh probe must execute in the real worker");
  return JSON.parse(reply.content);
}

function assertIsolation(probe, token) {
  assert.notEqual(probe.pid, process.pid);
  assert.equal(probe.env.KI09_MANIFEST_VALUE, manifestValue);
  assert.deepEqual(probe.contextKeys, ["approveTool"]);
  assert.equal(probe.approveToolType, "function");
  assert.ok(probe.globals.some(([at, value]) => at === "$.KI09_GLOBAL_CONTROL.nested" && value === manifestValue));
  for (const surface of [probe.env, probe.initial, probe.context, probe.globals, probe.known, probe.registeredOnly]) {
    assert.equal(JSON.stringify(surface).includes(token), false, "No server token in the observed worker surface");
  }
}

async function workerServer() {
  const fixture = projectFixture();
  const worker = await startWorker(fixture);
  // Production dev-start.ts:102-124 starts the worker, obtains the key, then passes ONLY token: key.key
  // to startStudioServer. There is no production worker token slot to populate. No credential file is used.
  const token = fakeStudioToken();
  const server = await startServer({ dev: worker, token });
  return { fixture, worker, token, server };
}

async function wireListener() {
  const captures = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    captures.push({ method: req.method, url: req.url, bytes: Buffer.concat(chunks) });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ model: "ki09-fixture-model", choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }] }));
  });
  // Installed before bind so failures also clean up. Every successful listener uses 127.0.0.1:0.
  cleanups.push(() => new Promise((resolve, reject) => {
    server.closeAllConnections();
    server.close((error) => error && error.code !== "ERR_SERVER_NOT_RUNNING" ? reject(error) : resolve());
  }));
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  assert.equal(address.address, "127.0.0.1");
  return { captures, baseUrl: `http://127.0.0.1:${address.port}/v1` };
}

async function wireCase(mode) {
  const listener = await wireListener();
  const fixture = projectFixture(mode, listener.baseUrl);
  await startWorker(fixture);
  const input = JSON.parse(readFileSync(fixture.beforeWire, "utf8"));
  assert.equal(input.raw, manifestValue);
  assert.equal(input.contentBeforeBuilder, `KI09 prefix ${manifestValue} suffix`);
  assert.equal(input.role, mode === "system" ? "system" : "user");
  assert.equal(listener.captures.length, 1, "Exactly one actual HTTP request, not a refusal-only success");
  const capture = listener.captures[0];
  assert.equal(capture.method, "POST");
  assert.equal(capture.url, "/v1/chat/completions");
  // Raw, untouched Buffer bytes are the primary oracle. Parsed fields are additional liveness controls.
  const genuine = mode === "genuine";
  assert.equal(capture.bytes.includes(Buffer.from(manifestValue)), genuine);
  assert.equal(capture.bytes.includes(Buffer.from("[redacted]")), !genuine);
  const body = JSON.parse(capture.bytes.toString("utf8"));
  assert.equal(body.model, "ki09-fixture-model");
  assert.deepEqual(body.messages, [{ role: input.role, content: `KI09 prefix ${genuine ? manifestValue : "[redacted]"} suffix` }]);
}

async function restartAfterCrash(worker) {
  const previous = worker.info();
  assert.ok(Number.isInteger(previous.pid) && previous.pid !== process.pid, "Crash only the owned worker");
  await new Promise((resolve, reject) => {
    let unsubscribe = () => {};
    const finish = (error) => { clearTimeout(timer); unsubscribe(); error ? reject(error) : resolve(); };
    const timer = setTimeout(() => finish(new Error("Replacement worker did not become ready")), 15_000);
    unsubscribe = worker.subscribe(({ event }) => {
      if (event.kind === "studio.worker.failed") finish(new Error("Replacement worker failed"));
      if (event.kind === "studio.worker.reloaded" && event.reason === "crash" && event.generation > previous.generation) finish();
    });
    try { process.kill(previous.pid, "SIGKILL"); } // Exact PID returned by this host; never a pattern.
    catch { finish(new Error("Owned worker could not be stopped")); }
  });
}

async function historyWireCase(transition) {
  const listener = await wireListener();
  const fixture = projectFixture("history", listener.baseUrl);
  const managed = fake("MANAGED_HISTORY_EXCLUSION");
  const worker = await startWorker(fixture, { OMEGA_MANAGED_KI09_HISTORY: managed });
  const token = fakeStudioToken();
  const keys = new StudioSessionKeys({ env: Object.create(null), apply: (values) => worker.applySessionEnv(values) });
  await startServer({ dev: worker, token, sessionKeys: keys });
  const first = fake("HISTORY_FIRST"), second = fake("HISTORY_SECOND");
  const control = fake("UNREGISTERED_WIRE_CONTROL");
  const values = [];
  const oldPid = worker.info().pid;
  if (transition !== "manifest-reload") {
    const provider = studioProvider("openai");
    assert.ok(provider);
    await keys.give(provider, first);
    assert.equal((await liveProbe(worker)).env.OPENAI_API_KEY === first, true);
    await keys.give(provider, second);
    assert.equal((await liveProbe(worker)).env.OPENAI_API_KEY === second, true);
    await keys.forget(provider);
    const before = await liveProbe(worker);
    assert.equal(Object.hasOwn(before.env, "OPENAI_API_KEY"), false);
    assert.equal([first, second].every((value) => before.registeredOnly.includes(value)), true);
    values.push(first, second);
  }
  let rotated;
  if (transition !== "session-reload") {
    const manifestPath = path.join(fixture.root, "omega.studio.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    rotated = fake("ROTATED_MANIFEST");
    manifest.env.KI09_MANIFEST_VALUE = rotated;
    writeFileSync(manifestPath, JSON.stringify(manifest));
    values.push(manifestValue, rotated);
  }
  assert.equal(listener.captures.length, 0, "First generation must not perform history wire calls");
  writeFileSync(fixture.historyInput, JSON.stringify({ enabled: true, values, control }));
  if (transition === "crash") await restartAfterCrash(worker);
  else await worker.reload(["omega.studio.json", "entry.mjs"]);
  assert.equal(worker.info().state, "ready");
  assert.equal(worker.info().generation, 2);
  assert.notEqual(worker.info().pid, oldPid);
  assert.equal(worker.project.entries[0].loadError, undefined, "The replacement must load the actual entry");
  const beforeWire = JSON.parse(readFileSync(fixture.beforeWire, "utf8"));
  const after = await liveProbe(worker);
  assert.equal(beforeWire.pid, worker.info().pid, "Reject a stale first-generation report");
  const content = "history " + values.map((value) => value + " | ").join("") + control + " end";
  assert.equal(beforeWire.content === content, true, "Raw values must reach the real builder before masking");
  assert.equal(listener.captures.length, 3, "Every oracle requires real HTTP bytes, not a mocked/refused call");
  // Establish both wire positive controls before any absence/registry assertion can fail on base.
  assert.equal(listener.captures.every(({ bytes }) => bytes.includes(Buffer.from(control))), true,
    "Unregistered non-key-shaped text passes unchanged");
  const genuineBody = JSON.parse(listener.captures[2].bytes.toString("utf8"));
  assert.equal(genuineBody.messages[0].content === content, true, "Genuine user text passes exactly as typed");
  for (const [index, capture] of listener.captures.entries()) {
    const genuine = index === 2;
    assert.equal(capture.method, "POST");
    assert.equal(capture.url, "/v1/chat/completions");
    for (const value of values) assert.equal(capture.bytes.includes(Buffer.from(value)), genuine,
      "Historical values are masked only in non-genuine content");
    assert.equal(capture.bytes.includes(Buffer.from("[redacted]")), !genuine);
    const body = JSON.parse(capture.bytes.toString("utf8"));
    const expected = genuine ? content : "history " + values.map(() => "[redacted] | ").join("") + control + " end";
    assert.equal(body.messages.length, 1);
    assert.equal(body.messages[0].role, index === 0 ? "system" : "user");
    assert.equal(body.messages[0].content === expected, true, "Genuine text and unregistered control stay byte-for-byte");
  }
  for (const snapshot of [beforeWire.initial, after.initial, after]) {
    const registry = snapshot.registeredOnly;
    assert.equal(values.every((value) => registry.includes(value) && snapshot.known.includes(value)), true,
      "All historical values must be registered before the first import, not just after ready");
    assert.equal(Object.hasOwn(snapshot.env, "OPENAI_API_KEY"), false, "Forget must survive replacement");
    assert.equal(Object.hasOwn(snapshot.env, "OMEGA_MANAGED_KI09_HISTORY"), false);
    assert.equal(registry.includes(control), false, "Wire positive control must remain unregistered");
    for (const excluded of [token, managed]) {
      assert.equal(JSON.stringify(snapshot).includes(excluded), false, "No parent-only credential in worker env or registry");
    }
    for (const forgotten of [first, second]) assert.equal(Object.values(snapshot.env).includes(forgotten), false);
    if (rotated !== undefined) {
      assert.equal(snapshot.env.KI09_MANIFEST_VALUE === rotated, true);
      assert.equal(Object.values(snapshot.env).includes(manifestValue), false, "Old manifest values are mask-only");
    }
  }
}

const cases = {
  // GUARD on base: separation already withholds the token. Manifest env/context/global canaries show
  // the probe is real. The added known-value positive assertion is a separate, honestly RED test below.
  "RA isolation GUARD": async () => {
    const { worker, token } = await workerServer();
    assertIsolation(await liveProbe(worker), token);
    await worker.reload(["entry.mjs"]); // Load while the server already holds and (on fix) registers its key.
    assertIsolation(await liveProbe(worker), token);
  },
  // RED: arbitrary-name manifest and entry env, including shell-shadowed declarations, are absent from
  // core on the base. No test-owned registerKnownSecretValuesSource supplies the positive control.
  "RA manifest registration RED": async () => {
    assert.deepEqual(core.knownSecretValuesNow({ KI09_MANIFEST_VALUE: manifestValue }), []);
    const { fixture, worker, token } = await workerServer();
    const probe = JSON.parse(readFileSync(fixture.report, "utf8"));
    assertIsolation(probe, token);
    assert.equal(probe.initial.env.KI09_MANIFEST_VALUE, manifestValue);
    assert.equal(probe.initial.env.KI09_ENTRY_VALUE, entryValue);
    assert.equal(probe.initial.env.KI09_SHADOW_VALUE, shellValue);
    for (const value of [manifestValue, entryValue, shadowedValue]) {
      assert.ok(probe.initial.known.includes(value));
      assert.ok(probe.initial.registeredOnly.includes(value));
      assert.ok((await liveProbe(worker)).known.includes(value));
    }
    assert.equal(probe.initial.registeredOnly.includes(undeclaredValue), false);
    assert.deepEqual(new Set(probe.initial.registeredOnly), new Set(worker.project.secretValues));
  },
  // RED: the SERVER's native core registry and protected-content mask lack this token on the base.
  // Worker absence and shutdown removal are GUARD subassertions; no isolation leak is invented.
  "RE1 worker-host registration RED": async () => {
    const { worker, token, server } = await workerServer();
    assert.ok(core.knownSecretValuesNow({}).includes(token));
    const masked = core.maskModelRequestForProvider(request([{ role: "system", content: `server ${token} end` }]));
    assert.equal(masked.messages[0].content, "server [redacted] end");
    assertIsolation(await liveProbe(worker), token);
    await server.close();
    await server.close(); // The lifecycle and unregister are idempotent.
    assert.equal(core.knownSecretValuesNow({}).includes(token), false);
  },
  // GUARD: in-process entry loading is supported and must NEVER make the server token core-readable.
  "RE1 in-process project GUARD": async () => {
    const fixture = projectFixture();
    const loaded = await loadStudioProject(discoverStudioProject(fixture.root));
    assert.equal(loaded.project.entries[0].loadError, undefined);
    const token = fakeStudioToken();
    await startServer({ project: loaded.project, token });
    const probe = loaded.modules.get("probe").probe();
    assert.equal(probe.pid, process.pid);
    assert.equal(probe.env.KI09_MANIFEST_VALUE, manifestValue);
    assert.equal(probe.approveToolType, "function");
    assert.equal(probe.known.includes(token), false);
    assert.equal(core.knownSecretValuesNow({}).includes(token), false);
    assert.equal(core.maskModelRequestForProvider(request([{ role: "system", content: token }])).messages[0].content, token);
  },
  // GUARD: the fixture alternative is in-process too, not merely the project alternative.
  "RE1 in-process fixture GUARD": async () => {
    const fixture = projectFixture();
    const loaded = await loadStudioProject(discoverStudioProject(fixture.root));
    assert.equal(loaded.project.entries[0].loadError, undefined);
    const token = fakeStudioToken();
    await startServer({ fixture: loaded.project.entries[0].body.fixture, token });
    const probe = loaded.modules.get("probe").probe();
    assert.equal(probe.pid, process.pid);
    assert.equal(probe.known.includes(token), false);
    assert.equal(core.knownSecretValuesNow({}).includes(token), false);
  },
  // GUARD: the base has no source to leak. On fix, invalid port rejects *after* source registration;
  // -1 never binds a listener. The separate live-server RED proves registration actually happened.
  "RE1 startup cleanup GUARD": async () => {
    const worker = await startWorker(projectFixture());
    const token = fakeStudioToken();
    await assert.rejects(startStudioServer({ dev: worker, store: new core.InMemoryWorkflowRunStore(), host: "127.0.0.1", port: -1, token }));
    assert.equal(core.knownSecretValuesNow({}).includes(token), false);
    assertIsolation(await liveProbe(worker), token);
  },
  // RED: on the base only the active sensitive-name env is known; replaced/forgotten values disappear.
  "G1 session history RED": async () => {
    const worker = await startWorker(projectFixture());
    const keys = new StudioSessionKeys({ apply: (values) => worker.applySessionEnv(values) });
    await startServer({ dev: worker, token: fakeStudioToken(), sessionKeys: keys });
    const provider = studioProvider("openai");
    assert.ok(provider);
    const first = fake("SESSION_FIRST");
    const second = fake("SESSION_SECOND");
    await keys.give(provider, first);
    assert.equal((await liveProbe(worker)).env.OPENAI_API_KEY, first);
    await keys.give(provider, second);
    assert.equal((await liveProbe(worker)).env.OPENAI_API_KEY, second);
    await keys.forget(provider);
    const probe = await liveProbe(worker);
    assert.equal(probe.env.OPENAI_API_KEY, undefined);
    assert.deepEqual(new Set(probe.registeredOnly), new Set([...worker.project.secretValues, ...keys.secretValues()]));
    assert.ok(probe.known.includes(first));
    assert.ok(probe.known.includes(second));
  },
  // RED: registering only after load is too late for top-level entry calls on a replacement worker.
  "G1 pre-import session replay RED": async () => {
    const fixture = projectFixture();
    const worker = await startWorker(fixture);
    const keys = new StudioSessionKeys({ apply: (values) => worker.applySessionEnv(values) });
    const provider = studioProvider("openai");
    assert.ok(provider);
    const value = fake("SESSION_RELOAD");
    await keys.give(provider, value);
    await worker.reload(["entry.mjs"]);
    const probe = JSON.parse(readFileSync(fixture.report, "utf8"));
    assert.equal(probe.initial.env.OPENAI_API_KEY, value);
    assert.ok(probe.initial.registeredOnly.includes(value));
    await keys.forget(provider);
  },
  // REDs: no G1 source on base; the arbitrary-name manifest value reaches both real request bodies raw.
  "RG1 system wire RED": () => wireCase("system"),
  "RG1 composed user wire RED": () => wireCase("composed"),
  // GUARD: owner policy deliberately preserves genuine user text, even with the G1 source on the fix.
  "RG1 genuine user wire GUARD": () => wireCase("genuine"),
  // RED on e-base2: its fresh worker retains only the current manifest/env, not this history.
  "H2 session rotate forget reload wire RED": () => historyWireCase("session-reload"),
  "H2 manifest rotation reload wire RED": () => historyWireCase("manifest-reload"),
  "H2 crash restart history wire RED": () => historyWireCase("crash"),
  "S1 pending call shutdown continuation wire RED": () => shutdownWireCase()
};
assert.ok(Object.hasOwn(cases, name), "Unknown native test case");
test(name, { timeout: 30_000 }, cases[name]);

// CS-E-R2-001: the first REAL request is held by the listener while host.close() runs.
// Its completion resumes entry code that makes a second REAL request after the shutdown reply.
// Holding only the parent's disconnect widens the real reply -> disconnect scheduling window;
// no loader, registry, provider, serializer, fetch, IPC reply or worker shutdown handler is mocked.
// B2 rejects the late tryCall success at actual IPC send. Provider completion and masking
// are proved separately from that required STALE_GENERATION refusal, never by disabling it.
async function shutdownWireCase() {
  const captures = [];
  let firstResponse;
  let firstArrived;
  const firstRequest = new Promise((resolve) => { firstArrived = resolve; });
  let shutdownReply = false;
  let disconnectRequested = false;
  let listenerFailed = false;
  const answer = (response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ model: "ki09-fixture-model", choices: [
      { index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }
    ] }));
  };
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      captures.push({ method: req.method, url: req.url, bytes: Buffer.concat(chunks), shutdownReply, disconnectRequested });
      if (captures.length === 1) { firstResponse = res; firstArrived(); }
      else answer(res);
    } catch {
      listenerFailed = true;
      res.destroy();
    }
  });
  cleanups.push(() => new Promise((resolve, reject) => {
    server.closeAllConnections();
    server.close((error) => error && error.code !== "ERR_SERVER_NOT_RUNNING" ? reject(error) : resolve());
  }));
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const address = server.address();
  assert.ok(address && typeof address !== "string" && address.address === "127.0.0.1");
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  const control = fake("UNREGISTERED_SHUTDOWN_CONTROL");
  const fixture = projectFixture();
  const completedWire = path.join(fixture.root, "shutdown-completed.json");
  // Replace only this case's generated entry, not the shared fixture's existing cases.
  writeFileSync(path.join(fixture.root, "entry.mjs"), `
import * as core from ${JSON.stringify(coreUrl)};
import { writeFileSync } from "node:fs";
const provider = new core.ChatCompletionsCompatibleProvider({
  id: "ki09-probe", model: "ki09-fixture-model", baseUrl: ${JSON.stringify(baseUrl)}, timeoutMs: 10000, totalTimeoutMs: 15000
});
const before = [];
const sequence = {
  id: "ki09-probe", supports: ["text"],
  async generate() {
    for (const phase of ["before", "after"]) {
      const raw = process.env.KI09_MANIFEST_VALUE;
      const control = ${JSON.stringify(control)};
      const content = "shutdown " + phase + " " + raw + " | " + control + " end";
      before.push({ phase, content, controlRegistered: core.knownSecretValuesNow({}).includes(control) });
      writeFileSync(${JSON.stringify(fixture.beforeWire)}, JSON.stringify(before));
      await provider.generate({ agent: ${JSON.stringify(agent)}, messages: [{ role: "system", content }], tools: [], modalities: ["text"] });
    }
    // Reached only after BOTH real provider promises resolved. No secret or IPC reply is recorded.
    writeFileSync(${JSON.stringify(completedWire)}, JSON.stringify({ phases: before.map((item) => item.phase) }));
    return { content: "DONE" };
  }
};
export const workflow = ${JSON.stringify(workflow)};
export function app() {
  return {
    providers: new Map([[sequence.id, sequence]]),
    async runWorkflow() { throw new Error("This fixture uses Try this call"); },
    async resumeWorkflow() { throw new Error("This fixture uses Try this call"); }
  };
}
`);
  const worker = await startWorker(fixture);
  // Test-local scheduler on the owned ChildProcess only. host.ts:328-336 still sends the real
  // shutdown and waits for its reply; worker-main's real exit-on-disconnect remains installed.
  const current = Reflect.get(worker, "current");
  assert.ok(current && current.child && current.child.pid === worker.info().pid, "The scheduler must own this worker");
  const child = current.child;
  const send = child.send;
  const disconnect = child.disconnect;
  let shutdownId;
  let pendingCallId;
  let pendingCallReply;
  let requested;
  const disconnectRequest = new Promise((resolve) => { requested = resolve; });
  const observeReply = (frame) => {
    if (pendingCallId !== undefined && frame?.p === "omega-studio-ipc/1" && frame.id === pendingCallId &&
        (frame.t === "ok" || frame.t === "err")) {
      pendingCallReply = { type: frame.t, name: frame.e?.name ?? null, code: frame.e?.code ?? null };
    }
    if (shutdownId !== undefined && frame?.p === "omega-studio-ipc/1" && frame.t === "ok" && frame.id === shutdownId) {
      shutdownReply = Array.isArray(frame.d?.errors) && frame.d.errors.length === 0;
    }
  };
  child.on("message", observeReply);
  child.send = function (frame, ...args) {
    if (frame?.p === "omega-studio-ipc/1" && frame.t === "call" && frame.m === "tryCall") pendingCallId = frame.id;
    if (frame?.p === "omega-studio-ipc/1" && frame.t === "call" && frame.m === "shutdown") shutdownId = frame.id;
    return Reflect.apply(send, this, [frame, ...args]);
  };
  child.disconnect = function () { disconnectRequested = true; requested(); };
  let settled = false;
  let closing;
  let closeFailed = false;
  const pending = worker.project.entries[0].body.fixture.app.tryModelCall({
    entryId: "probe", model: "ki09-probe", agent, messages: [{ role: "user", content: "Run shutdown sequence" }], tools: [], timeoutMs: 15000
  }).then((reply) => { settled = true; return reply; }, () => { settled = true; return { ok: false }; });
  try {
    await shutdownDeadline(firstRequest);
    assert.equal(captures.length, 1, "The first real provider request must already be on the wire");
    assert.equal(settled, false, "The real provider response is still pending when close begins");
    assert.equal(captures[0].shutdownReply, false);
    closing = worker.close().catch(() => { closeFailed = true; });
    await shutdownDeadline(disconnectRequest);
    assert.equal(shutdownReply, true, "Require the matching real shutdown reply, never the host timeout fallback");
    assert.equal(settled, false, "Shutdown must not have completed the entry's pending call");
    // Only now can the first real call finish and entry code build the post-shutdown request.
    answer(firstResponse);
    firstResponse = undefined;
    const reply = await shutdownDeadline(pending);
    // The generation is terminal: B2 must refuse publication even after the entry's providers complete.
    // A timeout, a transport failure or a provider error cannot satisfy the raw IPC + completion checks.
    assert.equal(reply.ok, false, "No late tryCall success may escape after shutdown");
    assert.equal(typeof pendingCallId, "number");
    assert.deepEqual(pendingCallReply, { type: "err", name: "StudioBoundaryRefusal", code: "STALE_GENERATION" });
    assert.deepEqual(JSON.parse(readFileSync(completedWire, "utf8")), { phases: ["before", "after"] },
      "Both real provider calls must complete, not refuse or time out");
    assert.equal(listenerFailed, false);
    assert.equal(captures.length, 2, "A missing second request is setup failure, not masking evidence");
    assert.equal(captures[1].shutdownReply && captures[1].disconnectRequested, true,
      "The RED bytes must be captured after the real shutdown acknowledgement");
    const before = JSON.parse(readFileSync(fixture.beforeWire, "utf8"));
    assert.equal(before.length, 2);
    // Positive controls run BEFORE the negative wire assertion on the unfixed tree.
    for (const [index, capture] of captures.entries()) {
      const phase = index === 0 ? "before" : "after";
      assert.equal(before[index].phase, phase);
      assert.equal(before[index].content === `shutdown ${phase} ${manifestValue} | ${control} end`, true,
        "The manifest value must reach both real calls before masking");
      assert.equal(before[index].controlRegistered, false);
      assert.equal(capture.method, "POST");
      assert.equal(capture.url, "/v1/chat/completions");
      assert.equal(capture.bytes.includes(Buffer.from(control)), true, "Unregistered non-key-shaped text passes unchanged");
    }
    for (const [index, capture] of captures.entries()) {
      const phase = index === 0 ? "before" : "after";
      assert.equal(capture.bytes.includes(Buffer.from(manifestValue)), false,
        "Manifest text must remain masked through the shutdown continuation");
      assert.equal(capture.bytes.includes(Buffer.from("[redacted]")), true);
      const body = JSON.parse(capture.bytes.toString("utf8"));
      assert.equal(body.model, "ki09-fixture-model");
      assert.equal(body.messages.length, 1);
      assert.equal(body.messages[0].role, "system");
      assert.equal(body.messages[0].content === `shutdown ${phase} [redacted] | ${control} end`, true);
    }
  } finally {
    child.send = send;
    child.disconnect = disconnect;
    child.off("message", observeReply);
    if (firstResponse !== undefined) { answer(firstResponse); firstResponse = undefined; }
    if (closing !== undefined) {
      if (child.connected) Reflect.apply(disconnect, child, []);
      await closing;
    }
  }
  assert.equal(closeFailed, false, "The owned host must close normally");
}

async function shutdownDeadline(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Shutdown wire fixture did not reach its next phase")), 8000);
    })]);
  } finally { clearTimeout(timer); }
}
