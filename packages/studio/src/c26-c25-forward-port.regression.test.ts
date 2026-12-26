// @vitest-environment node
// Build the EXACT tested tree's normal workspace dependencies and Studio first. A missing/stale dist,
// refused startup or failed positive control is infrastructure failure, never an accepted security RED.
// These Vitest tests launch native Node probes; the probes are plain programs, NOT another test runner.
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as ts from "typescript";
import { describe, it, expect } from "vitest";
import { spawnChild } from "../e2e/run-child.js";

type Snapshot = { env: Record<string, string>; registered: string[]; masked: string };
type Observation = { pid: number; atImport: Snapshot; atRun: Snapshot; control: boolean };
interface Report {
  parentPid: number;
  parentUnchanged: boolean;
  suppliedUnchanged: boolean;
  planted: Record<string, string>;
  initial: Observation;
  rotated?: Observation;
  replacement?: Observation;
  notifications?: string[][];
  synchronousNotification?: boolean;
  handshakeEnvs?: number;
  postloadEnvs?: number;
  handshakeEntered?: boolean;
  serverCases?: { active: boolean; masked: string; during: boolean; after: boolean; rejected: boolean; workerHasToken: boolean }[];
  inProcessHasToken?: boolean;
  failedStartupHasToken?: boolean;
}

const ENTRY = String.raw`
function mask(text) {
  return core.maskModelRequestForProvider({
    agent: { id: "c26-probe", name: "C26 probe", instructions: "", model: "c26-no-network" },
    messages: [{ role: "system", content: text }], tools: [], modalities: ["text"]
  }).messages[0].content;
}
function snapshot(text) {
  return { env: { ...process.env }, registered: core.knownSecretValuesNow({}), masked: mask(text) };
}
const atImport = snapshot("import " + process.env.C26_MANIFEST + " end");
export const workflow = {
  id: "c26-probe", name: "C26 probe", nodes: [{ id: "input", kind: "input" }], edges: []
};
export function app(studio) {
  const run = async (_workflow, input) => ({
    id: "c26-probe-run", workflowId: workflow.id, status: "completed", steps: [], checkpoints: [],
    output: { pid: process.pid, atImport, atRun: snapshot(input.text),
      control: input.control === "C26_SYNTHETIC_CONTROL" && typeof studio.approveTool === "function" }
  });
  return { runWorkflow: run, resumeWorkflow: run };
}
`;

const PARENT = String.raw`
import { writeFile } from "node:fs/promises";
import path from "node:path";
const [studioBase, coreUrl, root, mode, encoded] = process.argv.slice(2);
const values = JSON.parse(encoded);
const core = await import(coreUrl);
const { StudioWorkerHost } = await import(new URL("worker/host.js", studioBase));
const { StudioIpc } = await import(new URL("worker/ipc.js", studioBase));
const manifest = {
  name: "C26 synthetic regression", env: {
    C26_MANIFEST: values.manifest, C26_SHADOW: values.shadow,
    C26_REMOVED: values.removed, C26_SESSION: values.manifestSession
  },
  entries: [{ id: "probe", kind: "workflow", module: "./entry.mjs", export: "workflow", env: { C26_ENTRY: values.entry } }]
};
await writeFile(path.join(root, "omega.studio.json"), JSON.stringify(manifest));
const initialEnv = JSON.stringify(process.env);
const explicit = Object.freeze(Object.assign(Object.create({ oMeGa_MaNaGeD_INHERITED: values.inherited }),
  process.env, { C26_EXPLICIT_CONTROL: "C26_SYNTHETIC_EXPLICIT" }));
const suppliedBefore = JSON.stringify(explicit);
let host;
let armed = false, inHandshake = false, handshakeEnvs = 0, postloadEnvs = 0, handshakeEntered = false;
const originalHandle = StudioIpc.prototype.handle;
const originalCall = StudioIpc.prototype.call;
// Deterministic scheduling only: every handler and IPC call still executes its production implementation.
// No timer guesses, fake acknowledgements, alternative project loaders or registry stubs.
if (mode === "session") {
  StudioIpc.prototype.handle = function(method, handler) {
    if (method !== "secrets") return originalHandle.call(this, method, handler);
    return originalHandle.call(this, method, async (message) => {
      if (!armed) return handler(message);
      handshakeEntered = true;
      inHandshake = true;
      try {
        await host.applySessionEnv({ C26_SESSION: values.second });
        const result = await handler(message);
        inHandshake = false;
        // Arrives after the pre-import handler's final check, while the new worker is not Current yet.
        // The existing post-load reconciliation must still deliver it.
        await host.applySessionEnv({ C26_POSTLOAD: values.postload });
        return result;
      } finally { inHandshake = false; }
    });
  };
  StudioIpc.prototype.call = async function(method, message, ...rest) {
    const result = await originalCall.call(this, method, message, ...rest);
    if (armed && method === "env") {
      if (inHandshake) {
        handshakeEnvs += 1;
        if (handshakeEnvs === 1) {
          // Change revision AFTER the first env acknowledgement, forcing a second handshake pass.
          await host.applySessionEnv({ C26_SESSION: values.last, C26_REMOVED: null });
        }
      } else { postloadEnvs += 1; }
    }
    return result;
  };
}
async function observe(text = "C26_UNDECLARED_CONTROL") {
  const entry = host.project.entries.find((item) => item.id === "probe");
  if (host.info().state !== "ready" || entry?.loadError !== undefined || entry?.body?.fixture?.app === undefined) {
    throw new Error("C26 infrastructure: the real entry did not load");
  }
  const fixture = entry.body.fixture;
  const run = await fixture.app.runWorkflow(fixture.workflow, { control: "C26_SYNTHETIC_CONTROL", text },
    { sessionId: "c26-session", userId: "c26-user", workspaceId: "c26-workspace" });
  if (run.status !== "completed") throw new Error("C26 infrastructure: the real entry did not run");
  return run.output;
}
function maskToken(token) {
  return core.maskModelRequestForProvider({
    agent: { id: "c26-token", name: "C26 token", instructions: "", model: "c26-no-network" },
    messages: [{ role: "system", content: "token " + token + " end" }], tools: [], modalities: ["text"]
  }).messages[0].content;
}
try {
  host = await StudioWorkerHost.start({ target: { kind: "project", path: root }, root, reload: "restart",
    typescript: { loader: "none", execArgv: [] }, ...(mode === "supplied" ? { env: explicit } : {}) });
  const report = {
    parentPid: process.pid, parentUnchanged: JSON.stringify(process.env) === initialEnv,
    suppliedUnchanged: JSON.stringify(explicit) === suppliedBefore,
    planted: { ...process.env, oMeGa_MaNaGeD_INHERITED: explicit.oMeGa_MaNaGeD_INHERITED }, initial: await observe()
  };
  if (mode === "history") {
    await host.applySessionEnv({ C26_SESSION: values.first });
    await host.applySessionEnv({ C26_SESSION: values.second });
    await host.applySessionEnv({ C26_SESSION: null });
    report.rotated = await observe("history " + values.first + " | " + values.second + " end");
    manifest.env.C26_MANIFEST = values.replacement;
    await writeFile(path.join(root, "omega.studio.json"), JSON.stringify(manifest));
    await host.reload(["omega.studio.json"]);
    report.replacement = await observe("history " + values.first + " | " + values.second + " end");
  }
  if (mode === "session") {
    await host.applySessionEnv({ C26_SESSION: values.first, C26_REMOVED: null });
    armed = true;
    await host.reload(["entry.mjs"]);
    report.replacement = await observe();
    Object.assign(report, { handshakeEnvs, postloadEnvs, handshakeEntered });
  }
  if (mode === "notifications") {
    const notifications = [];
    const stop = host.onSecretValues((all) => { notifications.push([...all]); });
    const giving = host.applySessionEnv({ C26_SESSION: values.first });
    report.synchronousNotification = notifications.length === 1;
    await giving;
    await host.applySessionEnv({ C26_SESSION: values.first });
    await host.applySessionEnv({ C26_SESSION: values.second });
    await host.applySessionEnv({ C26_SESSION: null });
    stop();
    await host.applySessionEnv({ C26_SESSION: values.last });
    report.notifications = notifications;
    report.rotated = await observe();
  }
  if (mode === "token") {
    const { startStudioServer } = await import(new URL("http/server.js", studioBase));
    const { StudioRunRegistry } = await import(new URL("active-runs.js", studioBase));
    const cases = [];
    for (const fail of [false, true]) {
      const token = fail ? values.failureToken : values.token;
      const server = await startStudioServer({ dev: host, store: new core.InMemoryWorkflowRunStore(),
        host: "127.0.0.1", port: 0, token, contentLane: "off" });
      const originalDrain = StudioRunRegistry.prototype.drain;
      let enter, release;
      const entered = new Promise((resolve) => { enter = resolve; });
      const gate = new Promise((resolve) => { release = resolve; });
      let closing;
      try {
        const active = core.knownSecretValuesNow({}).includes(token);
        const masked = maskToken(token);
        const workerHasToken = JSON.stringify(await observe()).includes(token);
        StudioRunRegistry.prototype.drain = async function(...args) {
          await originalDrain.apply(this, args);
          enter();
          await gate;
          if (fail) throw new Error("C26 synthetic shutdown failure");
        };
        closing = server.close().then(() => false, () => true);
        await entered;
        const during = core.knownSecretValuesNow({}).includes(token);
        release();
        const rejected = await closing;
        cases.push({ active, masked, workerHasToken, during, rejected, after: core.knownSecretValuesNow({}).includes(token) });
      } finally {
        release();
        StudioRunRegistry.prototype.drain = originalDrain;
        if (closing !== undefined) await closing;
        else await server.close();
      }
    }
    report.serverCases = cases;
    const project = { name: "C26 in-process control", root, source: "manifest", entries: [], secretValues: [] };
    const inProcess = await startStudioServer({ project, store: new core.InMemoryWorkflowRunStore(),
      host: "127.0.0.1", port: 0, token: values.token, contentLane: "off" });
    try { report.inProcessHasToken = core.knownSecretValuesNow({}).includes(values.token); }
    finally { await inProcess.close(); }
    let rejected = false;
    try {
      const unexpected = await startStudioServer({ dev: host, store: new core.InMemoryWorkflowRunStore(),
        host: "127.0.0.1", port: -1, token: values.token, contentLane: "off" });
      await unexpected.close();
    } catch { rejected = true; }
    if (!rejected) throw new Error("C26 infrastructure: invalid port unexpectedly listened");
    report.failedStartupHasToken = core.knownSecretValuesNow({}).includes(values.token);
  }
  report.parentUnchanged = JSON.stringify(process.env) === initialEnv;
  process.stdout.write(JSON.stringify(report));
} finally {
  StudioIpc.prototype.handle = originalHandle;
  StudioIpc.prototype.call = originalCall;
  if (host !== undefined) await host.close();
}
`;

async function probe(mode: "ambient" | "supplied" | "history" | "session" | "notifications" | "token") {
  const root = await mkdtemp(path.join(tmpdir(), "omega-c26-c25-forward-"));
  try {
    const project = path.join(root, "project");
    await mkdir(project);
    const fake = (label: string): string => `C26_FAKE_${label}_${randomUUID()}`;
    const token = (): string => ("C26_FAKE_" + randomUUID().replaceAll("-", "") + "xxxx").slice(0, 43);
    const values = {
      manifest: fake("MANIFEST"), shadow: fake("SHADOW"), shell: fake("SHELL"), entry: fake("ENTRY"),
      removed: fake("REMOVED"), manifestSession: fake("MANIFEST_SESSION"), first: fake("FIRST"),
      second: fake("SECOND"), last: fake("LAST"), replacement: fake("REPLACEMENT"), postload: fake("POSTLOAD"),
      inherited: fake("INHERITED"), token: token(), failureToken: token()
    };
    const managed = Object.fromEntries([
      "OMEGA_MANAGED_BEARER", "omega_managed_account_bearer", "oMeGa_MaNaGeD_C26_FUTURE"
    ].map((name) => [name, fake(name)]));
    const coreUrl = new URL("../../core/dist/index.js", import.meta.url).href;
    await writeFile(path.join(project, "entry.mjs"), `import * as core from ${JSON.stringify(coreUrl)};\n${ENTRY}`);
    const parent = path.join(root, "parent.mjs");
    await writeFile(parent, PARENT);
    // No runner environment spread: no credentials, service endpoints, Node preloads or login state.
    const result = await spawnChild(process.execPath, [parent, new URL("../dist/", import.meta.url).href,
      coreUrl, project, mode, JSON.stringify(values)], {
      cwd: root, env: { HOME: root, USERPROFILE: root, OMEGA_HOME: root, TMPDIR: root,
        OMEGA_FI_TRACING: "off", OMEGA_TRACE_EXPORT_MODE: "off", C26_SHADOW: values.shell, ...managed },
      encoding: "utf8", timeout: 45_000, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024
    });
    expect(result.error === undefined, "INFRA: native probe must finish within its bound").toBe(true);
    expect(result.status, "INFRA: build exact Studio/core bytes with a supported native worker profile first").toBe(0);
    const report = JSON.parse(result.stdout) as Report;
    expect(report.parentUnchanged && report.suppliedUnchanged).toBe(true);
    expect(report.initial.control, "INFRA: real workflow/context positive control").toBe(true);
    expect(report.initial.pid).not.toBe(report.parentPid);
    expect(report.initial.atImport.env.C26_MANIFEST).toBe(values.manifest);
    expect(report.initial.atImport.env.C26_SHADOW).toBe(values.shell);
    expect(report.initial.atImport.env.C26_ENTRY).toBe(values.entry);
    return { report, values, managed };
  } finally { await rm(root, { recursive: true, force: true }); }
}

function replacement(report: Report): Observation {
  expect(report.replacement, "INFRA: replacement observation must exist").toBeDefined();
  const next = report.replacement!;
  expect(next.control).toBe(true);
  expect(next.pid).not.toBe(report.initial.pid);
  expect(next.pid).not.toBe(report.parentPid);
  return next;
}

// Closed, source-only W2 census. Raw process/thread adapters may live only in module-scope;
// within Studio their only executable launch caller must be spawn.ts. Public exported generic
// CLI helpers are not Studio worker launches. Computed/eval-generated arbitrary user code is not claimed.
function productionSources(): { name: string; parsed: ts.SourceFile }[] {
  const root = fileURLToPath(new URL("./", import.meta.url));
  const rows: { name: string; parsed: ts.SourceFile }[] = [];
  const walk = (directory: string): void => {
    for (const item of readdirSync(directory, { withFileTypes: true })) {
      if (item.name === "fixtures" || item.name === "__tests__" || item.name === "node_modules") continue;
      if (item.isSymbolicLink()) throw new Error("C26 census refuses symlink source entries");
      const file = path.join(directory, item.name);
      if (item.isDirectory()) walk(file);
      else if (/\.[cm]?[jt]sx?$/.test(item.name) && !/\.(?:test|spec|fixture)\./.test(item.name) && !/\.d\.ts$/.test(item.name)) {
        const name = path.relative(root, file).split(path.sep).join("/");
        rows.push({ name, parsed: ts.createSourceFile(name, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true) });
      }
    }
  };
  walk(root);
  return rows;
}
function unwrap(node: ts.Expression): ts.Expression {
  while (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node)) node = node.expression;
  return node;
}
function property(object: ts.Expression, name: string): ts.Expression | undefined {
  const value = unwrap(object);
  if (!ts.isObjectLiteralExpression(value)) return undefined;
  for (const item of value.properties) {
    if (ts.isShorthandPropertyAssignment(item) && item.name.text === name) return item.name;
    if (ts.isPropertyAssignment(item) && (ts.isIdentifier(item.name) || ts.isStringLiteralLike(item.name)) && item.name.text === name) return item.initializer;
  }
  return undefined;
}
function filteredEnv(expression: ts.Expression, variables: Map<string, ts.Expression>, seen = new Set<string>()): boolean {
  const node = unwrap(expression);
  if (ts.isIdentifier(node)) {
    if (seen.has(node.text)) return false;
    const value = variables.get(node.text);
    return value !== undefined && filteredEnv(value, variables, new Set([...seen, node.text]));
  }
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) return node.expression.text === "studioWorkerEnvironment";
  if (ts.isPropertyAccessExpression(node) && node.name.text === "env" && ts.isIdentifier(node.expression)) {
    const initializer = variables.get(node.expression.text);
    if (initializer === undefined) return false;
    const snapshot = unwrap(initializer);
    if (!ts.isCallExpression(snapshot) || !ts.isIdentifier(snapshot.expression) || snapshot.expression.text !== "prepareLaunchSnapshot") return false;
    const first = snapshot.arguments[0];
    const env = first === undefined ? undefined : property(first, "env");
    return env !== undefined && filteredEnv(env, variables, seen);
  }
  return false;
}

function launchCensus(rows: ReturnType<typeof productionSources>) {
  const builtinOwners = new Set<string>();
  const callers: string[] = [];
  const filtered: boolean[] = [];
  const wrappers = new Set(["forkOwnScript", "execOwnShellScript", "spawnUserShellCommand", "spawnInCheckout", "runInCheckoutSync", "startInlineWorker", "startInlineProcess"]);
  for (const { name, parsed } of rows) {
    const aliases = new Map<string, string>();
    const variables = new Map<string, ts.Expression>();
    const collect = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && node.importClause?.isTypeOnly !== true && node.importClause?.namedBindings !== undefined && ts.isNamedImports(node.importClause.namedBindings)) {
        for (const binding of node.importClause.namedBindings.elements) {
          if (!binding.isTypeOnly) aliases.set(binding.name.text, (binding.propertyName ?? binding.name).text);
        }
      }
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) variables.set(node.name.text, node.initializer);
      ts.forEachChild(node, collect);
    };
    collect(parsed);
    const visit = (node: ts.Node): void => {
      if (ts.isStringLiteralLike(node) && /^(?:node:)?(?:child_process|worker_threads)$/.test(node.text)) {
        const owner = node.parent;
        const typeOnly = ts.isImportDeclaration(owner) && (owner.importClause?.isTypeOnly === true ||
          (owner.importClause?.namedBindings !== undefined && ts.isNamedImports(owner.importClause.namedBindings) &&
           owner.importClause.namedBindings.elements.every((item) => item.isTypeOnly)));
        if (!typeOnly) builtinOwners.add(name);
      }
      if (name !== "module-scope.ts" && (ts.isCallExpression(node) || ts.isNewExpression(node))) {
        const callee = node.expression;
        const spelling = ts.isIdentifier(callee) ? (aliases.get(callee.text) ?? callee.text) :
          ts.isPropertyAccessExpression(callee) ? callee.name.text :
          ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression) ? callee.argumentExpression.text : "";
        if (wrappers.has(spelling)) {
          callers.push(`${name}:${spelling}`);
          const options = node.arguments?.[3];
          const env = options === undefined ? undefined : property(options, "env");
          // startInlineProcess takes no environment: it starts its process with none of this one's variables.
          filtered.push(spelling === "startInlineProcess" || (env !== undefined && filteredEnv(env, variables)));
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(parsed);
  }
  return { builtinOwners: [...builtinOwners].sort(), callers: callers.sort(), filtered };
}

describe("C26 c25 Studio security forward-port", () => {
  it("001 W3 RED: supplied and inherited managed environment is absent at first project import", async () => {
    for (const mode of ["ambient", "supplied"] as const) {
      const { report, values, managed } = await probe(mode);
      for (const [name, value] of Object.entries(managed)) expect(report.planted[name]).toBe(value);
      for (const snapshot of [report.initial.atImport, report.initial.atRun]) {
        for (const name of Object.keys(managed)) expect(Object.hasOwn(snapshot.env, name), name).toBe(false);
        expect(Object.hasOwn(snapshot.env, "oMeGa_MaNaGeD_INHERITED")).toBe(false);
        expect(snapshot.env.C26_EXPLICIT_CONTROL).toBe(mode === "supplied" ? "C26_SYNTHETIC_EXPLICIT" : undefined);
      }
      if (mode === "supplied") expect(report.planted.oMeGa_MaNaGeD_INHERITED).toBe(values.inherited);
    }
  }, 120_000);

  it("001 W2 census: every Studio worker launch flows through studioWorkerEnvironment", () => {
    const rows = productionSources();
    expect(rows.length).toBeGreaterThan(100);
    expect(rows.some((row) => row.name === "worker/spawn.ts")).toBe(true);
    // runs/git-tracked-links.ts starts git, never JavaScript, and is pinned below. It is not in module-scope.ts, whose exports are public.
    expect(launchCensus(rows)).toEqual({ builtinOwners: ["module-scope.ts", "runs/git-tracked-links.ts"], callers: ["experiments/pattern-check.ts:startInlineProcess", "worker/spawn.ts:forkOwnScript"], filtered: [true, true] });
    const git = rows.find((row) => row.name === "runs/git-tracked-links.ts")!.parsed.text;
    expect(git.match(/import .* from "node:child_process";/gu)).toEqual(['import { execFile } from "node:child_process";']);
    expect([...git.matchAll(/\bexecFile\b(?!\s*\})(\s*\(\s*[^,]+,)?/gu)].map((start) => start[1]?.replace(/\s/gu, ""))).toEqual(['("git",']);
    // Populated negative controls: aliases and an unfiltered env must fail, not disappear from the census.
    const unfiltered = ts.createSourceFile("alternate.ts", 'import { forkOwnScript as launch } from "./module-scope.js"; launch(import.meta.url, "x", [], { env: process.env });', ts.ScriptTarget.Latest, true);
    expect(launchCensus([{ name: "alternate.ts", parsed: unfiltered }])).toEqual({ builtinOwners: [], callers: ["alternate.ts:forkOwnScript"], filtered: [false] });
    const direct = ts.createSourceFile("alternate.ts", 'import { fork as launch } from "node:child_process"; launch("x");', ts.ScriptTarget.Latest, true);
    expect(launchCensus([{ name: "alternate.ts", parsed: direct }]).builtinOwners).toEqual(["alternate.ts"]);
  });

  it("002 RED: manifest and retained session history feed core masking before replacement import", async () => {
    const { report, values } = await probe("history");
    // The shell's value of a variable that the project names is in use, and as secret as the project's own.
    const manifestValues = [values.manifest, values.shadow, values.shell, values.entry, values.removed, values.manifestSession];
    expect(report.initial.atImport.registered).toEqual(expect.arrayContaining(manifestValues));
    expect(report.initial.atImport.masked).toBe("import [redacted] end");
    expect(report.rotated?.control).toBe(true);
    expect(report.rotated?.atRun.env.C26_SESSION).toBeUndefined();
    expect(report.rotated?.atRun.registered).toEqual(expect.arrayContaining([...manifestValues, values.first, values.second]));
    expect(report.rotated?.atRun.masked).toBe("history [redacted] | [redacted] end");
    const next = replacement(report);
    expect(next.atImport.env.C26_MANIFEST).toBe(values.replacement);
    // The session's value was taken back, so the project's own one counts again. It is masked like every other.
    expect(next.atImport.env.C26_SESSION).toBe(values.manifestSession);
    expect(next.atImport.registered).toEqual(expect.arrayContaining([...manifestValues, values.first, values.second, values.replacement]));
    expect(next.atImport.masked).toBe("import [redacted] end");
    expect(next.atRun.masked).toBe("history [redacted] | [redacted] end");
  }, 60_000);

  it("003 RED: worker-host API token remains masked through successful and failed shutdown then releases", async () => {
    const { report } = await probe("token");
    expect(report.serverCases).toEqual([false, true].map((rejected) => ({
      active: true, masked: "token [redacted] end", during: true, after: false, rejected, workerHasToken: false
    })));
    expect(report.inProcessHasToken).toBe(false);
    expect(report.failedStartupHasToken).toBe(false);
  }, 60_000);

  it("004 RED: pre-import replay repeats on revision change and keeps post-load reconciliation", async () => {
    const { report, values } = await probe("session");
    const next = replacement(report);
    expect(report.handshakeEntered).toBe(true);
    expect(next.atImport.env.C26_SESSION).toBe(values.last);
    // Taken back in the session: the project's own value.
    expect(next.atImport.env.C26_REMOVED).toBe(values.removed);
    expect(report.handshakeEnvs).toBeGreaterThanOrEqual(2);
    expect(next.atImport.env.C26_POSTLOAD).toBeUndefined();
    expect(next.atRun.env.C26_POSTLOAD).toBe(values.postload);
    expect(report.postloadEnvs).toBeGreaterThanOrEqual(1);
  }, 60_000);

  it("missed-001 RED: direct host session updates notify with accumulated non-null secret history", async () => {
    const { report, values } = await probe("notifications");
    expect(report.rotated?.control).toBe(true);
    expect(report.rotated?.atRun.env.C26_SESSION).toBe(values.last);
    expect(report.synchronousNotification).toBe(true);
    expect(report.notifications).toHaveLength(2);
    const manifestValues = [values.manifest, values.shadow, values.shell, values.entry, values.removed, values.manifestSession];
    expect(new Set(report.notifications?.[0])).toEqual(new Set([...manifestValues, values.first]));
    expect(new Set(report.notifications?.[1])).toEqual(new Set([...manifestValues, values.first, values.second]));
  }, 60_000);
});
