// fi-security r4 additions: the sandbox's seccomp filter also denies the fd-passing and namespace escapes, and a dead connect supervisor never lets a connect through.
// Run: node --test rsi/components/sandbox-escapes.test.mjs
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { runSandboxed, sandboxSelfCheck } from "./behaviour-sandbox.mjs";
import { startCanaryModelStub } from "./canary-model-stub.mjs";

let root, code;
before(() => {
  assert.ok(sandboxSelfCheck().available, "NOT_RUN: " + JSON.stringify(sandboxSelfCheck()));
  root = realpathSync(mkdtempSync(join(tmpdir(), "esc-")));
  code = join(root, "code"); mkdirSync(code);
});
after(() => rmSync(root, { recursive: true, force: true }));

const NR = process.arch === "arm64"
  ? { ptrace: 117, process_vm_readv: 270, process_vm_writev: 271, pidfd_getfd: 438, unshare: 97, setns: 268, mount: 40, umount2: 39, fsopen: 430, fsmount: 432, move_mount: 429, open_tree: 428, bpf: 280, perf_event_open: 241, clone: 220, clone3: 435 }
  : { ptrace: 101, process_vm_readv: 310, process_vm_writev: 311, pidfd_getfd: 438, unshare: 272, setns: 308, mount: 165, umount2: 166, fsopen: 430, fsmount: 432, move_mount: 429, open_tree: 428, bpf: 321, perf_event_open: 298, clone: 56, clone3: 435 };
const py = (body) => `import ctypes, json, os
libc = ctypes.CDLL(None, use_errno=True)
def sc(nr, *args):
    padded = list(args) + [0] * (6 - len(args))
    rc = libc.syscall(ctypes.c_long(nr), *[ctypes.c_ulong(a) for a in padded])
    return {"rc": rc, "errno": ctypes.get_errno() if rc < 0 else 0}
${body}`;
const run = async (body, extra = {}) => {
  writeFileSync(join(code, "t.py"), py(body));
  const r = await runSandboxed({ argv: ["/usr/bin/python3", "-I", join(code, "t.py")], cwd: code, codeRoots: [code], trees: [], tmpParent: root, ...extra });
  assert.equal(r.verdict, "ok", JSON.stringify({ v: r.verdict, e: r.stderr }));
  return JSON.parse(r.stdout.trim().split("\n").at(-1));
};
const EPERM = 1;

const families = {
  "ESCAPE-PTRACE-DENIED": ["ptrace"],
  "ESCAPE-PROCESS-VM-DENIED": ["process_vm_readv", "process_vm_writev"],
  "ESCAPE-PIDFD-GETFD-DENIED": ["pidfd_getfd"],
  "ESCAPE-UNSHARE-SETNS-DENIED": ["unshare", "setns"],
  "ESCAPE-MOUNT-DENIED": ["mount", "umount2", "fsopen", "fsmount", "move_mount", "open_tree"],
  "ESCAPE-BPF-PERF-DENIED": ["bpf", "perf_event_open"]
};
for (const [name, calls] of Object.entries(families)) {
  test(name + ": " + calls.join(", ") + " answer EPERM inside the sandbox", async () => {
    const out = await run(`print(json.dumps({${calls.map((c) => `"${c}": sc(${NR[c]}, 0, 0, 0, 0)`).join(", ")}}))`);
    for (const c of calls) assert.deepEqual(out[c], { rc: -1, errno: EPERM }, c);
  });
}

test("ESCAPE-CLONE-NEWFLAGS-DENIED: clone with a CLONE_NEW* flag answers EPERM, clone3 answers ENOSYS (flags hidden in memory), a plain fork still works", async () => {
  const flags = [0x00020000, 0x02000000, 0x04000000, 0x08000000, 0x10000000, 0x20000000, 0x40000000];
  const out = await run(`flags = ${JSON.stringify(flags)}
res = [sc(${NR.clone}, f, 0, 0, 0, 0) for f in flags]
c3 = sc(${NR.clone3}, 0, 0)
pid = os.fork()
if pid == 0: os._exit(0)
os.waitpid(pid, 0)
print(json.dumps({"clone": res, "clone3": c3, "fork": "ok"}))`);
  for (const r of out.clone) assert.deepEqual(r, { rc: -1, errno: EPERM });
  assert.deepEqual(out.clone3, { rc: -1, errno: 38 });
  assert.equal(out.fork, "ok");
});

test("ESCAPE-SUPERVISOR-KILLED: when the connect supervisor is killed mid-run (from outside), a connect fails ENOSYS and is never let through", async () => {
  // The supervisor is the sandboxed child's own child and still runs landlock-exec.py's command line (the child exec'd away from it). Only that one is killed:
  // other sandbox runs may be live in parallel test files.
  const killSupervisors = (childPid) => {
    let killed = 0;
    for (const name of readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = readFileSync("/proc/" + name + "/stat", "utf8").slice(readFileSync("/proc/" + name + "/stat", "utf8").lastIndexOf(")") + 2).split(" ");
        if (Number(stat[1]) !== childPid) continue;
        if (readFileSync("/proc/" + name + "/cmdline", "utf8").includes("landlock-exec.py")) { process.kill(Number(name), "SIGKILL"); killed += 1; }
      } catch { /* gone or not ours */ }
    }
    return killed;
  };
  let killedCount = 0;
  const out = await run(`import socket, time
ok = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
ok.connect(os.environ["CANARY_MODEL_SOCKET"]); ok.close()
open(os.path.join(os.path.dirname(os.environ["CANARY_MODEL_SOCKET"]), "child.pid"), "w").write(str(os.getpid()))
print("first-ok", flush=True)
time.sleep(1.5)
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
try: s.connect(os.environ["CANARY_MODEL_SOCKET"]); after = "connected"
except OSError as e: after = e.errno
print(json.dumps({"after": after}))`, {
    modelStub: async (socketPath) => { const stub = await startCanaryModelStub({ reply: "STUB", socketPath }); setTimeout(() => { try { killedCount = killSupervisors(Number(readFileSync(join(dirname(socketPath), "child.pid"), "utf8"))); } catch { /* not written yet */ } }, 700); return stub; }
  });
  assert.ok(killedCount >= 1, "the supervisor was found and killed");
  assert.equal(out.after, 38, JSON.stringify(out));
});
