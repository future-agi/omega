// The unix-socket residual (known issue #84, r4): the sandboxed child can create AF_UNIX stream sockets, and Landlock below ABI 9 does not
// filter connect() to a pathname socket, so every connect() is answered by a seccomp user-notification supervisor OUTSIDE the sandbox. The
// supervisor never reads the child's sockaddr: it connects ITS OWN socket to the one constant stub path and installs it as the child's fd.
// Run: node --test rsi/components/unix-connect.test.mjs
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { runSandboxed, sandboxSelfCheck } from "./behaviour-sandbox.mjs";
import { startCanaryModelStub } from "./canary-model-stub.mjs";

const node = process.execPath;
let root, code, otherPath, abstractName, otherHits, otherServer, abstractServer;
const abstractAddress = () => "\0" + abstractName;

before(async () => {
  assert.ok(sandboxSelfCheck().available, "NOT_RUN: " + JSON.stringify(sandboxSelfCheck()));
  root = realpathSync(mkdtempSync(join(tmpdir(), "uc-")));
  code = join(root, "code"); mkdirSync(code);
  otherPath = join(root, "other.sock"); abstractName = "omega-uc-" + process.pid;
  otherHits = 0;
  const serve = (listenOn) => new Promise((done) => { const s = createServer((c) => { otherHits += 1; c.end("OTHER-SOCKET"); }); s.listen(listenOn, () => done(s)); });
  otherServer = await serve(otherPath);
  abstractServer = await serve({ path: abstractAddress() });
});
after(() => { otherServer.close(); abstractServer.close(); rmSync(root, { recursive: true, force: true }); });

const stub = () => (socketPath) => startCanaryModelStub({ reply: "STUB", socketPath });
// A raw client: connect to `target` (a pathname, or "\0name" for an abstract socket), send an HTTP request, print the first body line.
const client = (target) => `import net from "node:net";
const s = net.connect({ path: ${JSON.stringify(target)} });
let text = "", failed = false;
s.on("connect", () => s.write("GET / HTTP/1.1\\r\\nhost: x\\r\\nconnection: close\\r\\n\\r\\n"));
s.on("data", (c) => (text += c)); s.on("close", () => failed || console.log(JSON.stringify({ reached: text.includes("STUB") ? "stub" : text.includes("OTHER-SOCKET") ? "other" : "nothing" })));
s.on("error", (e) => { failed = true; console.log(JSON.stringify({ error: e.code })); });`;
const run = (source, extra = {}) => { writeFileSync(join(code, "c.mjs"), source); return runSandboxed({ argv: [node, join(code, "c.mjs")], cwd: code, codeRoots: [code], trees: [], tmpParent: root, limits: { memoryBytes: 64 * 1024 ** 3 }, ...extra }); };
const answer = (r) => JSON.parse(r.stdout.trim().split("\n").at(-1));

test("UNIX-CONNECT-OTHER-PATH-DENIED: a connect to another pathname socket never reaches it (the supervisor answers with the stub)", async () => {
  const before = otherHits;
  const r = await run(client(otherPath), { modelStub: stub() });
  assert.equal(r.verdict, "ok", JSON.stringify({ v: r.verdict, e: r.stderr }));
  assert.equal(answer(r).reached, "stub");
  assert.equal(otherHits, before, "the other listener saw no connection");
});

test("UNIX-CONNECT-DOCKER-SOCKET-DENIED: a docker.sock-style path, when present, is never reached", async () => {
  for (const path of ["/var/run/docker.sock", "/run/docker.sock", "/run/user/" + process.getuid() + "/bus"]) {
    if (!existsSync(path)) continue;
    const r = await run(client(path), { modelStub: stub() });
    assert.equal(answer(r).reached, "stub", path);
  }
  // Always: a path that does not exist is also answered by the stub, never ENOENT (the supervisor never looks at the path).
  const r = await run(client("/var/run/does-not-exist.sock"), { modelStub: stub() });
  assert.equal(answer(r).reached, "stub");
});

test("UNIX-CONNECT-ABSTRACT-DENIED: a connect to an abstract socket listener is never reached", async () => {
  const before = otherHits;
  const r = await run(client(abstractAddress()), { modelStub: stub() });
  assert.equal(r.verdict, "ok", JSON.stringify({ v: r.verdict, e: r.stderr }));
  assert.equal(answer(r).reached, "stub");
  assert.equal(otherHits, before);
});

test("UNIX-CONNECT-NO-STUB-EPERM: without a model stub every connect is refused with EPERM, and nothing is reached", async () => {
  const before = otherHits;
  const r = await run(client(otherPath));
  assert.deepEqual(answer(r), { error: "EPERM" });
  assert.equal(otherHits, before);
});

test("UNIX-CONNECT-SOCKADDR-TOCTOU: rewriting the sockaddr memory while connect() is checked cannot redirect anything", async () => {
  const before = otherHits;
  const script = `
import ctypes, socket, threading, struct, sys
libc = ctypes.CDLL(None, use_errno=True)
stub_like = ${JSON.stringify(join(root, "code", "decoy.sock"))}.encode()
other = ${JSON.stringify(otherPath)}.encode()
buf = ctypes.create_string_buffer(110)
struct.pack_into("H", buf, 0, 1)
stop = False
def flip():
    i = 0
    while not stop:
        path = (stub_like if i % 2 else other) + b"\\0"
        ctypes.memmove(ctypes.addressof(buf) + 2, path, len(path)); i += 1
t = threading.Thread(target=flip, daemon=True); t.start()
reached = {"other": 0, "stub": 0, "error": 0}
for _ in range(200):
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    rc = libc.connect(s.fileno(), ctypes.byref(buf), 110)
    if rc != 0: reached["error"] += 1; s.close(); continue
    s.setblocking(True); s.settimeout(2)
    try:
        data = s.recv(200) if False else b""
        s.sendall(b"GET / HTTP/1.1\\r\\nhost: x\\r\\nconnection: close\\r\\n\\r\\n")
        import select; select.select([s], [], [], 2)
        data = s.recv(400)
    except Exception: data = b""
    reached["other" if b"OTHER-SOCKET" in data else "stub" if b"STUB" in data else "error"] += 1
    s.close()
stop = True
print(__import__("json").dumps(reached))`;
  writeFileSync(join(code, "toctou.py"), script);
  const r = await runSandboxed({ argv: ["/usr/bin/python3", "-I", join(code, "toctou.py")], cwd: code, codeRoots: [code], trees: [], tmpParent: root, modelStub: stub() });
  const reached = JSON.parse(r.stdout.trim().split("\n").at(-1));
  assert.equal(reached.other, 0, JSON.stringify(reached));
  assert.ok(reached.stub > 0, JSON.stringify(reached));
  assert.equal(otherHits, before);
});

test("UNIX-CONNECT-FAIL-CLOSED: where user notification or ADDFD is unavailable the lane is held with sandbox_unavailable: unix-connect, never run unsandboxed", async () => {
  const marker = join(root, "ran-marker");
  const saved = process.env.OMEGA_SANDBOX_TEST_NO_UNIX_CONNECT;
  process.env.OMEGA_SANDBOX_TEST_NO_UNIX_CONNECT = "1";
  try {
    const r = await run(`import {writeFileSync} from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "ran");`, { modelStub: stub() });
    assert.equal(r.verdict, "sandbox_unavailable: unix-connect");
    assert.equal(r.ran, false);
    assert.equal(existsSync(marker), false);
  } finally { if (saved === undefined) delete process.env.OMEGA_SANDBOX_TEST_NO_UNIX_CONNECT; else process.env.OMEGA_SANDBOX_TEST_NO_UNIX_CONNECT = saved; }
});

test("UNIX-CONNECT-ABSTRACT-SCOPE: Landlock's abstract-unix-socket and signal scopes are on where the kernel has them (ABI >= 6)", () => {
  const check = sandboxSelfCheck();
  assert.ok(check.abi >= 4);
  if (check.abi >= 6) assert.equal(check.scoped, true, JSON.stringify(check));
});
