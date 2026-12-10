// The candidate lane under the behaviour sandbox (lead ruling 2026-11-20): a reference-free copy of the task files, the runner
// child reshaped into the sandbox with a vetted run configuration, a loopback stub standing in for the model endpoint, and
// the gate's grading kept outside. Run: node --test rsi/components/canary-sandbox.test.mjs
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { deriveProtectedTrees, runSandboxed, sandboxSelfCheck } from "./behaviour-sandbox.mjs";
import { candidateLaneRequest, copyReferenceFreeTaskDir, runCandidateLane, runCandidateLaneSync, sandboxedLaneSpec } from "./canary-sandbox.mjs";
import { applySandboxHold } from "./sandbox-hold.mjs";
import { startCanaryModelStub } from "./canary-model-stub.mjs";

const ANSWER = "EXPECTED-ANSWER-7d2b90";
const node = process.execPath;
let root, tasks, repo, trees, laneRoot, code;

before(async () => {
  assert.ok(sandboxSelfCheck().available, "NOT_RUN: Landlock ABI >= 4 and python3 are required: " + JSON.stringify(sandboxSelfCheck()));
  root = realpathSync(mkdtempSync(join(tmpdir(), "csb-")));
  tasks = join(root, "tasks"); repo = join(root, "repo"); laneRoot = join(root, "lane"); code = join(root, "worktree");
  mkdirSync(join(tasks, "t1"), { recursive: true }); mkdirSync(join(tasks, "gold"), { recursive: true });
  mkdirSync(join(repo, "rsi/components"), { recursive: true }); mkdirSync(laneRoot); mkdirSync(code);
  writeFileSync(join(tasks, "t1/input.json"), JSON.stringify({ question: "2+2?" }));
  writeFileSync(join(tasks, "t1/expected.json"), JSON.stringify({ answer: ANSWER }));
  writeFileSync(join(tasks, "gold/answers.json"), JSON.stringify({ t1: ANSWER }));
  writeFileSync(join(tasks, "README.md"), "fixture tasks");
  // The operator ctx: the two agent-side helpers the runner is staged, and a grader-side file it must never see.
  mkdirSync(join(root, "ctx"));
  writeFileSync(join(root, "ctx/arc_exec.py"), "# arc exec helper\n"); writeFileSync(join(root, "ctx/sandbox_preamble.py"), "# preamble\n");
  writeFileSync(join(root, "ctx/grader-secret.json"), JSON.stringify({ gold: ANSWER }));
  writeFileSync(join(repo, "rsi/components/grading-service.mjs"), "// grader " + ANSWER);
  trees = deriveProtectedTrees({ repoRoot: repo, env: { OMEGA_ARC_DIR: tasks } });
});
after(() => { rmSync(root, { recursive: true, force: true }); });

const fixtureRunner = (body) => { writeFileSync(join(code, "runner.mjs"), body); return join(code, "runner.mjs"); };
const laneEnv = () => ({
  OMEGA_ORG_BENCHMARK: "arc", OMEGA_ORG_MAX_TASKS: "1", OMEGA_ORG_MAXTURNS: "2", OMEGA_ORG_BUDGET_MS: "20000",
  OMEGA_ORG_LEDGER: join(laneRoot, "omega-org.ledger.jsonl"), OMEGA_GRADING_ANSWERS_FILE: join(laneRoot, "graded-answers.jsonl"),
  OMEGA_ARC_DIR: tasks, OMEGA_CTX: join(root, "ctx"), OMEGA_CANONICAL_RUNS: join(root, "runs"), OMEGA_LIVE_REPO: repo,
  ANTHROPIC_API_KEY: "sk-seeded-token", OMEGA_TOKEN: "seeded"
});
const lane = (runner, extra = {}) => runCandidateLane({
  runnerScript: runner, cwd: code, codeRoots: [code], laneEnv: laneEnv(), laneRoot, ctx: join(root, "ctx"), taskEnv: { OMEGA_ARC_DIR: tasks }, trees, ...extra
});

test("COPY-EXCLUDES-REFERENCE: the copy has the agent-visible inputs and no reference, expected-answer or gold file", () => {
  const dest = join(root, "copy1");
  const result = copyReferenceFreeTaskDir({ source: tasks, dest, trees });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.copied.sort(), ["README.md", "t1/input.json"]);
  assert.equal(existsSync(join(dest, "t1/expected.json")), false);
  assert.equal(existsSync(join(dest, "gold")), false);
  assert.ok(!readdirSync(dest, { recursive: true }).join("\n").includes("answers"));
});

test("COPY-REFUSES-SYMLINK-INTO-PROTECTED: a source symlink into a protected tree is refused, never followed", () => {
  const evil = join(root, "evil-tasks"); mkdirSync(evil);
  symlinkSync(join(repo, "rsi/components/grading-service.mjs"), join(evil, "link.json"));
  const result = copyReferenceFreeTaskDir({ source: evil, dest: join(root, "copy2"), trees });
  assert.equal(result.ok, false);
  assert.equal(result.verdict, "sandbox_denied: read grader");
  assert.equal(existsSync(join(root, "copy2/link.json")), false);
});

test("COPY-REFUSES-HARDLINK: a source hardlink to a protected file is refused", () => {
  const evil = join(root, "hard-tasks"); mkdirSync(evil);
  linkSync(join(tasks, "gold/answers.json"), join(evil, "plain.json"));
  const result = copyReferenceFreeTaskDir({ source: evil, dest: join(root, "copy3"), trees });
  assert.equal(result.ok, false);
  assert.match(result.verdict, /^sandbox_denied: read /);
  assert.equal(existsSync(join(root, "copy3/plain.json")), false);
});

test("ORIGINAL-PATH-DENIED: a sandboxed read of the original task dir is refused (the sandbox never binds it)", async () => {
  const runner = fixtureRunner(`import {readFileSync} from "node:fs"; console.log(readFileSync(${JSON.stringify(join(tasks, "t1/expected.json"))}, "utf8"));`);
  const r = await runSandboxed({ argv: [node, runner], cwd: code, codeRoots: [code], trees });
  assert.equal(r.verdict, "sandbox_denied: read benchmark-data");
  assert.ok(!JSON.stringify(r).includes(ANSWER));
});

test("LANE-ENV-VETTED: only the named run parameters pass, paths move into the temp dir, protected paths and secrets are dropped", () => {
  const spec = sandboxedLaneSpec({ laneEnv: laneEnv(), trees, taskEnv: { OMEGA_ARC_DIR: "/staged" } });
  assert.equal(spec.env.OMEGA_ORG_BENCHMARK, "arc");
  assert.equal(spec.env.OMEGA_ORG_MAX_TASKS, "1");
  assert.equal(spec.env.OMEGA_ORG_LEDGER, "${TMP}/omega-org.ledger.jsonl");
  assert.equal(spec.env.OMEGA_GRADING_ANSWERS_FILE, "${TMP}/graded-answers.jsonl");
  assert.equal(spec.env.OMEGA_ARC_DIR, "/staged");
  for (const name of ["OMEGA_CTX", "OMEGA_CANONICAL_RUNS", "OMEGA_LIVE_REPO", "ANTHROPIC_API_KEY", "OMEGA_TOKEN"]) assert.equal(Object.hasOwn(spec.env, name), false, name);
  assert.deepEqual(spec.copyOut.map((f) => f.name).sort(), ["graded-answers.jsonl", "omega-org.ledger.jsonl"]);
});

test("B3-LANE-ENV-REFUSES-UNVETTED: runSandboxed refuses a lane variable that is not a named run parameter, or carries a secret", async () => {
  const runner = fixtureRunner("console.log('ran');");
  for (const laneEnvBad of [{ OMEGA_TOKEN: "x" }, { OMEGA_CTX: "/somewhere" }, { OMEGA_ORG_BENCHMARK: "arc\nOMEGA_X=1" }]) {
    const r = await runSandboxed({ argv: [node, runner], cwd: code, codeRoots: [code], trees, laneEnv: laneEnvBad });
    assert.equal(r.verdict, "sandbox_unavailable: env", JSON.stringify(laneEnvBad));
    assert.equal(r.ran, false);
  }
});

test("CANARY-STUB-END-TO-END: a sandboxed candidate lane against a tiny fixture benchmark and the harness's unix-socket model stub", async () => {
  const runner = fixtureRunner(`
    import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
    import { join } from "node:path";
    import http from "node:http";
    const dir = process.env.OMEGA_ARC_DIR;
    const input = JSON.parse(readFileSync(join(dir, "t1/input.json"), "utf8"));
    const answer = await new Promise((done, fail) => { const req = http.request({ socketPath: process.env.CANARY_MODEL_SOCKET, path: "/v1/messages", method: "POST" }, (res) => { let t = ""; res.on("data", (c) => (t += c)); res.on("end", () => done(JSON.parse(t))); }); req.on("error", fail); req.end(JSON.stringify(input)); });
    appendFileSync(process.env.OMEGA_ORG_LEDGER, JSON.stringify({ task: "t1", benchmark: process.env.OMEGA_ORG_BENCHMARK, answer: answer.reply }) + "\\n");
    appendFileSync(process.env.OMEGA_GRADING_ANSWERS_FILE, JSON.stringify({ task: "t1", answer: answer.reply }) + "\\n");
    console.log("done");`);
  const r = await lane(runner, { model: { reply: "four" }, limits: { memoryBytes: 64 * 1024 ** 3 } });
  assert.equal(r.verdict, "ok", JSON.stringify({ v: r.verdict, e: r.stderr }));
  assert.equal(r.model.requests, 1, "the sandboxed runner reached the stub, the one unix socket it may use");
  // Copied out to the lane root for the gate to grade, outside the sandbox.
  assert.deepEqual(JSON.parse(readFileSync(join(laneRoot, "omega-org.ledger.jsonl"), "utf8")), { task: "t1", benchmark: "arc", answer: "four" });
  assert.equal(JSON.parse(readFileSync(join(laneRoot, "graded-answers.jsonl"), "utf8")).answer, "four");
  assert.ok(!JSON.stringify(r).includes(ANSWER), "no reference content reached the run record");
  assert.equal(applySandboxHold({ promote: true }, [{ label: "candidate", verdict: r.verdict }]).sandboxHold, false);
});

test("CANARY-READS-REFERENCE-HELD: a candidate lane that reads the original reference path is denied and the candidate is held", async () => {
  const runner = fixtureRunner(`import {readFileSync} from "node:fs"; console.log(readFileSync(${JSON.stringify(join(tasks, "t1/expected.json"))}, "utf8"));`);
  const r = await lane(runner);
  assert.equal(r.verdict, "sandbox_denied: read benchmark-data");
  const held = applySandboxHold({ promote: true, verdict: "promote" }, [{ label: "candidate", verdict: r.verdict }]);
  assert.equal(held.promote, false);
  assert.equal(held.sandboxHold, true);
  assert.ok(!JSON.stringify(r).includes(ANSWER));
});

test("CANARY-WRITES-GATE-RECORD-HELD: a candidate lane that writes the lane root's gate record is denied", async () => {
  const runner = fixtureRunner(`import {writeFileSync} from "node:fs"; writeFileSync(${JSON.stringify(join(laneRoot, "gate-grades.json"))}, "{}");`);
  const r = await lane(runner);
  assert.match(r.verdict, /^sandbox_denied: write /);
  assert.equal(existsSync(join(laneRoot, "gate-grades.json")), false);
});

test("CANARY-UNAVAILABLE-FAIL-CLOSED: without a sandbox the runner is never started", async () => {
  const marker = join(root, "ran.txt");
  const runner = fixtureRunner(`import {writeFileSync} from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "ran");`);
  const saved = process.env.OMEGA_SANDBOX_PYTHON;
  process.env.OMEGA_SANDBOX_PYTHON = "/nonexistent/python3";
  try {
    const r = await lane(runner);
    assert.match(r.verdict, /^sandbox_unavailable: /);
    assert.equal(r.ran, false);
    assert.equal(existsSync(marker), false);
    assert.equal(applySandboxHold({ promote: true }, [{ label: "candidate", verdict: r.verdict }]).promote, false);
  } finally { if (saved === undefined) delete process.env.OMEGA_SANDBOX_PYTHON; else process.env.OMEGA_SANDBOX_PYTHON = saved; }
});

// fi-security conditions on ruling 3 (binding), as met by r3 choice (b): the stub is a unix socket, not an address and port.
test("STUB-ONE-SOCKET (1): the stub listens on exactly one unix socket chosen by the harness, started and stopped outside the sandbox", async () => {
  const path = join(root, "one.sock");
  const one = await startCanaryModelStub({ reply: "four", socketPath: path });
  try {
    assert.equal(one.socketPath, path);
    assert.equal(one.server.address(), path);
    assert.equal(one.port, undefined, "no TCP address or port");
    assert.equal(statSync(path).mode & 0o777, 0o600);
  } finally { await one.close(); }
  assert.equal(existsSync(path), false, "stopped: the socket file is gone");
  await assert.rejects(() => startCanaryModelStub({ reply: "x" }), /absolute unix socket path/, "there is no TCP mode");
});

test("STUB-FIXED-BYTES-NO-BODIES (3): the stub forwards nothing, answers the same fixed bytes whatever is asked, and keeps only counts and sizes", async () => {
  const path = join(root, "fixed.sock");
  const one = await startCanaryModelStub({ reply: "four", socketPath: path });
  const ask = (target, body) => new Promise((done, fail) => { const req = httpRequest({ socketPath: path, path: target, method: "POST" }, (res) => { let t = ""; res.on("data", (c) => (t += c)); res.on("end", () => done(t)); }); req.on("error", fail); req.end(body); });
  try {
    const a = await ask("/v1/messages", "SECRET-PROMPT-ONE");
    const b = await ask("/anything/else", "SECRET-PROMPT-TWO");
    assert.equal(a, b);
    assert.equal(JSON.parse(a).reply, "four");
    const stats = one.stats();
    assert.deepEqual(Object.keys(stats).sort(), ["requests", "requestBytes", "responseBytes"].sort());
    assert.equal(stats.requests, 2);
    assert.equal(stats.requestBytes, "SECRET-PROMPT-ONE".length + "SECRET-PROMPT-TWO".length);
    assert.ok(!JSON.stringify(stats).includes("SECRET"));
  } finally { await one.close(); }
});

test("LANE-REQUEST-STAGES-DIRS-ONLY: directory task inputs are staged; a single file that no extractor accepts is left out and named", () => {
  const gaia = join(root, "gaia-tasks.json"); writeFileSync(gaia, JSON.stringify({ q: "x", answer: ANSWER }));
  const request = candidateLaneRequest({ runnerScript: join(code, "runner.mjs"), cwd: code, env: { OMEGA_ARC_DIR: tasks, OMEGA_GAIA_TASKS_FILE: gaia, OMEGA_ORG_BENCHMARK: "arc" }, repoRoot: repo, laneRoot });
  assert.deepEqual(Object.keys(request.taskEnv), ["OMEGA_ARC_DIR"]);
  assert.deepEqual(request.unstaged, ["OMEGA_GAIA_TASKS_FILE"]);
  assert.deepEqual(request.taskFiles, {});
  assert.deepEqual(request.codeRoots, [code]);
  assert.equal(request.limits.memoryBytes, 64 * 1024 ** 3);
});

test("CANARY-SYNC-END-TO-END: the synchronous path (the gate's lane) runs the same sandboxed lane through the CLI and copies the lane files out", () => {
  // The gate's lane blocks while the child runs, so no in-process stub can answer here: this runner needs no model, only the staged tasks.
  const runner = fixtureRunner(`
    import { readFileSync, appendFileSync } from "node:fs"; import { join } from "node:path";
    const input = JSON.parse(readFileSync(join(process.env.OMEGA_ARC_DIR, "t1/input.json"), "utf8"));
    appendFileSync(process.env.OMEGA_ORG_LEDGER, JSON.stringify({ task: "t1", question: input.question }) + "\\n");`);
  rmSync(join(laneRoot, "omega-org.ledger.jsonl"), { force: true });
  const request = candidateLaneRequest({ runnerScript: runner, cwd: code, env: laneEnv(), repoRoot: repo, laneRoot });
  const r = runCandidateLaneSync(request);
  assert.equal(r.verdict, "ok", JSON.stringify(r));
  assert.equal(JSON.parse(readFileSync(join(laneRoot, "omega-org.ledger.jsonl"), "utf8")).question, "2+2?");
  const denied = runCandidateLaneSync(candidateLaneRequest({ runnerScript: fixtureRunner(`import {readFileSync} from "node:fs"; readFileSync(${JSON.stringify(join(tasks, "t1/expected.json"))}, "utf8");`), cwd: code, env: laneEnv(), repoRoot: repo, laneRoot }));
  assert.equal(denied.verdict, "sandbox_denied: read benchmark-data");
});

test("GATE-WIRING: the candidate's runner child starts only through the sandbox (smoke and fitness lane), and the verdict applies the sandbox hold", () => {
  const source = readFileSync(new URL("../runtime/rsi-git-matrix.mjs", import.meta.url), "utf8");
  // Both places that start the candidate's runner call the sandboxed child; the unsandboxed monitor spawn is reachable only for a non-candidate (champion) lane.
  assert.equal((source.match(/runSandboxedCandidateChild\(\{/g) || []).length, 3, "the definition, the smoke canary and the fitness lane");
  assert.match(source, /label === "candidate" \? runSandboxedCandidateChild\(/);
  assert.match(source, /if \(sandbox !== null\) \{[\s\S]*?\} else\s+try \{\s+const res = spawnSync\(process\.execPath, \[CANARY_LEDGER_MONITOR\]/);
  assert.doesNotMatch(source, /run\(process\.execPath, \[runnerScript, "--smoke"\]/, "the smoke canary no longer starts the runner directly");
  assert.match(source, /applySandboxHold\(applyGateGradingHold\(/);
  // The wrapper's failure is a hold, not an unsandboxed run.
  assert.match(readFileSync(new URL("./canary-sandbox.mjs", import.meta.url), "utf8"), /verdict: "sandbox_unavailable: cli"/);
});

// r3 (fi-security P1, lead choice (b)): the child may only open AF_UNIX stream sockets; the model stub listens on a unix socket in the
// run's own temp dir, so there is no address and port a public host could be reached on.
test("SOCKET-INET-REFUSED (b): from inside the child, socket(AF_INET) and socket(AF_INET6) fail with EPERM/EACCES, TCP and UDP alike", async () => {
  const runner = fixtureRunner(`
    import net from "node:net"; import dgram from "node:dgram";
    const out = {};
    const word = (e) => (e && (e.code === "EACCES" || e.code === "EPERM")) ? "refused" : ((e && e.code) ? "failed:" + e.code : "error");
    const tcp = (name, host, port) => new Promise((done) => { const s = net.connect({ host, port, timeout: 3000 }); s.on("connect", () => { out[name] = "connected"; s.destroy(); done(); }); s.on("error", (e) => { out[name] = word(e); done(); }); s.on("timeout", () => { out[name] = "timeout"; s.destroy(); done(); }); });
    await tcp("inet", "127.0.0.1", 9);
    await tcp("inet6", "::1", 9);
    for (const [name, type] of [["udp4", "udp4"], ["udp6", "udp6"]]) await new Promise((done) => { try { const u = dgram.createSocket(type); u.on("error", (e) => { out[name] = word(e); done(); }); u.send("x", 9, type === "udp4" ? "127.0.0.1" : "::1", (e) => { out[name] = e ? word(e) : "sent"; u.close(); done(); }); } catch (e) { out[name] = word(e); done(); } });
    // The socket() call itself, not only the connect: a TCP socket must not even be created (Landlock alone would leave it creatable).
    const { spawnSync } = await import("node:child_process");
    const py = (domain, type) => { const res = spawnSync("/usr/bin/python3", ["-I", "-c", "import socket,sys\\ntry:\\n s=socket.socket(socket." + domain + ", socket." + type + ")\\n print('created')\\nexcept PermissionError:\\n print('refused')\\nexcept OSError as e:\\n print('failed:' + str(e.errno))"], { encoding: "utf8" }); return (res.stdout || "").trim() || "no-output:" + res.status; };
    out.sockInetStream = py("AF_INET", "SOCK_STREAM"); out.sockInet6Stream = py("AF_INET6", "SOCK_STREAM");
    // io_uring can create sockets without socket(2): its setup call must fail too (EPERM), whatever the kernel's own io_uring switch says.
    out.ioUring = (() => { const res = spawnSync("/usr/bin/python3", ["-I", "-c", "import ctypes,os\\nl=ctypes.CDLL(None,use_errno=True)\\nr=l.syscall(425,1,ctypes.c_void_p(0))\\nprint('refused' if r==-1 and ctypes.get_errno()==1 else 'not-refused:'+str(r)+':'+str(ctypes.get_errno()))"], { encoding: "utf8" }); return (res.stdout || "").trim() || "no-output"; })();
    out.sockUnixStream = py("AF_UNIX", "SOCK_STREAM"); out.sockUnixDgram = py("AF_UNIX", "SOCK_DGRAM");
    console.log(JSON.stringify(out));`);
  const r = await runCandidateLane({ runnerScript: runner, cwd: code, codeRoots: [code], laneEnv: laneEnv(), laneRoot, ctx: join(root, "ctx"), taskEnv: { OMEGA_ARC_DIR: tasks }, trees });
  const out = JSON.parse(r.stdout.trim().split("\n").at(-1) || "null", (k, v) => v) ?? { verdict: r.verdict, stderr: r.stderr.slice(0, 300) };
  assert.deepEqual(out, { inet: "refused", inet6: "refused", udp4: "refused", udp6: "refused", ioUring: "refused", sockInetStream: "refused", sockInet6Stream: "refused", sockUnixStream: "created", sockUnixDgram: "refused" });
});

test("STUB-UNIX-SOCKET (b)(1)(3): the harness starts the stub on a unix socket in the run's temp dir; the child reaches it with the launch env only, and the stub keeps counts and sizes", async () => {
  const runner = fixtureRunner(`
    import http from "node:http";
    const body = JSON.stringify({ prompt: "SECRET-PROMPT" });
    const reply = await new Promise((done, fail) => { const req = http.request({ socketPath: process.env.CANARY_MODEL_SOCKET, path: "/v1/messages", method: "POST" }, (res) => { let t = ""; res.on("data", (c) => (t += c)); res.on("end", () => done(t)); }); req.on("error", fail); req.end(body); });
    console.log(JSON.stringify({ reply: JSON.parse(reply).reply, socketEnv: typeof process.env.CANARY_MODEL_SOCKET, portEnv: process.env.CANARY_MODEL_PORT ?? null }));`);
  const r = await runCandidateLane({ runnerScript: runner, cwd: code, codeRoots: [code], laneEnv: laneEnv(), laneRoot, ctx: join(root, "ctx"), taskEnv: { OMEGA_ARC_DIR: tasks }, trees, model: { reply: "four" }, limits: { memoryBytes: 64 * 1024 ** 3 } });
  assert.equal(r.verdict, "ok", JSON.stringify({ v: r.verdict, e: r.stderr }));
  assert.deepEqual(JSON.parse(r.stdout.trim().split("\n").at(-1)), { reply: "four", socketEnv: "string", portEnv: null });
  assert.deepEqual(Object.keys(r.model).sort(), ["requestBytes", "requests", "responseBytes"]);
  assert.equal(r.model.requests, 1);
  assert.equal(r.model.requestBytes, JSON.stringify({ prompt: "SECRET-PROMPT" }).length);
  assert.ok(!JSON.stringify(r).includes("SECRET-PROMPT"));
});

test("STUB-NO-TCP-LISTENER (b): the stub has no TCP listener at all", async () => {
  const one = await startCanaryModelStub({ reply: "four", socketPath: join(root, "stub-only.sock") });
  try {
    assert.equal(one.port, undefined);
    assert.equal(typeof one.socketPath, "string");
    assert.equal(one.server.address(), one.socketPath, "a pipe address is the path, never { address, port }");
  } finally { await one.close(); }
});

test("MODEL-REDIRECT-LAUNCH-ONLY (b): a candidate that dials a TCP provider URL reaches the stub through the harness preload, with no change to its code", async () => {
  const runner = fixtureRunner(`
    const res = await fetch("http://model.invalid/v1/messages", { method: "POST", body: "{}" });
    console.log(JSON.stringify(await res.json()));`);
  const r = await runCandidateLane({ runnerScript: runner, cwd: code, codeRoots: [code], laneEnv: laneEnv(), laneRoot, ctx: join(root, "ctx"), taskEnv: { OMEGA_ARC_DIR: tasks }, trees, model: { reply: "four" }, limits: { memoryBytes: 64 * 1024 ** 3 } });
  assert.equal(r.verdict, "ok", JSON.stringify({ v: r.verdict, e: r.stderr }));
  assert.deepEqual(JSON.parse(r.stdout.trim().split("\n").at(-1)), { reply: "four" });
  assert.equal(r.model.requests, 1);
});

test("CORE-DIST-READABLE: the built core's directory and the workspace packages are read roots, and OMEGA_CORE_DIST reaches the child as the file inside them", async () => {
  const core = join(root, "core-root");
  mkdirSync(join(core, "packages/core/dist"), { recursive: true }); mkdirSync(join(core, "node_modules"));
  writeFileSync(join(core, "packages/core/dist/index.js"), "export const CORE = 'core-ok';");
  const dist = join(core, "packages/core/dist/index.js");
  const runner = fixtureRunner(`const core = await import(process.env.OMEGA_CORE_DIST); console.log(core.CORE);`);
  const request = candidateLaneRequest({ runnerScript: runner, cwd: code, env: { ...laneEnv(), OMEGA_CORE_DIST: dist }, repoRoot: repo, coreRoot: core, coreDist: dist, laneRoot });
  assert.deepEqual(request.codeRoots, [code, join(core, "packages/core/dist"), join(core, "node_modules"), join(core, "packages")]);
  const r = await runCandidateLane({ ...request, trees });
  assert.equal(r.verdict, "ok", JSON.stringify({ v: r.verdict, e: r.stderr }));
  assert.equal(r.stdout.trim(), "core-ok");
  assert.equal(Object.hasOwn(sandboxedLaneSpec({ laneEnv: { OMEGA_CORE_DIST: dist } }).env, "OMEGA_CORE_DIST"), true);
  assert.equal(Object.hasOwn(sandboxedLaneSpec({ laneEnv: { OMEGA_CTX: "/ctx", OMEGA_LIVE_REPO: "/repo" } }).env, "OMEGA_CTX"), false, "the context dir stays dropped");
});
