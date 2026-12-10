// C-POLICY, C-POLICY-RUNTIME-WRITTEN-P, C-POLICY-OUTSIDE-N, C-POLICY-SYMLINK-N (ledger L01, TRANSPORT-PIN-r1).
// Unit cases bind the pure packet/location rules (policy.ts, byte-identical twin blocks of worker-main.ts).
// Actual-worker cases run the BUILT worker entry with one argv packet; build the exact tree first. A missing
// dist is a setup failure, never a pass. OFF controls import the identical victims in a plain Node process
// without the bootstrap broker and feed the SAME no-evaluation assertion, which must then fail.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { BOOTSTRAP_ARGUMENT_PREFIX, BOOTSTRAP_PACKET_SCHEMA, type BootstrapPacket } from "./contracts.js";
import {
  admitLocation, decodeBootstrapArgument, encodeBootstrapArgument, insideAdmittedRoot, isPermittedStartupToken, validateBootstrapPacketShape
} from "./policy.js";
import { spawnChild } from "../../e2e/run-child.js";

const FIXTURE = fileURLToPath(new URL("./fixtures/bootstrap-packet.v1.json", import.meta.url));
const DIST = fileURLToPath(new URL("../../dist", import.meta.url));
const REPO = realpathSync.native(fileURLToPath(new URL("../../../../", import.meta.url)));
const scratches: string[] = [];
afterEach(() => { for (const dir of scratches.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function scratch(): string {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "caller-guard-policy-")));
  scratches.push(dir);
  return dir;
}
function code(action: () => unknown): string | undefined {
  try { action(); return undefined; } catch (error) { return (error as { code?: string }).code; }
}
function fixturePacket(): BootstrapPacket {
  return JSON.parse(readFileSync(FIXTURE, "utf8")) as BootstrapPacket;
}
function raw(text: string): string {
  return BOOTSTRAP_ARGUMENT_PREFIX + Buffer.from(text, "utf8").toString("base64url");
}

describe("C-POLICY packet authority (pure rules; twin of the bootstrap)", () => {
  it("accepts the shared TRANSPORT-PIN fixture and round-trips its canonical argv element", () => {
    const fixture = fixturePacket();
    const packet = validateBootstrapPacketShape(fixture);
    expect(packet.schema).toBe(BOOTSTRAP_PACKET_SCHEMA);
    expect(Object.keys(packet)).toEqual(["schema", "generation", "admittedRoots", "installedRuntimeDir", "permittedStartupTokens", "hookFreeze", "inspect"]);
    const element = encodeBootstrapArgument(packet);
    expect(element.startsWith(BOOTSTRAP_ARGUMENT_PREFIX)).toBe(true);
    expect(decodeBootstrapArgument(element)).toEqual(packet);
  });

  it("refuses missing, truncated, duplicate, unknown, non-canonical and out-of-profile packets with POLICY_INVALID", () => {
    const base = fixturePacket();
    const text = JSON.stringify(base);
    const cases: Array<[string, string]> = [
      ["empty", BOOTSTRAP_ARGUMENT_PREFIX],
      ["wrong prefix", "--omega-studio-bootstrap-x=" + Buffer.from(text).toString("base64url")],
      ["not base64url", BOOTSTRAP_ARGUMENT_PREFIX + "%%%"],
      ["padded base64url", BOOTSTRAP_ARGUMENT_PREFIX + Buffer.from(text).toString("base64url") + "="],
      ["truncated", raw(text.slice(0, text.length - 3))],
      ["whitespace (non-canonical)", raw(JSON.stringify(base, null, 2))],
      ["duplicate field", raw(text.replace('"generation":1', '"generation":1,"generation":2'))],
      ["unknown field", raw(JSON.stringify({ ...base, extra: true }))],
      ["prototype key", raw(text.replace('{"schema"', '{"__proto__":{},"schema"'))],
      ["wrong schema", raw(JSON.stringify({ ...base, schema: "omega-studio-bootstrap/v2" }))],
      ["generation 0", raw(JSON.stringify({ ...base, generation: 0 }))],
      ["one root that is not the runtime", raw(JSON.stringify({ ...base, admittedRoots: base.admittedRoots.filter((root) => root !== base.installedRuntimeDir) }))],
      ["no root", raw(JSON.stringify({ ...base, admittedRoots: [] }))],
      ["three roots", raw(JSON.stringify({ ...base, admittedRoots: [...base.admittedRoots, "/opt/other"] }))],
      ["runtime not admitted", raw(JSON.stringify({ ...base, installedRuntimeDir: "/opt/elsewhere" }))],
      ["relative root", raw(JSON.stringify({ ...base, admittedRoots: ["relative/project", base.installedRuntimeDir] }))],
      ["unnormalized root", raw(JSON.stringify({ ...base, admittedRoots: ["/opt/omega-fixture/x/../project", base.installedRuntimeDir] }))],
      ["executable startup token", raw(JSON.stringify({ ...base, permittedStartupTokens: ["--import=./preload.mjs"] }))],
      ["hook freeze off", raw(JSON.stringify({ ...base, hookFreeze: false }))],
      ["oversize", BOOTSTRAP_ARGUMENT_PREFIX + "A".repeat(70_000)]
    ];
    for (const [name, element] of cases) expect(code(() => decodeBootstrapArgument(element)), name).toBe("POLICY_INVALID");
  });

  it("L06 grammar: only the named non-executable spellings are permitted tokens", () => {
    for (const token of ["--max-old-space-size=4096", "--max-semi-space-size=64", "--stack-size=2048", "--enable-source-maps", "--no-warnings",
      "--no-deprecation", "--trace-warnings", "--trace-uncaught", "--unhandled-rejections=strict", "--dns-result-order=ipv4first"]) {
      expect(isPermittedStartupToken(token), token).toBe(true);
    }
    for (const token of ["--require=x", "-r", "--import=x", "--loader=x", "--experimental-loader=x", "--eval=1", "-e", "--input-type=module",
      "--conditions=dev", "-C", "--experimental-vm-modules", "--max-old-space-size=", "--max-old-space-size=01", "--unhandled-rejections=maybe",
      "--inspect=127.0.0.1:9229", "--no-warnings ", ""]) {
      expect(isPermittedStartupToken(token), token).toBe(false);
    }
  });

  it("segment containment: sibling-prefix, parent and absolute escapes are outside", () => {
    expect(insideAdmittedRoot("/opt/p", "/opt/p/a.mjs")).toBe(true);
    expect(insideAdmittedRoot("/opt/p", "/opt/p")).toBe(true);
    expect(insideAdmittedRoot("/opt/p", "/opt/p-sibling/a.mjs")).toBe(false);
    expect(insideAdmittedRoot("/opt/p", "/opt/a.mjs")).toBe(false);
    expect(insideAdmittedRoot("/opt/p", "/opt/p/..dots/a.mjs")).toBe(true);
  });

  it("C-POLICY-RUNTIME-WRITTEN-P (pure): a file written into the project root at runtime is admitted by location", () => {
    const dir = scratch();
    const project = path.join(dir, "project");
    const runtime = path.join(dir, "runtime");
    mkdirSync(project); mkdirSync(runtime);
    const written = path.join(project, "written-now.mjs");
    writeFileSync(written, "export const marker = 1;\n");
    const location = admitLocation(pathToFileURL(written).href, { projectRoot: project, installedRuntimeRoot: runtime }, "project");
    expect(location).toEqual({ kind: "file", canonicalFinalPath: written, canonicalFileUrl: pathToFileURL(written).href, rootKind: "project" });
    // Before activation only the installed runtime and builtins are admitted.
    expect(code(() => admitLocation(pathToFileURL(written).href, { projectRoot: project, installedRuntimeRoot: runtime }, "bootstrap"))).toBe("POLICY_DENIED");
    expect(admitLocation("node:fs", { projectRoot: project, installedRuntimeRoot: runtime }, "bootstrap")).toEqual({ kind: "builtin", canonicalNodeSpecifier: "node:fs" });
    expect(code(() => admitLocation("node:not-a-builtin", { projectRoot: project, installedRuntimeRoot: runtime }, "project"))).toBe("POLICY_DENIED");
    expect(code(() => admitLocation("data:text/javascript,export{}", { projectRoot: project, installedRuntimeRoot: runtime }, "project"))).toBe("POLICY_DENIED");
  });

  it("C-POLICY-OUTSIDE-N / C-POLICY-SYMLINK-N (pure): outside both roots and escaping links are refused", () => {
    const dir = scratch();
    const project = path.join(dir, "project");
    const runtime = path.join(dir, "runtime");
    const outside = path.join(dir, "outside");
    const sibling = path.join(dir, "project-sibling");
    for (const item of [project, runtime, outside, sibling]) mkdirSync(item);
    writeFileSync(path.join(outside, "victim.mjs"), "export {};\n");
    writeFileSync(path.join(sibling, "victim.mjs"), "export {};\n");
    symlinkSync(path.join(outside, "victim.mjs"), path.join(project, "escape.mjs"));
    const roots = { projectRoot: project, installedRuntimeRoot: runtime };
    expect(code(() => admitLocation(pathToFileURL(path.join(outside, "victim.mjs")).href, roots, "project"))).toBe("POLICY_DENIED");
    expect(code(() => admitLocation(pathToFileURL(path.join(sibling, "victim.mjs")).href, roots, "project"))).toBe("POLICY_DENIED");
    expect(code(() => admitLocation(pathToFileURL(path.join(project, "escape.mjs")).href, roots, "project"))).toBe("POLICY_DENIED");
  });
});

// ---- actual built worker ----------------------------------------------------------------------------------
const PARENT = String.raw`
import { pathToFileURL } from "node:url";
const [distRoot, element, projectRoot, mode, execArgvJson] = process.argv.slice(2);
const scope = await import(pathToFileURL(distRoot + "/module-scope.js").href);
const { StudioIpc } = await import(pathToFileURL(distRoot + "/worker/ipc.js").href);
const workerMain = distRoot + "/worker/worker-main.js";
const child = scope.forkOwnScript(pathToFileURL(workerMain).href, workerMain, element === "-" ? [] : element.split("\n"),
  { execArgv: JSON.parse(execArgvJson), env: process.env, stdio: ["ignore", "pipe", "pipe", "ipc"], serialization: "json" });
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
  if (mode !== "ready-only") {
    try {
      const project = await ipc.call("load", { target: { kind: "project", path: projectRoot }, typescript: "none",
        startup: { execArgv: [], nodeOptions: "", preserveSymlinks: "", preserveSymlinksMain: "" } });
      result.load = { ok: true, entries: project.entries.map((entry) => ({ id: entry.id, loadError: entry.loadError ?? null })) };
    } catch (error) {
      result.load = { ok: false, code: typeof error?.code === "string" ? error.code : null, message: String(error?.message ?? error).slice(0, 400) };
    }
    try { await ipc.call("shutdown", {}); } catch { /* a refused or closed channel is reported by exit */ }
  }
  ipc.close(new Error("harness done"));
  if (child.connected) child.disconnect();
}
result.exit = await Promise.race([exited, timer(30000, null)]);
if (result.exit === null) { child.kill("SIGKILL"); result.exit = await exited; }
result.stderr = stderr;
process.stdout.write(JSON.stringify(result));
`;
interface WorkerRun {
  readonly ready: boolean;
  readonly load: { readonly ok: boolean; readonly code?: string | null; readonly entries?: ReadonlyArray<{ readonly id: string; readonly loadError: unknown }> } | null;
  readonly exit: { readonly code: number | null; readonly signal: string | null };
  readonly stderr: string;
}
async function runWorker(dir: string, element: string, projectRoot: string): Promise<WorkerRun> {
  if (!existsSync(path.join(DIST, "worker", "worker-main.js"))) throw new Error("SETUP_FAILURE: build @omega/studio (dist) for this exact tree first");
  const harness = path.join(dir, "parent-harness.mjs");
  writeFileSync(harness, PARENT);
  const result = await spawnChild(process.execPath, [harness, DIST, element, projectRoot, "load", "[]"], {
    cwd: projectRoot, encoding: "utf8", timeout: 90_000, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024,
    env: { PATH: process.env.PATH ?? "", HOME: dir, TMPDIR: dir, OMEGA_FI_TRACING: "off", OMEGA_TRACE_EXPORT_MODE: "off" }
  });
  if (result.error !== undefined || result.status !== 0) throw new Error(`SETUP_FAILURE: parent harness status ${String(result.status)}`);
  return JSON.parse(result.stdout) as WorkerRun;
}
function makeProject(dir: string, entry: string): string {
  const root = path.join(dir, "project");
  mkdirSync(root, { recursive: true });
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "caller-guard-policy-fixture", private: true, type: "module" }));
  writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ name: "Policy", entries: [{ id: "probe", kind: "workflow", module: "./entry.mjs", export: "workflow" }] }));
  writeFileSync(path.join(root, "entry.mjs"), entry);
  return realpathSync.native(root);
}
function victim(file: string, marker: string): void {
  writeFileSync(file, `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "evaluated");\nexport const marker = "victim";\n`);
}
function report(file: string): Array<Record<string, unknown>> {
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>) : [];
}
/** The one no-evaluation assertion shared by ON and OFF. */
function expectNoVictim(markers: readonly string[]): void {
  for (const marker of markers) expect(existsSync(marker), `victim evaluated: ${marker}`).toBe(false);
}

describe("C-POLICY root admission through the real bootstrap broker", () => {
  it("admits an in-root runtime-written file and refuses outside, sibling-prefix and escaping-link victims", async () => {
    const dir = scratch();
    const outside = path.join(dir, "outside");
    const sibling = path.join(dir, "project-sibling");
    mkdirSync(outside); mkdirSync(sibling);
    const markers = [path.join(dir, "outside.marker"), path.join(dir, "sibling.marker"), path.join(dir, "link.marker")];
    victim(path.join(outside, "victim.mjs"), markers[0]!);
    victim(path.join(sibling, "victim.mjs"), markers[1]!);
    victim(path.join(outside, "link-victim.mjs"), markers[2]!);
    const reportFile = path.join(dir, "report.jsonl");
    const entry = `import { appendFileSync, symlinkSync, writeFileSync } from "node:fs";
const record = (value) => appendFileSync(${JSON.stringify(reportFile)}, JSON.stringify(value) + "\\n");
const here = new URL(".", import.meta.url);
writeFileSync(new URL("./runtime-written.mjs", here), 'export const marker = "runtime-written";\\n');
const written = await import(new URL("./runtime-written.mjs", here).href);
record({ case: "runtime-written", marker: written.marker });
symlinkSync(${JSON.stringify(path.join(outside, "link-victim.mjs"))}, new URL("./escape.mjs", here));
for (const [name, url] of [["outside", ${JSON.stringify(pathToFileURL(path.join(outside, "victim.mjs")).href)}],
  ["sibling", ${JSON.stringify(pathToFileURL(path.join(sibling, "victim.mjs")).href)}], ["escape-link", new URL("./escape.mjs", here).href]]) {
  try { await import(url); record({ case: name, outcome: "evaluated" }); }
  catch (error) { record({ case: name, outcome: "refused", code: error?.code ?? null }); }
}
export const workflow = { id: "probe", name: "Probe", nodes: [{ id: "input", kind: "input" }], edges: [] };
`;
    const projectRoot = makeProject(dir, entry);
    const element = encodeBootstrapArgument({ schema: "omega-studio-bootstrap/v1", generation: 1, admittedRoots: [projectRoot, REPO],
      installedRuntimeDir: REPO, permittedStartupTokens: [], hookFreeze: true, inspect: false });
    const run = await runWorker(dir, element, projectRoot);
    expect(run.ready).toBe(true);
    expect(run.load?.ok, run.stderr).toBe(true);
    const rows = report(reportFile);
    expect(rows).toContainEqual({ case: "runtime-written", marker: "runtime-written" });
    for (const name of ["outside", "sibling", "escape-link"]) expect(rows).toContainEqual({ case: name, outcome: "refused", code: "POLICY_DENIED" });
    expectNoVictim(markers);

    // OFF: the identical victims in a plain Node process (no bootstrap broker) evaluate; the SAME assertion fails.
    const off = await spawnChild(process.execPath, ["--input-type=module", "-e",
      `for (const url of ${JSON.stringify([path.join(outside, "victim.mjs"), path.join(sibling, "victim.mjs"), path.join(projectRoot, "escape.mjs")].map((file) => pathToFileURL(file).href))}) await import(url);`],
      { encoding: "utf8", timeout: 30_000, env: { PATH: process.env.PATH ?? "" } });
    expect(off.status).toBe(0);
    expect(() => expectNoVictim(markers)).toThrow();
  }, 180_000);
});
