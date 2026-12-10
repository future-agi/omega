#!/usr/bin/env node
// The omega-bridge/1 conformance suite (ANY-HARNESS-r2 "Acceptance by run", C1-C8, C8 locally). It deploys a sample
// unchanged with `omega deploy --local-docker` and drives the deployment with the in-repo connect()
// (packages/sdk/src/remote/client.ts), then deploys revision 2 (C7) and a revision whose second agent fails to import
// (C8). It needs Docker and a built workspace (pnpm build). Nothing runs as root in the container; no flag adds privilege.
//
//   node packages/studio-adapter-bridge/conformance/run.mjs --omega packages/cli/dist/index.js \
//     [--sample <dir>] [--variant <dir>] [--entry agent] [--broken billing_agent] [--name bridge-conformance] \
//     [--port 18123] [--secret NAME]... [--out <file.json>] [--keep]
//
// Prints one JSON report (also to --out) and exits 0 only when every check passed. Model keys are passed by name only
// (--secret ANTHROPIC_API_KEY); without one the sample answers with its framework's own test model.
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connect } from "@omega/sdk";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const option = (name, fallback) => { const at = args.indexOf(name); return at < 0 ? fallback : args[at + 1]; };
const options = (name) => args.flatMap((arg, index) => (arg === name && args[index + 1] !== undefined ? [args[index + 1]] : []));
const omega = option("--omega");
if (omega === undefined) { process.stderr.write("--omega <path to the built omega CLI entry, e.g. packages/cli/dist/index.js> is required\n"); process.exit(2); }
const sample = path.resolve(option("--sample", path.join(HERE, "..", "fixtures", "pydantic-ai")));
const variant = path.resolve(option("--variant", path.join(HERE, "..", "fixtures", "pydantic-ai-two-agents")));
const ENTRY = option("--entry", "agent");
const BROKEN = option("--broken", "billing_agent");
const NAME = option("--name", "bridge-conformance");
const PORT = option("--port", "18123");
const SECRETS = options("--secret");
const OUT = option("--out");
const KEEP = args.includes("--keep");
const SLOW = "Please answer slowly.";

const work = path.join(mkdtempSync(path.join(tmpdir(), "omega-bridge-conformance-")), path.basename(sample));
cpSync(sample, work, { recursive: true });
const report = {
  protocol: "omega-bridge/1", sample, work, name: NAME, checks: [], timeToFirstTokenMs: { cold: null, warm: null }, unchanged: null,
  deploys: [], runtimeProbe: null, ok: false
};
const check = (id, ok, detail, startedAt) => { report.checks.push({ check: id, ok: Boolean(ok), detail, ms: Date.now() - startedAt }); };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** sha256 of every file outside .omega/, by path relative to `root`. */
function digests(root) {
  const out = {};
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (dir === root && name === ".omega") continue;
      const file = path.join(dir, name);
      if (statSync(file).isDirectory()) walk(file);
      else out[path.relative(root, file)] = createHash("sha256").update(readFileSync(file)).digest("hex");
    }
  };
  walk(root);
  return out;
}

/** The last `count` lines of `text`, for the report (a deploy's own output, which already names no value). */
const tail = (text, count = 120) => String(text ?? "").trimEnd().split("\n").slice(-count);

async function deploy() {
  const started = Date.now();
  // Replacing the server closes existing SDK connections. Keep this event loop running so it can
  // observe those closes while the CLI deploys, rather than reuse an unprocessed stale connection.
  const result = await new Promise((resolve) => {
    execFile(process.execPath, [
      omega, "deploy", "--project", work, "--local-docker", "--name", NAME, "--port", PORT, "--json", "--timeout", "600",
      ...SECRETS.flatMap((name) => ["--secret", name])
    ], { encoding: "utf8", timeout: 45 * 60_000, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ status: error === null ? 0 : typeof error.code === "number" ? error.code : null, stdout, stderr });
    });
  });
  let deployed;
  try { deployed = JSON.parse(result.stdout); } catch { deployed = undefined; }
  // Every deploy's own output is kept: a failed revision's container output is in its stderr ("Container output:").
  report.deploys.push({ code: result.status, ms: Date.now() - started, stdout: tail(result.stdout), stderr: tail(result.stderr) });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr, deployed, startedAt: started };
}

// Where the runtime image's @omega packages really are, and which of them the protected worker's installed-runtime
// root holds (packages/studio/src/worker/installed-runtime.ts: the studio package's own directory, or the workspace
// root when that directory is packages/<name> beside pnpm-workspace.yaml). Read inside the runtime image, with no
// network and as its own unprivileged user; nothing is written. It tells a bootstrap POLICY_DENIED's module apart.
const PROBE = String.raw`
const fs = require("fs"), path = require("path");
const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
const inside = (root, p) => { const rel = path.relative(root, p); return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel)); };
const top = "/srv/omega/node_modules/@omega";
const studio = real(path.join(top, "studio"));
let root = studio;
if (studio !== null) {
  const parent = path.dirname(studio), workspace = path.dirname(parent);
  if (path.basename(parent) === "packages" && fs.existsSync(path.join(workspace, "pnpm-workspace.yaml"))) root = real(workspace);
}
const out = { runtimeRoot: root, workerEntry: real(path.join(top, "studio", "dist", "worker", "worker-main.js")), top: {}, resolvedFrom: {}, store: [] };
for (const name of fs.existsSync(top) ? fs.readdirSync(top).sort() : []) {
  const at = real(path.join(top, name));
  out.top[name] = { real: at, insideRuntimeRoot: at !== null && root !== null && inside(root, at) };
}
for (const from of ["studio", "studio-adapter-bridge", "studio-adapter-omega-agents"]) {
  const base = out.top[from] === undefined ? null : out.top[from].real;
  if (base === null) continue;
  const deps = {};
  for (const dep of ["core", "studio-protocol", "studio-adapter-bridge", "studio-adapter-omega-agents", "agent-harness"]) {
    const at = real(path.join(path.dirname(path.dirname(base)), "@omega", dep));
    if (at !== null) deps[dep] = { real: at, insideRuntimeRoot: root !== null && inside(root, at) };
  }
  out.resolvedFrom[from] = deps;
}
const store = "/srv/omega/node_modules/.pnpm";
if (fs.existsSync(store)) out.store = fs.readdirSync(store).filter((name) => name.startsWith("@omega+")).sort();
process.stdout.write(JSON.stringify(out));
`;

function probeRuntime(image = "omega-serve-runtime:local") {
  const result = spawnSync("docker", ["run", "--rm", "--network", "none", "--entrypoint", "node", image, "-e", PROBE],
    { encoding: "utf8", timeout: 2 * 60_000, maxBuffer: 16 * 1024 * 1024 });
  let found;
  try { found = JSON.parse(result.stdout); } catch { found = undefined; }
  report.runtimeProbe = { image, code: result.status, ...(found === undefined ? { stdout: tail(result.stdout, 40), stderr: tail(result.stderr, 40) } : found) };
}

function client(deployed) {
  const tokenFile = deployed?.tokenFile ?? path.join(work, ".omega", "deploy", "local", NAME, "token");
  return { agent: connect(deployed?.url ?? `http://127.0.0.1:${PORT}`, { token: readFileSync(tokenFile, "utf8").trim() }), url: deployed?.url ?? `http://127.0.0.1:${PORT}` };
}

async function firstToken(agent, threadId, input) {
  const started = Date.now();
  const stream = await agent.runs.stream({ input, entry: ENTRY }, { threadId, streamMode: ["messages", "updates", "values"] });
  let first = null; let messages = 0; let values = 0;
  for await (const part of stream) {
    const frame = part.data;
    if (part.event === "messages" && typeof frame?.data?.text === "string" && frame.data.text !== "") { messages += 1; first ??= Date.now() - started; }
    if (part.event === "values") values += 1;
    if (part.event === "studio.end") break;
  }
  stream.close();
  return { first, messages, values };
}

async function waitFor(read, until, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (until(value) || Date.now() > deadline) return value;
    await sleep(100);
  }
}

const before = digests(work);
let threadC2;
try {
  // Revision 1, cold.
  const first = await deploy();
  // Read once the runtime image exists (the deploy builds it), whatever the deploy did.
  probeRuntime();
  if (first.code !== 0) throw new Error(`omega deploy (revision 1) exited ${first.code}: ${first.stderr.trim().split("\n").slice(-5).join(" | ")} (the whole output is in deploys[0])`);
  let { agent, url } = client(first.deployed);

  let at = Date.now();
  const entries = await agent.entries();
  const health = await fetch(`${url}/health`);
  check("C1", entries.entries.length > 0 && entries.entries.every((entry) => entry.status === "ready") && health.status === 200,
    { entries: entries.entries.map((entry) => ({ id: entry.id, status: entry.status })), health: health.status }, at);

  at = Date.now();
  const thread = await agent.threads.create({});
  threadC2 = thread.id;
  const turn1 = await agent.runs.wait({ input: "My name is Ada.", entry: ENTRY }, { threadId: threadC2 });
  const turn2 = await agent.runs.wait({ input: "What did I say first?" }, { threadId: threadC2 });
  check("C2", turn1.status === "succeeded" && turn2.status === "succeeded" && JSON.stringify(turn2.output).includes("Ada"), { turn1: turn1.output, turn2: turn2.output }, at);

  at = Date.now();
  const streamed = await firstToken(agent, (await agent.threads.create({})).id, "Hello.");
  report.timeToFirstTokenMs.cold = streamed.first === null ? null : Date.now() - first.startedAt;
  check("C3", streamed.messages >= 1 && streamed.values >= 1, streamed, at);

  at = Date.now();
  const slow = await agent.runs.create({ input: SLOW, entry: ENTRY }, { threadId: (await agent.threads.create({})).id });
  await waitFor(() => agent.runs.get(slow.id), (run) => run.status === "running", 10_000);
  const cancelAt = Date.now();
  await agent.runs.cancel(slow.id);
  const cancelled = await waitFor(() => agent.runs.get(slow.id), (run) => run.status === "cancelled", 5_000);
  check("C4", cancelled.status === "cancelled" && Date.now() - cancelAt <= 5_000, { status: cancelled.status, withinMs: Date.now() - cancelAt }, at);

  at = Date.now();
  const busy = (await agent.threads.create({})).id;
  const running = await agent.runs.create({ input: SLOW, entry: ENTRY }, { threadId: busy });
  const queued = await agent.runs.create({ input: "And then?", entry: ENTRY, multitaskStrategy: "enqueue" }, { threadId: busy });
  const queuedDone = await agent.runs.join(queued.id);
  const runningDone = await agent.runs.join(running.id);
  check("C5", queued.status === "queued" && queuedDone.status === "succeeded" && runningDone.status === "succeeded",
    { queuedAtStart: queued.status, queued: queuedDone.status, first: runningDone.status }, at);

  at = Date.now();
  const background = await agent.runs.create({ input: "In the background.", entry: ENTRY });
  const joined = await agent.runs.join(background.id);
  check("C6", ["running", "queued", "succeeded"].includes(background.status) && joined.status === "succeeded", { started: background.status, joined: joined.status }, at);

  // Revision 2, warm: the same files deployed again; the thread's state is on the deployment's volume.
  at = Date.now();
  const second = await deploy();
  ({ agent, url } = client(second.deployed));
  const turn3 = second.code === 0 ? await agent.runs.wait({ input: "And my name?" }, { threadId: threadC2 }) : undefined;
  check("C7", second.code === 0 && second.deployed?.revision === 2 && turn3?.status === "succeeded" && JSON.stringify(turn3.output).includes("Ada"),
    { deploy: second.code, revision: second.deployed?.revision ?? null, turn3: turn3?.output ?? null, stderr: second.code === 0 ? null : second.stderr.trim().split("\n").slice(-5) }, at);
  if (second.code === 0) {
    const warm = await firstToken(agent, (await agent.threads.create({})).id, "Hello again.");
    report.timeToFirstTokenMs.warm = warm.first === null ? null : Date.now() - second.startedAt;
  }
  const after = digests(work);
  report.unchanged = { same: JSON.stringify(before) === JSON.stringify(after), before, after };

  // Revision 3: a second agent whose import fails. It is removed and revision 2 serves again (C8, locally).
  at = Date.now();
  cpSync(variant, work, { recursive: true });
  const third = await deploy();
  const said = `${third.stdout}\n${third.stderr}`;
  ({ agent, url } = client(second.deployed));
  const afterEntries = await agent.entries().catch(() => ({ entries: [] }));
  const afterHealth = await fetch(`${url}/health`).then((response) => response.status, () => 0);
  const turn4 = await agent.runs.wait({ input: "Still there?" }, { threadId: threadC2 }).catch((error) => ({ status: "error", output: String(error) }));
  const named = said.split("\n").find((line) => line.includes(`agent ${BROKEN} did not load`)) ?? "";
  check("C8", third.code !== 0 && named.includes("No module named") && said.includes("Revision 3 was removed") && said.includes("Revision 2 is serving again") &&
    afterHealth === 200 && afterEntries.entries.every((entry) => entry.status === "ready") && JSON.stringify(turn4.output).includes("Ada"),
  { deploy: third.code, line: named, lineLength: named.length, health: afterHealth, entries: afterEntries.entries.map((entry) => entry.id), turn4: turn4.output }, at);
} catch (error) {
  check("run", false, error instanceof Error ? error.message : String(error), Date.now());
} finally {
  if (!KEEP) spawnSync(process.execPath, [omega, "deploy", "teardown", "--project", work, "--local-docker", "--name", NAME, "--yes"], { encoding: "utf8", timeout: 5 * 60_000 });
}

report.ok = report.checks.length === 8 && report.checks.every((item) => item.ok) && report.unchanged?.same === true;
const text = `${JSON.stringify(report, null, 2)}\n`;
if (OUT !== undefined) writeFileSync(OUT, text);
process.stdout.write(text);
process.exit(report.ok ? 0 : 1);
