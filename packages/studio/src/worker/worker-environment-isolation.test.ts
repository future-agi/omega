import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { spawnChild } from "../../e2e/run-child.js";

// KI-09 U2 W3. These are controlled FAKE platform-owned parent values, not
// evidence about any deployed user's environment. FI/Vertex/gateway/session
// values are USER under the current ruling, unlike the superseded U2 probe.
const MANAGED = ["OMEGA_MANAGED_BEARER", "OMEGA_MANAGED_ACCOUNT_BEARER", "OMEGA_MANAGED_KI09_FAKE"] as const;
// Windows environment names are case-insensitive. Planted in their own cases so a Windows parent never merges
// them with the upper-case set above.
const MANAGED_MIXED_CASE = ["Omega_Managed_Bearer", "omega_managed_account_bearer", "oMeGa_MaNaGeD_KI09_FAKE"] as const;
const CONTEXT = "KI09_FAKE_USER_CONTEXT";
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

interface Snapshot {
  readonly env: Readonly<Record<string, string>>;
  readonly knownSecretValues: readonly string[];
}
interface Observation {
  readonly phase: string;
  readonly generation: number;
  readonly pid: number;
  readonly atImport: Snapshot;
  readonly atRun: Snapshot;
  readonly contextControl: boolean;
  readonly approvalHook: boolean;
}
interface ProbeReport {
  readonly parentPid: number;
  readonly parentEnv: Readonly<Record<string, string>>;
  readonly parentUnchanged: boolean;
  readonly explicitUnchanged: boolean;
  readonly observations: readonly Observation[];
  readonly prototypeManaged: Readonly<Record<string, string>>;
}

// The import below is prepended with the URL of core's actual built public
// entry. The user module contains no copy of the expected managed fixture bytes.
// Observations cross the real run IPC reply, not the browser response redactor.
const ENTRY = String.raw`
// Core's default name heuristic does not classify "bearer" or "fake". Exercise
// its actual source registry too, so the U2d assertion is RED on the base rather
// than vacuously absent. The source captures only bytes this worker received;
// no expected fixture value is embedded or passed in from the test assertion.
const managedAtImport = Object.entries(process.env)
  .filter(([name]) => name.toUpperCase().startsWith("OMEGA_MANAGED_"))
  .map(([, value]) => value);
registerKnownSecretValuesSource(() => managedAtImport);
function snapshot() {
  return { env: { ...process.env }, knownSecretValues: knownSecretValuesNow() };
}
const atImport = snapshot();
export const workflow = {
  id: "environment-probe", name: "Worker environment probe",
  nodes: [{ id: "input", kind: "input" }], edges: []
};
export function app(studio) {
  const run = async (_workflow, input) => ({
    id: "environment-probe-run", workflowId: workflow.id, status: "completed",
    output: {
      pid: process.pid, atImport, atRun: snapshot(),
      contextControl: input.userControl === "KI09_FAKE_USER_CONTEXT",
      approvalHook: typeof studio.approveTool === "function"
    },
    steps: [], checkpoints: []
  });
  return { runWorkflow: run, resumeWorkflow: run };
}
`;

// A separate real spawning parent, with only the synthetic environment supplied
// below. No mocked fork, worker entry, project loader, secret reader or executor.
const PARENT = String.raw`
const [hostUrl, root, mode] = process.argv.slice(2);
async function main() {
  const { StudioWorkerHost } = await import(hostUrl);
  const protoName = "OMEGA_MANAGED_KI09_PROTO";
  const previous = Object.getOwnPropertyDescriptor(Object.prototype, protoName);
  const prototypeManaged = {};
  if (mode === "prototype") {
    const value = process.env[protoName];
    if (typeof value !== "string") throw new Error("Prototype fixture was not supplied.");
    delete process.env[protoName];
    Object.defineProperty(Object.prototype, protoName, { value, enumerable: true, configurable: true });
    Object.defineProperty(prototypeManaged, protoName, { value, enumerable: true });
  }
  const parentEnv = { ...process.env };
  const before = JSON.stringify(parentEnv);
  const explicitEnv = Object.freeze({ ...parentEnv, KI09_EXPLICIT_ONLY: "KI09_FAKE_EXPLICIT" });
  const explicitBefore = JSON.stringify(explicitEnv);
  let host;
  try {
    host = await StudioWorkerHost.start({
      target: { kind: "project", path: root }, root, reload: "restart",
      typescript: { loader: "none", execArgv: [] },
      ...(mode !== "ambient" ? { env: explicitEnv } : {})
    });
    const observations = [];
    async function observe(phase) {
      const entry = host.project.entries.find((item) => item.id === "probe");
      const fixture = entry?.body?.fixture;
      if (entry?.loadError !== undefined || fixture?.app === undefined) throw new Error("Worker environment entry did not load.");
      const result = await fixture.app.runWorkflow(fixture.workflow,
        { userControl: "KI09_FAKE_USER_CONTEXT" },
        { sessionId: "ki09-user-session", userId: "ki09-user", workspaceId: "ki09-workspace" });
      if (result.status !== "completed") throw new Error("Worker environment entry did not finish.");
      observations.push({ ...result.output, phase, generation: host.info().generation });
    }
    await observe("initial");
    // Exercise the unchanged USER session update, reload overlay and forget paths.
    await host.applySessionEnv({ OPENAI_API_KEY: process.env.KI09_USER_SESSION_VALUE });
    await observe("given");
    await host.reload(["entry.mjs"]);
    await observe("reloaded");
    await host.applySessionEnv({ OPENAI_API_KEY: null });
    await observe("forgotten");
    return {
      parentPid: process.pid, parentEnv, observations, prototypeManaged,
      parentUnchanged: JSON.stringify(process.env) === before,
      explicitUnchanged: JSON.stringify(explicitEnv) === explicitBefore
    };
  } finally {
    try { if (host !== undefined) await host.close(); }
    finally {
      if (mode === "prototype") {
        if (previous === undefined) Reflect.deleteProperty(Object.prototype, protoName);
        else Object.defineProperty(Object.prototype, protoName, previous);
      }
    }
  }
}
main().then((report) => { process.stdout.write(JSON.stringify(report)); }, () => {
  // Never expose the rejected input, a provider body, an assertion or key bytes.
  process.stderr.write("Worker environment probe failed.\n");
  process.exitCode = 1;
});
`;

async function probe(mode: "ambient" | "explicit" | "prototype", managed: Readonly<Record<string, string>>) {
  const root = await mkdtemp(path.join(tmpdir(), "omega-studio-worker-env-"));
  roots.push(root);
  const project = path.join(root, "project");
  const harness = path.join(root, "parent.mjs");
  await mkdir(project);
  const userValue = `KI09_FAKE_USER_MANIFEST_${randomUUID()}`;
  const fiValue = `KI09_FAKE_USER_FI_${randomUUID()}`;
  const sessionValue = `KI09_FAKE_USER_SESSION_${randomUUID()}`;
  await writeFile(path.join(project, "omega.studio.json"), JSON.stringify({
    env: { KI09_USER_MANIFEST_VALUE: userValue },
    entries: [{ id: "probe", kind: "workflow", module: "./entry.mjs", export: "workflow" }]
  }));
  const coreUrl = new URL("../../../core/dist/index.js", import.meta.url).href;
  await writeFile(path.join(project, "entry.mjs"), `import { knownSecretValuesNow, registerKnownSecretValuesSource } from ${JSON.stringify(coreUrl)};\n${ENTRY}`);
  await writeFile(harness, PARENT);
  // Do not spread the test runner's environment: no CI credentials, Node preloads,
  // provider endpoints, credential-file handles or login state may enter the probe.
  // No service is started and the entry never performs any provider/network call.
  const result = await spawnChild(process.execPath, [harness, new URL("../../dist/worker/host.js", import.meta.url).href, project, mode], {
    cwd: root,
    env: {
      HOME: root, USERPROFILE: root, OMEGA_HOME: root, TMPDIR: root,
      OMEGA_FI_TRACING: "off", OMEGA_TRACE_EXPORT_MODE: "off",
      FI_API_KEY: fiValue, KI09_USER_SESSION_VALUE: sessionValue, ...managed
    },
    encoding: "utf8", timeout: 30_000, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024
  });
  // Normal/error paths close the host. If the bounded parent is killed, the real
  // worker exits on IPC disconnect (worker-main.ts); no pattern-based cleanup.
  expect(result.error === undefined, "the real parent must launch and finish within its bound").toBe(true);
  expect(result.status, "build the exact Studio/core tree before running this regression").toBe(0);
  let report: ProbeReport;
  try { report = JSON.parse(result.stdout) as ProbeReport; }
  catch { throw new Error("Worker environment probe returned no valid JSON report."); }
  return { report, userValue, fiValue, sessionValue, mode };
}

function positiveControls(probed: Awaited<ReturnType<typeof probe>>, managed: Readonly<Record<string, string>>): void {
  const { report, userValue, fiValue, sessionValue } = probed;
  expect(report.observations.map((item) => item.phase)).toEqual(["initial", "given", "reloaded", "forgotten"]);
  expect(report.observations.map((item) => item.generation)).toEqual([1, 1, 2, 2]);
  expect(new Set(report.observations.map((item) => item.pid)).size).toBe(2);
  expect(report.parentUnchanged && report.explicitUnchanged).toBe(true);
  for (const [name, value] of Object.entries(managed)) {
    const planted = probed.mode === "prototype" ? report.prototypeManaged[name] : report.parentEnv[name];
    expect(planted === value, "managed fixture must actually be planted in the spawning parent").toBe(true);
    if (probed.mode === "prototype") expect(Object.hasOwn(report.parentEnv, name)).toBe(false);
  }
  for (const observation of report.observations) {
    expect(Number.isInteger(observation.pid) && observation.pid !== report.parentPid).toBe(true);
    expect(observation.contextControl && observation.approvalHook, "the real entry must run through Studio").toBe(true);
    for (const snapshot of [observation.atImport, observation.atRun]) {
      expect(snapshot.env.KI09_USER_MANIFEST_VALUE === userValue, "USER manifest env must survive").toBe(true);
      expect(snapshot.env.FI_API_KEY === fiValue, "USER FI_API_KEY must survive").toBe(true);
      const explicitOnly = probed.mode !== "ambient" ? "KI09_FAKE_EXPLICIT" : undefined;
      expect(snapshot.env.KI09_EXPLICIT_ONLY === explicitOnly, "options.env must be used rather than ignored").toBe(true);
      // An empty/stubbed/sanitized knownSecretValuesNow result cannot pass U2d.
      expect(snapshot.knownSecretValues.includes(fiValue), "the actual core secret reader must see the USER control").toBe(true);
    }
    const importedSession = observation.generation === 2 ? sessionValue : undefined;
    const runningSession = observation.phase === "given" || observation.phase === "reloaded" ? sessionValue : undefined;
    expect(observation.atImport.env.OPENAI_API_KEY === importedSession, "USER session import semantics must survive reload").toBe(true);
    expect(observation.atRun.env.OPENAI_API_KEY === runningSession, "USER session give/forget semantics must survive").toBe(true);
  }
}

function absenceBySlot(report: ProbeReport, fixtures: Readonly<Record<string, string>>) {
  const raw = JSON.stringify(report.observations);
  return Object.fromEntries(Object.entries(fixtures).map(([name, value]) => [name, {
    importEnv: report.observations.every((item) => !Object.hasOwn(item.atImport.env, name)),
    runEnv: report.observations.every((item) => !Object.hasOwn(item.atRun.env, name)),
    importKnownSecrets: report.observations.every((item) => !item.atImport.knownSecretValues.includes(value)),
    runKnownSecrets: report.observations.every((item) => !item.atRun.knownSecretValues.includes(value)),
    everyReplyChannel: !raw.includes(value)
  }]));
}

describe("real Studio worker managed environment isolation (KI-09 U2 W3)", () => {
  it("GUARD: USER manifest, FI key and session give/reload/forget survive in real workers", async () => {
    positiveControls(await probe("ambient", {}), {});
  }, 45_000);

  it("RED: Object.prototype managed slot never reaches real import, run or reload", async () => {
    const fixtures = { OMEGA_MANAGED_KI09_PROTO: `KI09_FAKE_PLATFORM_PROTO_${randomUUID()}` };
    const probed = await probe("prototype", fixtures);
    positiveControls(probed, fixtures);
    expect(absenceBySlot(probed.report, fixtures)).toEqual({ OMEGA_MANAGED_KI09_PROTO: {
      importEnv: true, runEnv: true, importKnownSecrets: true, runKnownSecrets: true, everyReplyChannel: true
    } });
  }, 45_000);

  it.each([
    ["ambient", MANAGED], ["explicit", MANAGED], ["ambient", MANAGED_MIXED_CASE], ["explicit", MANAGED_MIXED_CASE]
  ] as const)("RED: %s parent managed slots (%s) never reach import, run or core known secrets across reload", async (mode, names) => {
    const fixtures = Object.fromEntries(names.map((name) => [name, `KI09_FAKE_PLATFORM_${name}_${randomUUID()}`]));
    const probed = await probe(mode, fixtures);
    // Missing/stale dist, startup/import/run failure or a failed positive control
    // is infrastructure failure, not evidence that the isolation oracle was RED.
    positiveControls(probed, fixtures);
    expect(absenceBySlot(probed.report, fixtures)).toEqual(Object.fromEntries(names.map((name) => [name, {
      importEnv: true, runEnv: true, importKnownSecrets: true, runKnownSecrets: true, everyReplyChannel: true
    }])));
  }, 45_000);
});
