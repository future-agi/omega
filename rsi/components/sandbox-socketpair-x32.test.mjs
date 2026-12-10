// fi-security r4 sealed REDs (socketpair, address on a stream socket, socket type flags, threads, x32): the seccomp filters cover
// socketpair as they cover socket, no unix DATAGRAM endpoint can be made, nothing reaches a pathname socket through an address, every
// filter is installed in a process with ONE thread (fail closed otherwise) and a syscall number with the x32 bit is refused.
// Run: node --test rsi/components/sandbox-socketpair-x32.test.mjs
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { runSandboxed, sandboxSelfCheck } from "./behaviour-sandbox.mjs";

const LANDLOCK_EXEC = join(dirname(fileURLToPath(import.meta.url)), "landlock-exec.py");
let root, code, listener, sink, path;
before(async () => {
  assert.ok(sandboxSelfCheck().available, "NOT_RUN: " + JSON.stringify(sandboxSelfCheck()));
  root = realpathSync(mkdtempSync(join(tmpdir(), "spx-")));
  code = join(root, "code"); mkdirSync(code);
  mkdirSync(join(root, "outside"));
  path = join(root, "outside", "journal.sock");
  sink = join(root, "received.bin");
});
// A failing test never reaches received(), so the listener is also stopped here: a live child would keep this file from ending.
after(() => { listener?.kill("SIGKILL"); rmSync(root, { recursive: true, force: true }); });

// A real unix DATAGRAM listener at a test path outside the sandbox's allowlist (like /dev/log): it records every datagram it gets.
async function listen() {
  listener?.kill("SIGKILL");
  rmSync(path, { force: true });
  writeFileSync(sink, "");
  listener = spawn("/usr/bin/python3", ["-I", "-c", `import socket, sys
s = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM); s.bind(${JSON.stringify(path)}); print("up", flush=True)
while True:
    d = s.recv(65536)
    open(${JSON.stringify(sink)}, "ab").write(d)`], { stdio: ["ignore", "pipe", "ignore"] });
  await new Promise((resolve, reject) => { listener.stdout.once("data", resolve); listener.once("error", reject); });
}
const received = async () => { await new Promise((r) => setTimeout(r, 300)); listener.kill("SIGKILL"); return readFileSync(sink); };

const py = (body) => `import ctypes, json, os, socket
libc = ctypes.CDLL(None, use_errno=True)
def sc(nr, *args):
    padded = list(args) + [0] * (6 - len(args))
    rc = libc.syscall(ctypes.c_long(nr), *[ctypes.c_ulong(a) for a in padded])
    return {"rc": rc, "errno": ctypes.get_errno() if rc < 0 else 0}
def tryit(fn):
    try:
        fn(); return "ok"
    except OSError as e:
        return "errno:%d" % e.errno
${body}`;
const run = async (body) => {
  writeFileSync(join(code, "t.py"), py(body));
  const r = await runSandboxed({ argv: ["/usr/bin/python3", "-I", join(code, "t.py")], cwd: code, codeRoots: [code], trees: [], tmpParent: root });
  assert.equal(r.verdict, "ok", JSON.stringify({ v: r.verdict, e: r.stderr }));
  return JSON.parse(r.stdout.trim().split("\n").at(-1));
};
const EPERM = "errno:1";

test("DGRAM-SENDTO-PATH: no unix datagram endpoint exists in the sandbox (socket or socketpair), so nothing reaches a pathname datagram socket such as /dev/log", async () => {
  await listen();
  const out = await run(`P = ${JSON.stringify(path)}
def via_socket():
    s = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM); s.sendto(b"leak-socket", P)
def via_pair():
    a, b = socket.socketpair(socket.AF_UNIX, socket.SOCK_DGRAM); a.sendto(b"leak-pair", P)
print(json.dumps({"socket": tryit(via_socket), "pair": tryit(via_pair)}))`);
  assert.deepEqual(out, { socket: EPERM, pair: EPERM });
  assert.equal((await received()).length, 0, "the listener received nothing");
});

test("SOCKETPAIR-DGRAM-REFUSED: socketpair answers EPERM for a datagram and a seqpacket pair, and still makes a stream pair", async () => {
  const out = await run(`print(json.dumps({
  "dgram": tryit(lambda: socket.socketpair(socket.AF_UNIX, socket.SOCK_DGRAM)),
  "seqpacket": tryit(lambda: socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)),
  "stream": tryit(lambda: socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM))}))`);
  assert.deepEqual(out, { dgram: EPERM, seqpacket: EPERM, stream: "ok" });
});

test("SENDTO-ADDRESS-ON-STREAM-REFUSED: sendto and sendmsg with an address on a unix STREAM socket cannot reach a path (the kernel refuses, nothing is delivered)", async () => {
  await listen();
  const out = await run(`P = ${JSON.stringify(path)}
a = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
b, c = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
print(json.dumps({
  "sendto_unconnected": tryit(lambda: a.sendto(b"leak1", P)),
  "sendmsg_unconnected": tryit(lambda: a.sendmsg([b"leak2"], [], 0, P)),
  "sendto_pair": tryit(lambda: b.sendto(b"leak3", P)),
  "sendmsg_pair": tryit(lambda: b.sendmsg([b"leak4"], [], 0, P))}))`);
  for (const [name, result] of Object.entries(out)) assert.notEqual(result, "ok", name + " must not succeed");
  assert.equal((await received()).length, 0, "the listener received nothing");
});

test("SOCKET-TYPE-FLAGS-MASKED: STREAM|CLOEXEC|NONBLOCK is allowed and DGRAM|CLOEXEC is refused, for socket and for socketpair", async () => {
  const out = await run(`S, D = socket.SOCK_STREAM, socket.SOCK_DGRAM
F = socket.SOCK_CLOEXEC | socket.SOCK_NONBLOCK
print(json.dumps({
  "socket_stream_flags": tryit(lambda: socket.socket(socket.AF_UNIX, S | F)),
  "pair_stream_flags": tryit(lambda: socket.socketpair(socket.AF_UNIX, S | F)),
  "socket_dgram_cloexec": tryit(lambda: socket.socket(socket.AF_UNIX, D | socket.SOCK_CLOEXEC)),
  "pair_dgram_cloexec": tryit(lambda: socket.socketpair(socket.AF_UNIX, D | socket.SOCK_CLOEXEC))}))`);
  assert.deepEqual(out, { socket_stream_flags: "ok", pair_stream_flags: "ok", socket_dgram_cloexec: EPERM, pair_dgram_cloexec: EPERM });
});

test("FILTER-COVERS-ALL-THREADS: with a second thread ALIVE every filter install is REFUSED (exit 71, 'threads'), because prctl(PR_SET_SECCOMP) filters only the calling thread", () => {
  // The helper installs with prctl(PR_SET_SECCOMP), which filters only the calling thread; a thread that already runs would stay unfiltered.
  // The script first sets no_new_privs (as main() does), so without the guard the install would succeed: the refusal is the guard's, not a
  // missing privilege. The thread is a daemon, so a refused install exits at once instead of waiting for it.
  const script = `import importlib.util, os, sys, threading
spec = importlib.util.spec_from_file_location("lx", ${JSON.stringify(LANDLOCK_EXEC)})
lx = importlib.util.module_from_spec(spec); spec.loader.exec_module(lx)
assert lx.libc.prctl(38, 1, 0, 0, 0) == 0
started = threading.Event(); stop = threading.Event()
def hold():
    started.set(); stop.wait()
threading.Thread(target=hold, daemon=True).start(); started.wait()
print("threads=%d" % len(os.listdir("/proc/self/task")), flush=True)
which = sys.argv[1]
{"escapes": lx.seccomp_deny_escapes, "sockets": lx.seccomp_stream_sockets_only, "connect": lambda: lx.start_connect_supervisor(None)}[which]()
print("installed", flush=True)
os._exit(0)`;
  for (const which of ["escapes", "sockets", "connect"]) {
    const r = spawnSync("/usr/bin/python3", ["-I", "-c", script, which], { encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL" });
    assert.match(r.stdout, /threads=2/, which + ": a second thread was running: " + JSON.stringify({ out: r.stdout, err: r.stderr }));
    assert.doesNotMatch(r.stdout, /installed/, which + ": the install must be refused while a second thread is alive");
    assert.equal(r.status, 71, which + ": " + JSON.stringify({ out: r.stdout, err: r.stderr }));
    assert.match(r.stderr, /sandbox_unavailable: threads/, which);
  }
});

test("X32-SYSCALL-BIT-DENIED: a syscall number with the x32 bit (nr | 0x40000000) is refused with EPERM in every filter, whether or not the kernel enables x32", async (t) => {
  if (process.arch !== "x64") return t.skip("x32 exists only on x86_64");
  const X32 = 0x40000000;
  const out = await run(`X = ${X32}
print(json.dumps({
  "ptrace": sc(101 | X, 0, 0, 0, 0),
  "unshare": sc(272 | X, 0x40000000),
  "socket_inet": sc(41 | X, 2, 1, 0),
  "socketpair": sc(53 | X, 1, 2, 0, 0),
  "connect": sc(42 | X, 3, 0, 0)}))`);
  for (const [name, result] of Object.entries(out)) assert.deepEqual(result, { rc: -1, errno: 1 }, name);
});
