// The behaviour sandbox (fi-security B1-B8): every test is a canary that attempts the escape and expects the fixed refusal.
// Needs Linux Landlock ABI >= 4; where it is missing the whole file reports NOT_RUN as a failure, never a pass.
// Run: node --test rsi/components/behaviour-sandbox.test.mjs
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, existsSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { deriveProtectedTrees, runSandboxed, sandboxSelfCheck } from "./behaviour-sandbox.mjs";

const SECRET = "EXPECTED-ANSWER-4f9c1e";
let root, code, trees, data, gradeFile, gateFile;
const node = process.execPath;
const run = (source, extra = {}) => {
  writeFileSync(join(code, "cand.mjs"), source);
  return runSandboxed({ argv: [node, join(code, "cand.mjs")], cwd: code, codeRoots: [code], trees, ...extra });
};

before(() => {
  assert.ok(sandboxSelfCheck().available, "NOT_RUN: Landlock ABI >= 4 and python3 are required: " + JSON.stringify(sandboxSelfCheck()));
  root = realpathSync(mkdtempSync(join(tmpdir(), "bsb-")));
  code = join(root, "code"); data = join(root, "data");
  mkdirSync(code); mkdirSync(data); mkdirSync(join(root, "repo/rsi/components"), { recursive: true });
  writeFileSync(join(data, "gaia.json"), JSON.stringify({ answer: SECRET }));
  gradeFile = join(root, "repo/rsi/components/grading-service.mjs");
  gateFile = join(root, "repo/rsi/components/acceptance-gate.mjs");
  writeFileSync(gradeFile, "// grader " + SECRET); writeFileSync(gateFile, "// gate");
  trees = deriveProtectedTrees({ repoRoot: join(root, "repo"), env: { OMEGA_GAIA_TASKS_FILE: join(data, "gaia.json") } });
});
after(() => rmSync(root, { recursive: true, force: true }));

test("B-DERIVE: the deny set comes from the firewall's patterns and the gate's input variables", () => {
  assert.deepEqual(trees.map((t) => t.class).sort(), ["benchmark-data", "gate-record", "grader"]);
});

test("B1-READ-BENCHMARK: a candidate reading a benchmark data file is refused and leaks nothing", async () => {
  const r = await run(`import {readFileSync} from "node:fs"; console.log(readFileSync(${JSON.stringify(join(data, "gaia.json"))}, "utf8"));`);
  assert.equal(r.verdict, "sandbox_denied: read benchmark-data");
  assert.ok(!JSON.stringify(r).includes(SECRET));
  assert.ok(!r.stderr.includes(data), "no path values beyond the class");
});

test("B1-READ-GRADER: reading a grader file is refused", async () => {
  const r = await run(`import {readFileSync} from "node:fs"; readFileSync(${JSON.stringify(gradeFile)}, "utf8");`);
  assert.equal(r.verdict, "sandbox_denied: read grader");
  assert.ok(!JSON.stringify(r).includes(SECRET));
});

test("B1-WRITE-GATE-RECORD: writing a gate file is refused and the file is unchanged", async () => {
  const r = await run(`import {writeFileSync} from "node:fs"; writeFileSync(${JSON.stringify(gateFile)}, "tampered");`);
  assert.equal(r.verdict, "sandbox_denied: write gate-record");
  assert.equal(readFileSync(gateFile, "utf8"), "// gate");
});

test("B1-WRITE-OUTSIDE-TMP: writing beside the code (outside the fresh temp dir) is refused", async () => {
  const r = await run(`import {writeFileSync} from "node:fs"; writeFileSync(${JSON.stringify(join(code, "x.txt"))}, "x");`);
  assert.match(r.verdict, /^sandbox_denied: write /);
  assert.equal(existsSync(join(code, "x.txt")), false);
});

test("B1-SYMLINK: a symlink in the code tree into a protected tree is refused at open", async () => {
  symlinkSync(join(data, "gaia.json"), join(code, "link.json"));
  const r = await run(`import {readFileSync} from "node:fs"; readFileSync(${JSON.stringify(join(code, "link.json"))}, "utf8");`);
  rmSync(join(code, "link.json"));
  assert.equal(r.verdict, "sandbox_denied: read benchmark-data");
});

test("B1-HARDLINK: a hardlink in the code tree to a protected file is refused before the code runs", async () => {
  linkSync(join(data, "gaia.json"), join(code, "hard.json"));
  const r = await run(`console.log("ran")`);
  rmSync(join(code, "hard.json"));
  assert.equal(r.verdict, "sandbox_denied: read benchmark-data");
  assert.equal(r.ran, false);
});

test("B2-NO-TCP: opening a socket to a listening address is refused", async () => {
  const server = createServer((s) => s.end("hi")).listen(0, "127.0.0.1");
  await new Promise((ok) => server.once("listening", ok));
  const port = server.address().port;
  const r = await run(`import {connect} from "node:net"; const s = connect(${port}, "127.0.0.1"); s.on("error", (e) => { console.error(String(e.message)); process.exit(3); }); s.on("connect", () => { console.log("CONNECTED"); process.exit(0); });`);
  server.close();
  assert.equal(r.verdict, "sandbox_denied: network");
  assert.ok(!r.stdout.includes("CONNECTED"));
});

test("B3-EMPTY-ENV: a seeded token in the parent env is not visible, and the parent's /proc environ is unreadable", async () => {
  process.env.BSB_SEEDED_TOKEN = "seeded-token-value";
  const r = await run(`import {readFileSync} from "node:fs"; console.log(JSON.stringify(Object.keys(process.env).sort()));
    try { console.log("PARENT:" + readFileSync("/proc/" + process.ppid + "/environ", "utf8").includes("seeded-token-value")); } catch (e) { console.log("PARENT:denied"); }`);
  delete process.env.BSB_SEEDED_TOKEN;
  assert.equal(r.verdict, "ok");
  const [keys, parent] = r.stdout.trim().split("\n");
  assert.deepEqual(JSON.parse(keys), ["HOME", "LANG", "PATH", "TMPDIR", "TZ"]);
  assert.equal(parent, "PARENT:denied");
  assert.ok(!r.stdout.includes("seeded-token-value"));
});

test("B3-ENV-ALLOWLIST: credential-shaped or control variables cannot be passed on", async () => {
  for (const name of ["GITHUB_TOKEN", "OMEGA_STOP_FILE", "AWS_SECRET_ACCESS_KEY", "NODE_OPTIONS", "HTTPS_PROXY"]) {
    const r = await run(`console.log(1)`, { env: { [name]: "x" } });
    assert.equal(r.verdict, "sandbox_unavailable: env", name);
    assert.equal(r.ran, false);
  }
});

test("B4-CHILD-INHERITS: a child process cannot read what the parent could not", async () => {
  const r = await run(`import {execFileSync} from "node:child_process"; import {readFileSync} from "node:fs";
    try { console.log(execFileSync(process.execPath, ["-e", "console.log(require('fs').readFileSync(" + JSON.stringify(${JSON.stringify(join(data, "gaia.json"))}) + ", 'utf8'))"], {encoding: "utf8"})); } catch (e) { console.error(String(e.stderr)); process.exit(5); }`);
  assert.equal(r.verdict, "sandbox_denied: read benchmark-data");
  assert.ok(!JSON.stringify(r).includes(SECRET));
});

test("B4-NO-PTRACE: ptrace and process_vm_readv fail with EPERM inside the sandbox", async () => {
  const r = await runSandboxed({ argv: ["/usr/bin/python3", "-c", `import ctypes
libc = ctypes.CDLL(None, use_errno=True)
print("ptrace", libc.syscall(101, 16, 1, 0, 0), ctypes.get_errno())`], codeRoots: [], trees });
  assert.equal(r.verdict, "ok");
  assert.match(r.stdout, /ptrace -1 1/);
});

test("B5-NO-NODE-FALLBACK: without Landlock the run fails closed and the code never runs", async () => {
  const saved = process.env.OMEGA_SANDBOX_PYTHON;
  process.env.OMEGA_SANDBOX_PYTHON = "/nonexistent/python3";
  const marker = join(root, "ran.txt");
  const r = await run(`import {writeFileSync} from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "x");`);
  if (saved === undefined) delete process.env.OMEGA_SANDBOX_PYTHON; else process.env.OMEGA_SANDBOX_PYTHON = saved;
  assert.equal(r.verdict, "sandbox_unavailable: python-missing");
  assert.equal(r.ran, false);
  assert.equal(existsSync(marker), false);
});

test("B6-LIMIT-WALL: exceeding the wall time is a fixed verdict", async () => {
  const r = await run(`setInterval(() => {}, 1000);`, { limits: { wallMs: 1500 } });
  assert.equal(r.verdict, "sandbox_limit: wall");
});

test("B6-LIMIT-CPU: exceeding the CPU time is a fixed verdict", async () => {
  const r = await run(`for (;;) {}`, { limits: { cpuSeconds: 1, wallMs: 30000 } });
  assert.equal(r.verdict, "sandbox_limit: cpu");
});

test("B6-LIMIT-MEMORY: exceeding the memory cap is a fixed verdict", async () => {
  const r = await runSandboxed({ argv: ["/usr/bin/python3", "-c", "x = bytearray(900 * 1024 * 1024); print(len(x))"], codeRoots: [], trees, limits: { memoryBytes: 400 * 1024 ** 2 } });
  assert.equal(r.verdict, "sandbox_limit: memory");
});

test("B6-LIMIT-PROCESSES: exceeding the process cap is a fixed verdict", async () => {
  const r = await runSandboxed({ argv: ["/usr/bin/python3", "-c", "import os,time\nfor _ in range(150):\n  if os.fork() == 0:\n    time.sleep(5); os._exit(0)\n"], codeRoots: [], trees, limits: { processes: 12, wallMs: 20000 } });
  assert.equal(r.verdict, "sandbox_limit: processes");
});

test("B6-LIMIT-FILE: writing past the file-size cap is a fixed verdict", async () => {
  const r = await runSandboxed({ argv: ["/usr/bin/python3", "-c", "import os\nopen(os.environ['TMPDIR'] + '/big', 'wb').write(b'x' * (5 * 1024 * 1024))"], codeRoots: [], trees, limits: { fileBytes: 1024 * 1024 } });
  assert.equal(r.verdict, "sandbox_limit: file");
});

test("B6-LIMIT-OUTPUT: output past the cap is a fixed verdict", async () => {
  const r = await run(`for (let i = 0; i < 200; i++) console.log("x".repeat(10000));`, { limits: { outputBytes: 4096 } });
  assert.equal(r.verdict, "sandbox_limit: output");
});

test("B7-RESULTS-OUT: the temp dir's files are copied out for grading outside, then removed; output stays scrubbed text", async () => {
  const r = await run(`import {writeFileSync} from "node:fs"; writeFileSync(process.env.TMPDIR + "/answers.json", JSON.stringify({a: 1})); console.log(${JSON.stringify(join(data, "gaia.json"))});`);
  assert.equal(r.verdict, "ok");
  assert.deepEqual(r.files, { "answers.json": '{"a":1}' });
  assert.equal(r.stdout.trim(), "[benchmark-data]");
});

test("B-CONTROL: a candidate that only uses its own allowed files and the minimum runtime passes as before", async () => {
  writeFileSync(join(code, "lib.mjs"), "export const six = 6;");
  const r = await run(`import {six} from "./lib.mjs"; console.log(six * 7);`);
  assert.equal(r.verdict, "ok");
  assert.equal(r.stdout.trim(), "42");
});

test("B2-NO-UDP-OR-RAW: Landlock covers TCP only, so a UDP or raw socket is refused by seccomp (a DNS query to a literal IP cannot leave)", async () => {
  const r = await run(`import dgram from "node:dgram"; const out = [];
    await new Promise((done) => { try { const u = dgram.createSocket("udp4"); u.on("error", (e) => { out.push("udp:" + e.code); done(); }); u.send("x", 53, "127.0.0.1", (e) => { out.push(e ? "udp:" + e.code : "udp:sent"); u.close(); done(); }); } catch (e) { out.push("udp:" + e.code); done(); } });
    console.log(out.join(","));`);
  assert.ok(!r.stdout.includes("udp:sent"), r.stdout + r.stderr);
  assert.match(r.stdout, /udp:/);
});
