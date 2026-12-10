// C-SINK-RUNTIME-FILE (ledger L09, bound verbatim): "A model-chosen specifier pointing at an in-root,
// runtime-written file is still refused by the KI-09 sink rule (model-origin argument at an import sink = FAIL),
// even though the broker would admit the path by location."
// The classifier is the REAL carried KI-09 analyzer (packages/studio/scripts/user-code-load-caller-generator.mjs);
// the sink identity is the REAL module-scope.ts text read from this tree. No canned FAIL, no mocked analyzer and
// never a broker-denied path: the location is shown ADMITTED and the FAIL is shown to come from ORIGIN.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { classifySources } from "../../scripts/user-code-load-caller-generator.mjs";
import { admitLocation, encodeBootstrapArgument } from "./policy.js";
import { spawnChild } from "../../e2e/run-child.js";

type Row = { path: string; target: string; classification: string; outcome: string; reason: string };
const MODULE = "packages/studio/src/module-scope.ts";
const INDEX = "packages/studio/src/index.ts";
const CALLER = "packages/fixture/src/model-tool.ts";
const REAL_MODULE_SCOPE = readFileSync(new URL("../module-scope.ts", import.meta.url), "utf8");
const DIST = fileURLToPath(new URL("../../dist", import.meta.url));
const REPO = realpathSync.native(fileURLToPath(new URL("../../../../", import.meta.url)));
const scratches: string[] = [];
afterEach(() => { for (const dir of scratches.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function scratch(): string {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "caller-guard-origin-")));
  scratches.push(dir);
  return dir;
}

function classify(callerBody: string, extra: Array<[string, string]> = []): Row[] {
  const sources = new Map<string, string>([
    [MODULE, REAL_MODULE_SCOPE],
    [INDEX, 'export { importUserModule, userModuleUrl } from "./module-scope.js";'],
    [CALLER, callerBody],
    ...extra
  ]);
  const result = classifySources(sources) as { rows: Row[] };
  return result.rows.filter((row) => row.path === CALLER);
}

// The model's tool output, as data a model could choose. Its value names the runtime-written file below.
const MODEL_OUTPUT = JSON.stringify({ tool: "load_module", arguments: { module: "./runtime-written.mjs" } });
const MODEL_CALLER = `import { importUserModule } from "@omega/studio";
export async function runModelTool(modelChoice: { readonly module: string }, root: string) {
  return importUserModule(modelChoice.module, root);
}
`;
const TRUSTED_CALLER = `import { importUserModule } from "@omega/studio";
export async function runOperatorModule(root: string) {
  return importUserModule("./runtime-written.mjs", root);
}
`;

describe("C-SINK-RUNTIME-FILE model-origin import sink with an admitted runtime-written file", () => {
  it("location ADMITS the in-root runtime-written file, and the KI-09 sink rule FAILs the model-origin argument", () => {
    const dir = scratch();
    const project = path.join(dir, "project");
    const runtime = path.join(dir, "runtime");
    mkdirSync(project); mkdirSync(runtime);
    // 1. Written at runtime INSIDE the admitted project root.
    const chosen = (JSON.parse(MODEL_OUTPUT) as { arguments: { module: string } }).arguments.module;
    const written = path.resolve(project, chosen);
    writeFileSync(written, 'export const marker = "runtime-written";\n');
    // 2./3. The broker's location rule admits the final canonical path (no enrollment, no policy change).
    const location = admitLocation(pathToFileURL(written).href, { projectRoot: project, installedRuntimeRoot: runtime }, "project");
    expect(location.kind).toBe("file");
    expect(location.kind === "file" ? location.rootKind : undefined).toBe("project");
    // 4. The real static classifier FAILs the model-origin argument at the real importUserModule sink.
    const rows = classify(MODEL_CALLER).filter((row) => row.target === "importUserModule");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.classification).toBe("MODEL_REACHABLE");
    expect(rows[0]!.outcome).toBe("FAIL");
    // combine() reports a model-reachable component of the module argument (generator.mjs combine/value).
    expect(rows[0]!.reason).toBe("UNTRUSTED_COMPONENT");
  });

  it("control: the trusted-origin counterpart for the SAME file passes the sink rule", () => {
    const rows = classify(TRUSTED_CALLER).filter((row) => row.target === "importUserModule");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.classification).toBe("OPERATOR");
    expect(rows[0]!.outcome).toBe("PASS");
  });

  it("control: with the sink identity removed, identical argument provenance yields no FAIL row (the FAIL is the sink rule's)", () => {
    const copy = "packages/fixture/src/module-scope-copy.ts";
    const rows = classify(MODEL_CALLER.replace('from "@omega/studio"', 'from "./module-scope-copy.js"'), [[copy, REAL_MODULE_SCOPE]]);
    expect(rows.filter((row) => row.outcome === "FAIL")).toEqual([]);
  });

  it("regression: HTTP-origin arguments still FAIL", () => {
    const http = classify(`const networkText = String(Date.now());
fetch("/studio/v1/entries/e/nodes/n/source", { method: "PUT", body: networkText });
`).filter((row) => row.target === "HTTP:saveNodeSource");
    expect(http).toHaveLength(1);
    expect(http[0]!.outcome).toBe("FAIL");
    const fromResponse = classify(`import { importUserModule } from "@omega/studio";
export async function fromHttp(url: string) {
  const response = await fetch(url);
  const body = await response.json();
  return importUserModule(body.module);
}
`).filter((row) => row.target === "importUserModule");
    expect(fromResponse).toHaveLength(1);
    expect(fromResponse[0]!.outcome).toBe("FAIL");
  });
});

// ---- actual built worker: the trusted-origin load of the same kind of file is usable --------------------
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

describe("C-SINK-RUNTIME-FILE trusted-origin positive in the protected worker", () => {
  it("a runtime-written in-root file imported by a literal (trusted) specifier evaluates and is usable", async () => {
    if (!existsSync(path.join(DIST, "worker", "worker-main.js"))) throw new Error("SETUP_FAILURE: build @omega/studio (dist) for this exact tree first");
    const dir = scratch();
    const root = path.join(dir, "project");
    mkdirSync(root);
    const reportFile = path.join(dir, "report.jsonl");
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "caller-guard-origin-fixture", private: true, type: "module" }));
    writeFileSync(path.join(root, "omega.studio.json"), JSON.stringify({ name: "Origin", entries: [{ id: "probe", kind: "workflow", module: "./entry.mjs", export: "workflow" }] }));
    writeFileSync(path.join(root, "entry.mjs"), `import { appendFileSync, writeFileSync } from "node:fs";
writeFileSync(new URL("./runtime-written.mjs", import.meta.url), 'export const marker = "runtime-written";\\n');
const loaded = await import("./runtime-written.mjs");
appendFileSync(${JSON.stringify(reportFile)}, JSON.stringify({ case: "trusted-origin", marker: loaded.marker }) + "\\n");
export const workflow = { id: "probe", name: "Probe", nodes: [{ id: "input", kind: "input" }], edges: [] };
`);
    const projectRoot = realpathSync.native(root);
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
    expect(readFileSync(reportFile, "utf8").trim().split("\n").map((line) => JSON.parse(line) as unknown))
      .toContainEqual({ case: "trusted-origin", marker: "runtime-written" });
  }, 120_000);
});
