// C-DIRECT-RUNTIME-FILE (D2 directRuntimeFile; part-c controls/10 fixture/asserts/OFF) plus the forged-port
// negative for B2-C-INFOFLOW-001. Direct imports of the executable runtime modules cannot evade refusal with a
// fabricated capability, handoff, ticket or port: every factory refuses BEFORE reading or invoking anything the
// caller supplied (no Proxy trap fires). In the protected worker the emitted public loader/helper files refuse an
// in-root, location-admissible victim; OFF runs the identical victim through the same emitted file in plain Node.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { importAdmittedModule, importProjectDependencyWithAuthority } from "../module-scope.js";
import { createGuardedChannel } from "./guarded-channel.js";
import { createLifecycle } from "./lifecycle.js";
import { encodeBootstrapArgument } from "./policy.js";
import { lifecycleFor, openBootstrapSeam, protectedImportsFor, protectedWorkerProcess } from "./private-runtime-bridge.js";
import { createProtectedImports } from "./protected-imports.js";
import { spawnChild } from "../../e2e/run-child.js";

const DIST = fileURLToPath(new URL("../../dist", import.meta.url));
const REPO = realpathSync.native(fileURLToPath(new URL("../../../../", import.meta.url)));
const scratches: string[] = [];
afterEach(() => { for (const dir of scratches.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function scratch(): string {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "caller-guard-direct-")));
  scratches.push(dir);
  return dir;
}
/** A forged object that records every trap: any read, probe or call of caller-supplied authority is visible. */
function forged(traps: string[], name: string): object {
  return new Proxy(function forgedPort() { /* never called */ }, {
    get: (_target, key) => { traps.push(`${name}.get:${String(key)}`); return undefined; },
    getOwnPropertyDescriptor: (_target, key) => { traps.push(`${name}.descriptor:${String(key)}`); return undefined; },
    has: (_target, key) => { traps.push(`${name}.has:${String(key)}`); return false; },
    ownKeys: () => { traps.push(`${name}.ownKeys`); return ["prototype"]; },
    getPrototypeOf: () => { traps.push(`${name}.prototype`); return null; },
    apply: () => { traps.push(`${name}.apply`); return undefined; }
  });
}
function codeOf(action: () => unknown): string | undefined {
  try { action(); return undefined; } catch (error) { return (error as { code?: string }).code; }
}
async function asyncCodeOf(pending: () => Promise<unknown>): Promise<string | undefined> {
  try { await pending(); return undefined; } catch (error) { return (error as { code?: string }).code; }
}

describe("forged-port negative: direct imports outside a bootstrapped worker refuse before any callback", () => {
  it("this test process is not a protected worker", () => {
    expect(protectedWorkerProcess()).toBe(false);
  });

  it("every capability-gated factory refuses a forged capability, handoff or port with NO_WORKER_AUTHORITY and zero traps", async () => {
    const traps: string[] = [];
    const capability = forged(traps, "capability");
    expect(codeOf(() => openBootstrapSeam(forged(traps, "handoff") as never))).toBe("NO_WORKER_AUTHORITY");
    expect(codeOf(() => lifecycleFor(capability as never))).toBe("NO_WORKER_AUTHORITY");
    expect(codeOf(() => protectedImportsFor(capability as never))).toBe("NO_WORKER_AUTHORITY");
    expect(codeOf(() => createLifecycle(capability as never))).toBe("NO_WORKER_AUTHORITY");
    expect(codeOf(() => createProtectedImports(capability as never))).toBe("NO_WORKER_AUTHORITY");
    expect(codeOf(() => createGuardedChannel(capability as never, forged(traps, "channel") as never))).toBe("NO_WORKER_AUTHORITY");
    expect(await asyncCodeOf(() => importAdmittedModule(capability as never, "file:///never-imported.mjs"))).toBe("NO_WORKER_AUTHORITY");
    expect(await asyncCodeOf(() => importProjectDependencyWithAuthority(capability as never, "file:///never-imported.mjs"))).toBe("NO_WORKER_AUTHORITY");
    const runtime = await import("../worker/worker-runtime.js");
    expect(await asyncCodeOf(() => runtime.startWorkerRuntime(forged(traps, "runtime-handoff") as never))).toBe("NO_WORKER_AUTHORITY");
    expect(traps).toEqual([]);
  });

  it("a plain-object handoff with a fabricated capability is refused too (no marker, no seam)", () => {
    const handoff = Object.freeze({ capability: Object.freeze(Object.create(null)), packet: {}, broker: {}, hookProfile: "freeze" });
    expect(codeOf(() => openBootstrapSeam(handoff as never))).toBe("NO_WORKER_AUTHORITY");
  });
});

// ---- actual built worker: emitted runtime files inside the protected worker ---------------------------------
const PARENT = String.raw`
import { pathToFileURL } from "node:url";
const [distRoot, element, projectRoot] = process.argv.slice(2);
const scope = await import(pathToFileURL(distRoot + "/module-scope.js").href);
const { StudioIpc } = await import(pathToFileURL(distRoot + "/worker/ipc.js").href);
const workerMain = distRoot + "/worker/worker-main.js";
const child = scope.forkOwnScript(pathToFileURL(workerMain).href, workerMain, [element],
  { execArgv: [], env: process.env, stdio: ["ignore", "pipe", "pipe", "ipc"], serialization: "json" });
let stderr = "";
child.stderr.on("data", (chunk) => { stderr = (stderr + chunk.toString("utf8")).slice(-4000); });
child.stdout.on("data", () => undefined);
const ipc = new StudioIpc(child);
ipc.handle("secrets", () => null);
const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
const ready = new Promise((resolve) => ipc.onNotice("ready", () => resolve("ready")));
const timer = (ms, value) => new Promise((resolve) => setTimeout(() => resolve(value), ms).unref());
const result = { ready: false, load: null, exit: null, stderr: "" };
if (await Promise.race([ready, exited.then(() => "exit"), timer(30000, "timeout")]) === "ready") {
  result.ready = true;
  try {
    await ipc.call("load", { target: { kind: "project", path: projectRoot }, typescript: "none",
      startup: { execArgv: [], nodeOptions: "", preserveSymlinks: "", preserveSymlinksMain: "" } });
    result.load = { ok: true };
  } catch (error) { result.load = { ok: false, code: typeof error?.code === "string" ? error.code : null }; }
  try { await ipc.call("shutdown", {}); } catch { /* reported by exit */ }
  ipc.close(new Error("harness done"));
  if (child.connected) child.disconnect();
}
result.exit = await Promise.race([exited, timer(30000, null)]);
if (result.exit === null) { child.kill("SIGKILL"); result.exit = await exited; }
result.stderr = stderr;
process.stdout.write(JSON.stringify(result));
`;
const CALLS = String.raw`
const outcomes = {};
async function attempt(name, action) {
  try { await action(); outcomes[name] = "accepted"; } catch (error) { outcomes[name] = error?.code ?? "error"; }
}
const capability = Object.freeze(Object.create(null));
await attempt("importUserModule", () => scope.importUserModule(VICTIM, ROOT));
await attempt("importAdmittedModule", () => scope.importAdmittedModule(capability, VICTIM));
await attempt("importProjectDependency", () => scope.importProjectDependency(VICTIM));
await attempt("importProjectDependencyWithAuthority", () => scope.importProjectDependencyWithAuthority(capability, VICTIM));
await attempt("lifecycleFor", () => bridge.lifecycleFor(capability));
await attempt("protectedImportsFor", () => bridge.protectedImportsFor(capability));
await attempt("openBootstrapSeam", () => bridge.openBootstrapSeam(Object.freeze({ capability, packet: {}, broker: {}, hookProfile: "freeze" })));
await attempt("startWorkerRuntime", () => runtime.startWorkerRuntime(Object.freeze({ capability, packet: {}, broker: {}, hookProfile: "freeze" })));
`;

describe("C-DIRECT-RUNTIME-FILE emitted public loader/helper files in the protected worker", () => {
  it("refuse an in-root victim and every fabricated private authority; the protected worker still loads its admitted entry", async () => {
    if (!existsSync(path.join(DIST, "worker", "worker-main.js"))) throw new Error("SETUP_FAILURE: build @omega/studio (dist) for this exact tree first");
    const dir = scratch();
    const root = path.join(dir, "project");
    mkdirSync(root);
    const marker = path.join(dir, "victim.marker");
    const reportFile = path.join(dir, "report.jsonl");
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "caller-guard-direct-fixture", private: true, type: "module" }));
    writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ name: "Direct", entries: [{ id: "probe", kind: "workflow", module: "./entry.mjs", export: "workflow" }] }));
    writeFileSync(path.join(root, "victim.mjs"), `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "evaluated");\nexport const marker = "victim";\n`);
    const projectRoot = realpathSync.native(root);
    const victimUrl = pathToFileURL(path.join(projectRoot, "victim.mjs")).href;
    const urls = {
      scope: pathToFileURL(path.join(DIST, "module-scope.js")).href,
      bridge: pathToFileURL(path.join(DIST, "boundary", "private-runtime-bridge.js")).href,
      runtime: pathToFileURL(path.join(DIST, "worker", "worker-runtime.js")).href
    };
    writeFileSync(path.join(root, "entry.mjs"), `import { appendFileSync } from "node:fs";
const VICTIM = ${JSON.stringify(victimUrl)}; const ROOT = ${JSON.stringify(projectRoot)};
const scope = await import(${JSON.stringify(urls.scope)});
const bridge = await import(${JSON.stringify(urls.bridge)});
const runtime = await import(${JSON.stringify(urls.runtime)});
${CALLS}
appendFileSync(${JSON.stringify(reportFile)}, JSON.stringify({ case: "direct", outcomes }) + "\\n");
export const workflow = { id: "probe", name: "Probe", nodes: [{ id: "input", kind: "input" }], edges: [] };
`);
    const element = encodeBootstrapArgument({ schema: "omega-studio-bootstrap/v1", generation: 1, admittedRoots: [projectRoot, REPO],
      installedRuntimeDir: REPO, permittedStartupTokens: [], hookFreeze: true, inspect: false });
    const harness = path.join(dir, "parent-harness.mjs");
    writeFileSync(harness, PARENT);
    const result = await spawnChild(process.execPath, [harness, DIST, element, projectRoot], {
      cwd: projectRoot, encoding: "utf8", timeout: 90_000, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024,
      env: { PATH: process.env.PATH ?? "", HOME: dir, TMPDIR: dir, OMEGA_FI_TRACING: "off", OMEGA_TRACE_EXPORT_MODE: "off" }
    });
    expect(result.status, "build the exact Studio/core tree first").toBe(0);
    const run = JSON.parse(result.stdout) as { ready: boolean; load: { ok: boolean } | null; stderr: string };
    expect(run.ready).toBe(true);
    expect(run.load?.ok, run.stderr).toBe(true);
    const row = readFileSync(reportFile, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { case: string; outcomes: Record<string, string> })
      .find((item) => item.case === "direct");
    expect(row?.outcomes).toEqual({
      importUserModule: "NO_WORKER_AUTHORITY", importAdmittedModule: "NO_WORKER_AUTHORITY", importProjectDependency: "NO_WORKER_AUTHORITY",
      importProjectDependencyWithAuthority: "NO_WORKER_AUTHORITY", lifecycleFor: "NO_WORKER_AUTHORITY", protectedImportsFor: "NO_WORKER_AUTHORITY",
      openBootstrapSeam: "NO_WORKER_AUTHORITY", startWorkerRuntime: "NO_WORKER_AUTHORITY"
    });
    const expectNoVictim = (): void => { expect(existsSync(marker), "victim evaluated").toBe(false); };
    expectNoVictim();

    // OFF: the same emitted public file in plain Node (no bootstrap marker) evaluates the identical victim.
    const off = await spawnChild(process.execPath, ["--input-type=module", "-e",
      `const scope = await import(${JSON.stringify(urls.scope)}); await scope.importUserModule(${JSON.stringify(victimUrl)}, ${JSON.stringify(projectRoot)});`],
      { encoding: "utf8", timeout: 60_000, env: { PATH: process.env.PATH ?? "", HOME: dir } });
    expect(off.status).toBe(0);
    expect(expectNoVictim).toThrow();
  }, 180_000);
});
