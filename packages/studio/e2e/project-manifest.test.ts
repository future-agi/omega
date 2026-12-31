// Studio projects, end to end: the BUILT `omega dev` CLI as a real OS process serving a copy of the Studio
// fixture project (omega.studio.json with router, nested, team, guarded and broken), restarted between
// steps. Models: router and team use function models (deterministic) and are never called here; nested
// runs with no model at all. A preload in the server process records every socket it opens, and a real
// Chromium loads /docs; nothing may reach a non-loopback host.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, readdirSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runStudioShapeSuite, STUDIO_OPERATIONS, studioMountedOperations } from "@omega/studio-protocol";
import { linkStudioModules, WORKER_STARTUP_ENV } from "./project-node-modules.js";
import { devKeyIn } from "./dev-key-file.js";
import { spawnChild } from "./run-child.js";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const cli = path.join(repo, "packages", "cli", "dist", "index.js");
const shapeCli = path.join(repo, "packages", "studio-protocol", "dist", "conformance", "cli.js");
const fixture = path.join(repo, "packages", "studio", "fixtures", "studio-fixture");
const ENTRY_IDS = ["router", "nested", "team", "guarded", "broken", "slow-steps", "review-gate", "approval-pair", "state-edit", "wait-answer", "support", "checkout",
  "tree", "handoffs", "society", "support-tools"];
const SECRET = `studio-e2e-${randomBytes(12).toString("hex")}`;

interface Dev {
  readonly child: ChildProcess;
  readonly pid: number;
  readonly url: string;
  readonly stdout: () => string;
  readonly exited: Promise<{ readonly code: number | null; readonly signal: NodeJS.Signals | null }>;
}
interface Reply { readonly status: number; readonly type: string; readonly text: string; readonly body: any }

const children = new Set<ChildProcess>();
/** Every omega dev process this test started. */
const devPids = new Set<number>();
/** The worker each start forked: entry modules, tools and models run there. */
const workerPids = new Set<number>();
/** Each omega dev process's worker, by the omega dev pid. */
const workerOf = new Map<number, number>();
/**
 * Linux only: the sockets each worker held at its start, at its stop and at the end, read from outside it (/proc). G1 admits
 * only Studio's own tsx loader pair, with remapping excluded (module-scope.ts projectCoreNativeLaunch); every other preload,
 * including this recorder, stays refused in a worker startup.
 */
const workerSockets = new Map<number, Array<{ readonly when: string; readonly view?: ProcView; readonly error?: string }>>();
/** Every HTTP response body this test received from omega dev, for the final grep. */
const bodies: Array<{ readonly url: string; readonly text: string }> = [];
const stdouts: Array<() => string> = [];
/** Each omega dev start's token (from the link it printed), by its origin: every API request sends it. */
const tokens = new Map<string, string>();
let dir = "";
let project = "";
let netLog = "";
let preload = "";
let launcher = "";

const loopbackHost = (host: string) => /^(127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+|localhost|unix:.*)$/i.test(host.replace(/^\[|\]$/g, ""));

// The spawned CLI gets a temp HOME/XDG, no update check, no tracing and no provider credentials.
function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const dropped = /^(OTEL_|OMEGA_TRACE|FI_)|_API_KEY$|_TOKEN$|^GOOGLE_|^VERTEX|^ANTHROPIC|^OPENAI|^GEMINI|^STUDIO_FIXTURE_VAR$/;
  // Keep the runner's startup options out of this worker subject; tests opt in explicitly (project-node-modules.ts).
  const kept = Object.entries(process.env).filter(([name]) => !dropped.test(name) && !WORKER_STARTUP_ENV.test(name));
  return {
    ...Object.fromEntries(kept),
    HOME: path.join(dir, "home"), XDG_CONFIG_HOME: path.join(dir, "xdg-config"), XDG_DATA_HOME: path.join(dir, "xdg-data"),
    XDG_CACHE_HOME: path.join(dir, "xdg-cache"), XDG_STATE_HOME: path.join(dir, "xdg-state"), GIT_CONFIG_GLOBAL: path.join(dir, "gitconfig"),
    OMEGA_NO_UPDATE_CHECK: "1", OMEGA_FI_TRACING: "off", ...extra
  };
}

/** Starts `omega dev` in the project copy, with the socket recorder preloaded, waits for its URL, and notes its worker. */
async function startDev(): Promise<Dev> {
  const dev = await startDevProcess();
  const worker = (await call(`${dev.url}/studio/v1/info`)).body.worker;
  expect(worker).toMatchObject({ state: "ready" });
  workerPids.add(worker.pid as number);
  workerOf.set(dev.pid, worker.pid as number);
  sampleWorker(worker.pid as number, "start");
  return dev;
}

function startDevProcess(): Promise<Dev> {
  // The recorder loads in the omega dev process only, through a launcher module: a node --import flag would also reach
  // the Studio worker (spawn.ts forks it with the parent's execArgv). G1 admits only Studio's own tsx loader pair, with
  // remapping excluded, and refuses every other preload (module-scope.ts projectCoreNativeLaunch), including this recorder.
  // The launcher runs the built CLI as the main module with the same args.
  const args = [launcher, cli, "dev", "--port", "0"];
  const child = spawn(process.execPath, args, { cwd: project, env: childEnv({ STUDIO_NET_WATCH_LOG: netLog }), stdio: ["ignore", "pipe", "pipe"] });
  children.add(child);
  devPids.add(child.pid!);
  let out = "";
  let err = "";
  stdouts.push(() => out + err);
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on("close", (code, signal) => { children.delete(child); resolve({ code, signal }); });
  });
  return new Promise((resolve, reject) => {
    child.stdout!.on("data", (chunk) => {
      out += String(chunk);
      const url = out.match(/^Open (http:\/\/127\.0\.0\.1:\d+)\/(?:#t=|$)/m)?.[1];
      if (url !== undefined && out.includes("Runs are kept in")) {
        tokens.set(url, devKeyIn(project));
        resolve({ child, pid: child.pid!, url, stdout: () => out, exited });
      }
    });
    child.stderr!.on("data", (chunk) => { err += String(chunk); });
    void exited.then((exit) => reject(new Error(`omega dev exited ${exit.code ?? exit.signal} before listening: ${err}`)));
  });
}

async function stopDev(dev: Dev): Promise<void> {
  const worker = workerOf.get(dev.pid);
  if (worker !== undefined) sampleWorker(worker, "stop");
  dev.child.kill("SIGTERM");
  await dev.exited;
}

async function call(url: string, init?: RequestInit): Promise<Reply> {
  const headers = new Headers(init?.headers);
  headers.set("authorization", `Bearer ${tokens.get(new URL(url).origin) ?? ""}`);
  const response = await fetch(url, { ...init, headers });
  const text = await response.text();
  bodies.push({ url, text });
  const type = response.headers.get("content-type") ?? "";
  return { status: response.status, type, text, body: type.startsWith("application/json") ? JSON.parse(text) : undefined };
}

/** A recording fetch for the in-process shape suite, so its responses join the grep too. */
const recordingFetch: typeof fetch = async (input, init) => {
  const response = await fetch(input, init);
  if (!(response.headers.get("content-type") ?? "").startsWith("text/event-stream") || response.body === null) {
    bodies.push({ url: String(input), text: await response.clone().text() });
    return response;
  }
  // An event stream may never end (a thread stream stays open): record what passes through as the suite reads it.
  const record = { url: String(input), text: "" };
  bodies.push(record);
  const decoder = new TextDecoder();
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) { record.text += decoder.decode(chunk, { stream: true }); controller.enqueue(chunk); }
  }));
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
};

/** What a module declares, read by Node's own loader in the project (the loader omega dev uses). */
async function declared(moduleFile: string, exportName: string): Promise<any> {
  const script = `import(${JSON.stringify(pathToFileURL(moduleFile).href)}).then((m) => { const v = m[${JSON.stringify(exportName)}]; ` +
    "process.stdout.write(JSON.stringify(v.workflow ?? v)); });";
  const result = await spawnChild(process.execPath, ["--input-type=module", "-e", script], { cwd: project, env: childEnv(), encoding: "utf8" });
  if (result.status !== 0) throw new Error(`could not import ${moduleFile}: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

const orNull = (value: unknown) => value ?? null;
const declaredNodes = (workflow: any) => workflow.nodes.map((node: any) =>
  ({ id: node.id, kind: node.kind, label: orNull(node.label), description: orNull(node.description), config: orNull(node.config) }));
const declaredEdges = (workflow: any) => workflow.edges.map((edge: any) => ({
  id: edge.id, source: edge.source, target: edge.target, kind: orNull(edge.kind), label: orNull(edge.label),
  condition: orNull(edge.condition), config: orNull(edge.config)
}));
const projectedNodes = (graph: any) => graph.nodes.map((node: any) =>
  ({ id: node.id, kind: node.kind, label: node.label, description: node.description, config: node.config }));
const projectedEdges = (graph: any) => graph.edges.map((edge: any) => ({
  id: edge.id, source: edge.source, target: edge.target, kind: edge.kind, label: edge.label, condition: edge.condition, config: edge.config
}));

interface ProcSocket { readonly table: string; readonly local: string; readonly remote: string; readonly localPort: number; readonly remoteLoopbackOrUnset: boolean }

/** What one look at a process shows: its internet sockets, how many socket fds it holds, and fds whose link could not be read. */
interface ProcView { readonly sockets: readonly ProcSocket[]; readonly socketFds: number; readonly unreadableFds: number }

/** The internet sockets a process holds, read from outside it (Linux /proc): its socket fds, matched by inode in the tables. */
function procSockets(pid: number): ProcView {
  let unreadableFds = 0;
  const inodes = new Set(readdirSync(`/proc/${pid}/fd`).flatMap((fd) => {
    try {
      const match = /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${pid}/fd/${fd}`));
      return match === null ? [] : [match[1]!];
    } catch { unreadableFds++; return []; }
  }));
  const sockets: ProcSocket[] = [];
  for (const table of ["tcp", "tcp6", "udp", "udp6"]) {
    for (const row of readFileSync(`/proc/${pid}/net/${table}`, "utf8").trim().split("\n").slice(1)) {
      const fields = row.trim().split(/\s+/);
      if (!inodes.has(fields[9]!)) continue;
      const local = procAddress(fields[1]!);
      const remote = procAddress(fields[2]!);
      sockets.push({ table, local: local.text, remote: remote.text, localPort: local.port, remoteLoopbackOrUnset: remote.loopback || remote.unset });
    }
  }
  return { sockets, socketFds: inodes.size, unreadableFds };
}

/** A /proc/net address: hex, each 32-bit word in host (little-endian) byte order, then ":" and the port in hex. */
function procAddress(hex: string): { text: string; port: number; loopback: boolean; unset: boolean } {
  const [address, portHex] = hex.split(":") as [string, string];
  const raw = address.match(/../g)!.map((pair) => parseInt(pair, 16));
  const bytes: number[] = [];
  for (let index = 0; index < raw.length; index += 4) bytes.push(...raw.slice(index, index + 4).reverse());
  const port = parseInt(portHex, 16);
  const unset = bytes.every((byte) => byte === 0) && port === 0;
  if (bytes.length === 4) return { text: `${bytes.join(".")}:${port}`, port, loopback: bytes[0] === 127, unset };
  const groups = Array.from({ length: 8 }, (_, index) => ((bytes[index * 2]! << 8) | bytes[index * 2 + 1]!).toString(16));
  const loopback = (bytes.slice(0, 15).every((byte) => byte === 0) && bytes[15] === 1) ||
    (bytes.slice(0, 10).every((byte) => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff && bytes[12] === 127);
  return { text: `[${groups.join(":")}]:${port}`, port, loopback, unset };
}

/** Records the sockets a worker holds now (Linux only); a failed read is recorded, never dropped. */
function sampleWorker(pid: number, when: string): void {
  if (process.platform !== "linux") return;
  const samples = workerSockets.get(pid) ?? [];
  try { samples.push({ when, view: procSockets(pid) }); } catch (error) { samples.push({ when, error: String(error) }); }
  workerSockets.set(pid, samples);
}

function netEvents(): Array<{ kind: string; host?: string; port?: number; pid?: number }> {
  return existsSync(netLog) ? readFileSync(netLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
}

function fingerprints(list: any): Record<string, string | null> {
  return Object.fromEntries(list.entries.map((entry: any) => [entry.id, entry.fingerprint]));
}

const PRELOAD = `// Records every socket this process connects and every DNS lookup it makes (the W2a no-network check).
import dns from "node:dns";
import { appendFileSync } from "node:fs";
import net from "node:net";
const write = (event) => appendFileSync(process.env.STUDIO_NET_WATCH_LOG, JSON.stringify(event) + "\\n");
write({ kind: "preload", pid: process.pid });
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const options = first !== null && typeof first === "object" ? first : { port: first, host: typeof args[1] === "string" ? args[1] : undefined };
  // fetch passes \`path: null\` beside host and port; only a non-empty string path is a unix socket.
  const unix = typeof options.path === "string" && options.path !== "";
  write({ kind: "connect", pid: process.pid, host: unix ? "unix:" + options.path : String(options.host ?? "localhost"),
    port: options.port === undefined || options.port === null ? null : Number(options.port) });
  return connect.apply(this, args);
};
for (const target of [dns, dns.promises]) {
  const lookup = target.lookup;
  target.lookup = function (hostname, ...rest) {
    write({ kind: "dns", pid: process.pid, host: String(hostname) });
    return lookup.call(this, hostname, ...rest);
  };
}
`;

let dev: Dev;

beforeAll(async () => {
  for (const file of [cli, shapeCli]) {
    if (!existsSync(file)) throw new Error(`This e2e drives built code; build it first (pnpm --filter @omega/cli build): ${file} is missing`);
  }
  dir = realpathSync(await mkdtemp(path.join(tmpdir(), "omega-studio-w2a-")));
  project = path.join(dir, "project");
  cpSync(fixture, project, { recursive: true });
  // The copy resolves @omega/core (and each package the fixture in the repo resolves) through the layout G1 admits.
  linkStudioModules(project);
  const manifestFile = path.join(project, "omega.studio.json");
  const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
  manifest.entries.find((entry: any) => entry.id === "nested").env.STUDIO_FIXTURE_VAR = SECRET;
  writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
  netLog = path.join(dir, "net-watch.jsonl");
  preload = path.join(dir, "net-watch.mjs");
  writeFileSync(preload, PRELOAD);
  launcher = path.join(dir, "dev-launcher.mjs");
  writeFileSync(launcher, `import ${JSON.stringify(pathToFileURL(preload).href)};\nprocess.argv.splice(1, 1);\nawait import(${JSON.stringify(pathToFileURL(cli).href)});\n`);
  dev = await startDev();
}, 60_000);

afterAll(async () => {
  for (const child of children) child.kill("SIGKILL");
  if (dir !== "") await rm(dir, { recursive: true, force: true });
});

describe("omega dev serves a project (built CLI, function model (deterministic))", () => {
  it("lists every entry before any run; broken shows its named load error while router serves", async () => {
    expect(dev.stdout()).toContain("Omega Studio · running on this machine");
    expect(dev.stdout()).toContain('broken did not load: Entry "broken" needs the package "@omega-fixture/not-installed"');
    expect((await call(`${dev.url}/studio/v1/runs`)).body.runs).toEqual([]);
    const list = await call(`${dev.url}/studio/v1/entries`);
    expect(list.status).toBe(200);
    expect(list.body.entries.map((entry: any) => [entry.id, entry.status])).toEqual(ENTRY_IDS.map((id) => [id, id === "broken" ? "error" : "ready"]));
    const broken = list.body.entries.find((entry: any) => entry.id === "broken");
    expect(broken.loadError).toEqual({
      code: "missing_dependency",
      message: 'Entry "broken" needs the package "@omega-fixture/not-installed", which is not installed in this project (imported from ./entries/broken.ts).',
      hint: "Install it (for example `pnpm add @omega-fixture/not-installed` or `npm install @omega-fixture/not-installed`), then save the file again or restart omega dev."
    });
    expect(broken.fingerprint).toBeNull();
    expect(list.body.entries.find((entry: any) => entry.id === "router")).toMatchObject({ kind: "workflow", runnable: true, default: true });
    expect(list.body.entries.find((entry: any) => entry.id === "team")).toMatchObject({ kind: "team", runnable: true });
    const refused = (await call(`${dev.url}/studio/v1/entries/broken/graph`)).body.error;
    expect(refused).toMatchObject({ code: "entry_unavailable", details: { loadError: broken.loadError } });
    const info = (await call(`${dev.url}/studio/v1/info`)).body;
    expect(info).toMatchObject({
      protocol: "studio-protocol/1.0", server: { name: "omega dev" },
      project: { name: "studio-fixture", source: "manifest", entries: ENTRY_IDS.length, loadErrors: 1 },
      store: { kind: "sqlite", location: path.join(project, ".omega", "studio", "studio.sqlite") }, tracing: { futureAgi: "off" }
    });
  }, 30_000);

  it("router's graph nodes, edges and conditions equal the module's declaration (never run)", async () => {
    const declaration = await declared(path.join(fixture, "entries", "router.ts"), "workflow");
    const graph = (await call(`${dev.url}/studio/v1/entries/router/graph`)).body;
    expect(projectedNodes(graph)).toEqual(declaredNodes(declaration));
    expect(projectedEdges(graph)).toEqual(declaredEdges(declaration));
    expect(graph.edges.filter((edge: any) => edge.condition !== null).map((edge: any) => edge.condition)).toEqual([
      { path: "output.content", equals: '{"route":"fast"}' }, { path: "output.content", equals: '{"route":"slow"}' }
    ]);
    expect([graph.entryNodeIds, graph.outputNodeId]).toEqual([declaration.entryNodeIds, declaration.outputNodeId]);
    const team = (await call(`${dev.url}/studio/v1/entries/team/graph`)).body;
    expect(projectedEdges(team)).toEqual(declaredEdges(await declared(path.join(fixture, "entries", "team.ts"), "team")));
  }, 30_000);

  it("nested?xray=1 shows child nodes namespaced under their parent; xray=0 collapses them with a count", async () => {
    const collapsed = (await call(`${dev.url}/studio/v1/entries/nested/graph?xray=0`)).body;
    expect(collapsed.nodes.map((node: any) => node.id)).toEqual(["input", "research", "final"]);
    expect(collapsed.nodes[1].subgraph).toMatchObject({ workflowId: "research", expanded: false, nodeCount: 4, totalNodeCount: 7 });
    expect(collapsed.issues.filter((issue: any) => issue.code === "xray_depth_cut").map((issue: any) => issue.nodeId)).toEqual(["research"]);
    const one = (await call(`${dev.url}/studio/v1/entries/nested/graph?xray=1`)).body;
    expect(one.nodes.filter((node: any) => node.parentId === "research").map((node: any) => node.id))
      .toEqual(["research:input", "research:echo", "research:deep", "research:done"]);
    expect(one.nodes.find((node: any) => node.id === "research:deep").subgraph).toMatchObject({ expanded: false, nodeCount: 3 });
    expect(one.nodes.some((node: any) => node.id.startsWith("research:deep:"))).toBe(false);
    expect(one.issues.filter((issue: any) => issue.code === "xray_depth_cut").map((issue: any) => issue.nodeId)).toEqual(["research:deep"]);
    const all = (await call(`${dev.url}/studio/v1/entries/nested/graph?xray=true`)).body;
    expect(all.nodes.filter((node: any) => node.parentId === "research:deep").map((node: any) => node.id))
      .toEqual(["research:deep:input", "research:deep:note", "research:deep:done"]);
    expect((await call(`${dev.url}/studio/v1/entries/nested/graph?xray=-1`)).status).toBe(400);
  }, 30_000);

  it("schemas are the declared ones, null when absent", async () => {
    const router = (await call(`${dev.url}/studio/v1/entries/router/schemas`)).body;
    expect(router).toMatchObject({ input: { source: "manifest", schema: { required: ["question"] } }, output: null, state: null, tools: [] });
    const nested = (await call(`${dev.url}/studio/v1/entries/nested/schemas`)).body;
    expect(nested.input).toBeNull();
    expect(nested.tools).toEqual([expect.objectContaining({ name: "echo_env", nodeIds: ["research:echo"] })]);
  }, 30_000);

  it("a tool that echoes STUDIO_FIXTURE_VAR sees the manifest value; the response shows it redacted", async () => {
    const body = '{"entry":"nested","input":"go"}';
    const run = await call(`${dev.url}/studio/v1/runs`, { method: "POST", headers: { "content-type": "application/json" }, body });
    expect(run.status).toBe(200);
    expect(run.body.status).toBe("succeeded");
    const echo = run.body.steps.find((step: any) => step.nodeId === "research").output;
    expect(echo).toMatchObject({ name: "echo_env", ok: true, content: { name: "STUDIO_FIXTURE_VAR", value: "[redacted]" } });
    await call(`${dev.url}/studio/v1/runs/${encodeURIComponent(run.body.id)}`);
    await call(`${dev.url}/studio/v1/runs/${encodeURIComponent(run.body.id)}/stream`);
    // What the tool really returned is in the core record on disk (this machine only), straight from SQLite.
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: new (file: string, options: object) => any };
    const db = new DatabaseSync(path.join(project, ".omega", "studio", "studio.sqlite"), { readOnly: true });
    try {
      const row = db.prepare("SELECT payload_json FROM omega_workflow_runs WHERE id = ?").get(run.body.id) as { payload_json: string };
      expect(row.payload_json).toContain(`"value":"${SECRET}"`);
    } finally { db.close(); }
  }, 30_000);

  it("the shape suite validates every response and reports only the unexercised real deployment statuses", async () => {
    const token = tokens.get(dev.url)!;
    // Project mode has a real deploy adapter; conformance must not start it to cover these statuses.
    const gaps = ["startDeploy 202", "startDeploy 409", "getDeployToken 200"];
    // Memory writes need a disposable record on a run, which the general shape command does not create: it reports them
    // as not exercised (n/a), never as failures. Everything else, chat writes included, must be exercised here.
    const notApplicable = [...["deleteRunMemory", "updateRunMemory"].flatMap((operation) => [200, 409, 422].map((status) => `${operation} ${status}`)),
      ...[201, 409, 422].map((status) => `createRunMemory ${status}`),
      // The orchestration-script run event cap (409) needs 64 events on one run; the script-runs test exercises it.
      "appendScriptRunEvent 409",
      // A bulk cancel's deadline needs an injected slow cancel; a breakpoint 422 needs a saved node id no run read exposes.
      "cancelRuns 503", "listThreadSubgraphCheckpoints 200", "cancelRun 202", "cancelRun 503", "putRunBreakpoints 422", "getThreadState 502", "getThreadHistory 502", "getChatSessionTranscript 200"];
    // Asynchronous, not spawnSync: the run model pass takes seconds, and a blocked event loop would let the
    // server close this process's idle keep-alive sockets before the next fetch could notice.
    const args = [shapeCli, "shape", "--base-url", dev.url, "--token", token];
    const result = await new Promise<{ status: number | null; stdout: string }>((resolve, reject) => {
      execFile(process.execPath, args, { env: childEnv(), encoding: "utf8" }, (error, stdout) => {
        if (error !== null && typeof error.code !== "number") reject(error);
        else resolve({ status: error === null ? 0 : Number(error.code), stdout });
      });
    });
    // Collect the leak corpus before CLI assertions so output regressions cannot skip it.
    const report = await runStudioShapeSuite({ baseUrl: dev.url, token, fetch: recordingFetch });
    expect(result.stdout).toMatch(/\nshape suite FAILED: \d+ responses checked\n$/);
    expect(result.status).toBe(1);
    expect(result.stdout.split("\n").filter((line) => line.startsWith("FAIL"))).toEqual(gaps.map((gap) => `FAIL not exercised: ${gap}`));
    // The fixture's `support` agent can chat, so every chat write is exercised here; only the memory writes are not.
    expect(result.stdout.split("\n").filter((line) => line.startsWith("n/a"))).toEqual(notApplicable.map((gap) => `n/a  not exercised on this server: ${gap}`));
    expect(report.checks.filter((check) => !check.ok)).toEqual([]);
    expect(report.uncovered).toEqual(gaps);
    expect(report.ok).toBe(false);
    expect(report.notApplicable).toEqual(notApplicable);
    expect(report.checks.length).toBeGreaterThan(ENTRY_IDS.length * 5);
  }, 120_000);

  it("/docs loads in Chromium with zero non-loopback requests", async () => {
    // Playwright is installed for the browser tools package; this wave borrows it from there.
    const { chromium } = createRequire(path.join(repo, "packages", "browser-tools-provider", "package.json"))("playwright");
    const browser = await chromium.launch({ headless: true });
    try {
      const context = await browser.newContext();
      const loopback: string[] = [];
      const elsewhere: string[] = [];
      await context.route("**/*", (route: any) => {
        const url = new URL(route.request().url());
        if (loopbackHost(url.hostname)) { loopback.push(url.href); return route.continue(); }
        elsewhere.push(url.href);
        return route.abort();
      });
      const page = await context.newPage();
      const response = await page.goto(`${dev.url}/docs`);
      expect(response.status()).toBe(200);
      expect(await page.title()).toBe("Omega Studio API");
      expect(await page.locator("article.op").count()).toBe(STUDIO_OPERATIONS.length + studioMountedOperations().length);
      await page.getByText("StudioGraphDocument", { exact: true }).first().click();
      expect(elsewhere).toEqual([]);
      expect(loopback).toEqual([`${dev.url}/docs`]);
      bodies.push({ url: `${dev.url}/docs (rendered)`, text: await page.content() });
    } finally { await browser.close(); }
  }, 60_000);

  it("with Future AGI tracing off, omega dev opens no outbound socket (the recorder is proven on a known connect)", async () => {
    const events = netEvents().filter((event) => event.pid === dev.pid);
    expect(events[0]).toEqual({ kind: "preload", pid: dev.pid });
    const outbound = events.filter((event) => event.kind !== "preload" && !loopbackHost(event.host ?? ""));
    expect(outbound).toEqual([]);
    // Known positive: the same preload in another process records a fetch to this server.
    const script = `fetch(${JSON.stringify(`${dev.url}/studio/v1/info`)}).then((r) => r.text())`;
    const probe = await spawnChild(process.execPath, ["--import", pathToFileURL(preload).href, "-e", script], {
      env: childEnv({ STUDIO_NET_WATCH_LOG: netLog }), encoding: "utf8"
    });
    expect(probe.status).toBe(0);
    const port = Number(new URL(dev.url).port);
    expect(netEvents().filter((event) => event.pid !== dev.pid)).toContainEqual(expect.objectContaining({ kind: "connect", host: "127.0.0.1", port }));
    // A second look from outside the process: every internet socket it holds is on a loopback address.
    const lsof = await spawnChild("lsof", ["-nP", "-a", "-p", String(dev.pid), "-i"], { encoding: "utf8" });
    // lsof ships with macOS; elsewhere it may be absent, and the in-process recorder above is the gate.
    if (process.platform === "darwin") expect(lsof.error).toBeUndefined();
    if (lsof.error === undefined) {
      const sockets = lsof.stdout.trim().split("\n").slice(1).map((line) => line.trim().split(/\s+/).slice(8).join(" "));
      expect(sockets.length).toBeGreaterThan(0);
      for (const socket of sockets) expect(socket, socket).toMatch(/^(127\.0\.0\.1|\[::1\]|localhost):\d+/);
    }
  }, 30_000);

  it("fake-detector: the fingerprint is stable across two starts and follows a module edit made between starts", async () => {
    const before = fingerprints((await call(`${dev.url}/studio/v1/entries`)).body);
    const routerBefore = (await call(`${dev.url}/studio/v1/entries/router/graph`)).body;
    await stopDev(dev);
    dev = await startDev();
    expect(fingerprints((await call(`${dev.url}/studio/v1/entries`)).body)).toEqual(before);
    expect((await call(`${dev.url}/studio/v1/entries/router/graph`)).body).toEqual(routerBefore);
    await stopDev(dev);
    // Edit the copy: router's slow lane gets a new label and condition; nested gets a comment only.
    const routerFile = path.join(project, "entries", "router.ts");
    const source = readFileSync(routerFile, "utf8");
    const edited = source.replace('decisionStep("slow", { label: "Slow lane" })', 'decisionStep("slow", { label: "Careful lane" })')
      .replace('JSON.stringify({ route: "slow" })', 'JSON.stringify({ route: "careful" })');
    expect(edited).not.toBe(source);
    writeFileSync(routerFile, edited);
    const nestedFile = path.join(project, "entries", "nested.ts");
    writeFileSync(nestedFile, `${readFileSync(nestedFile, "utf8")}\n// A comment changes no declaration.\n`);
    dev = await startDev();
    const after = fingerprints((await call(`${dev.url}/studio/v1/entries`)).body);
    expect(after.router).not.toBe(before.router);
    expect({ ...after, router: null }).toEqual({ ...before, router: null });
    const graph = (await call(`${dev.url}/studio/v1/entries/router/graph`)).body;
    expect(graph.fingerprint).toBe(after.router);
    expect(graph.nodes.find((node: any) => node.id === "slow").label).toBe("Careful lane");
    expect(graph.edges.find((edge: any) => edge.id === "route-slow").condition).toEqual({ path: "output.content", equals: '{"route":"careful"}' });
    const declaration = await declared(routerFile, "workflow");
    expect(projectedNodes(graph)).toEqual(declaredNodes(declaration));
    expect(projectedEdges(graph)).toEqual(declaredEdges(declaration));
  }, 90_000);

  it("no HTTP response body and no line omega dev printed contains the manifest env value", () => {
    const escaped = JSON.stringify(SECRET).slice(1, -1);
    expect(bodies.length).toBeGreaterThan(50);
    const leaks = bodies.filter((item) => item.text.includes(SECRET) || item.text.includes(escaped)).map((item) => item.url);
    expect(leaks).toEqual([]);
    for (const output of stdouts) expect(output()).not.toContain(SECRET);
  });

  it("no omega dev process this test started, through every step and restart, connected anywhere but loopback", () => {
    const events = netEvents().filter((event) => event.pid !== undefined && devPids.has(event.pid));
    expect(new Set(events.filter((event) => event.kind === "preload").map((event) => event.pid))).toEqual(devPids);
    expect(devPids.size).toBe(3);
    expect(events.filter((event) => event.kind !== "preload" && !loopbackHost(event.host ?? ""))).toEqual([]);
  });

  // Weaker than a recorder (disclosed): each worker is sampled from outside at its start, its stop and the end, so a socket it
  // opened and closed between two samples is not seen, and an unconnected socket (remote unset) passes whatever it later sends
  // to. G1 admits no preload in a worker startup, so no recorder runs there.
  it.skipIf(process.platform !== "linux")("no worker those starts forked (where entry modules, tools and models run) held a socket to anywhere but loopback (skip: requires Linux /proc)", () => {
    expect(workerPids.size).toBe(3);
    for (const pid of workerPids) expect(devPids.has(pid)).toBe(false);
    sampleWorker(workerOf.get(dev.pid)!, "end");
    // Known positive: the same reader finds omega dev's own listening socket on its loopback port.
    expect(procSockets(dev.pid).sockets.some((socket) => socket.table.startsWith("tcp") && socket.localPort === Number(new URL(dev.url).port))).toBe(true);
    // Known controls for the address classifier: a non-loopback peer is flagged; loopback v4/v6 and v4-mapped are not.
    expect(procAddress("08080808:0035")).toMatchObject({ text: "8.8.8.8:53", loopback: false, unset: false });
    expect(procAddress("0100007F:1F90")).toMatchObject({ text: "127.0.0.1:8080", loopback: true });
    expect(procAddress("00000000000000000000000001000000:1F90")).toMatchObject({ loopback: true, unset: false });
    expect(procAddress("0000000000000000FFFF00000100007F:0050")).toMatchObject({ loopback: true });
    expect(procAddress("B80D0120000000000000000001000000:01BB")).toMatchObject({ text: "[2001:db8:0:0:0:0:0:1]:443", loopback: false, unset: false });
    expect(procAddress("00000000:0000")).toMatchObject({ unset: true });
    for (const pid of workerPids) {
      const samples = workerSockets.get(pid) ?? [];
      expect(samples.map((sample) => sample.when)[0], String(pid)).toBe("start");
      expect(samples.length, String(pid)).toBeGreaterThanOrEqual(2);
      expect(samples.filter((sample) => sample.error !== undefined)).toEqual([]);
      // Every look saw the worker's own IPC socket (a non-vacuous read) and no fd link it could not read.
      for (const sample of samples) expect({ when: sample.when, fds: (sample.view?.socketFds ?? 0) > 0, unreadable: sample.view?.unreadableFds }, String(pid)).toEqual({ when: sample.when, fds: true, unreadable: 0 });
      const outside = samples.flatMap((sample) => (sample.view?.sockets ?? []).filter((socket) => !socket.remoteLoopbackOrUnset)
        .map((socket) => `${sample.when} ${socket.table} ${socket.local} -> ${socket.remote}`));
      expect(outside).toEqual([]);
    }
  });

  it("the fixture's entry modules (the project code a worker runs) import no network module", () => {
    const entries = path.join(fixture, "entries");
    const files = readdirSync(entries).filter((name) => /\.(?:ts|mts|cts|js|mjs|cjs)$/.test(name));
    expect(files.length).toBeGreaterThan(0);
    const network = /(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)["'](?:node:)?(?:net|http|https|http2|dns|dns\/promises|tls|dgram|undici)["']|\bfetch\s*\(|\bnew\s+(?:WebSocket|EventSource)\b/;
    // Known positives: each spelling the check is meant to see.
    for (const sample of ['import net from "node:net";', 'await import("https")', 'require("undici")', 'await fetch(url)', 'new WebSocket(url)']) expect(network.test(sample), sample).toBe(true);
    expect(files.filter((name) => network.test(readFileSync(path.join(entries, name), "utf8")))).toEqual([]);
  });
});
