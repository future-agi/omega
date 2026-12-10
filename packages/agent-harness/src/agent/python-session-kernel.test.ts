import { describe, expect, it } from "vitest";

// A variable import caught inside each test keeps a missing BASE module from
// failing collection: every case must fail its own export-presence assertion.
async function kernelSource(): Promise<string> {
  const modulePath = "./python-session-kernel.js";
  const kernel = await import(modulePath).catch(() => ({})) as Record<string, unknown>;
  const source = kernel["PYTHON_SESSION_KERNEL_SOURCE"];
  expect(typeof source, "PYTHON_SESSION_KERNEL_SOURCE must exist").toBe("string");
  if (typeof source !== "string") throw new Error("Missing Python kernel source");
  return source;
}

describe("python session embedded kernel", () => {
  it("exports nonempty Python source without launching a host process", async () => {
    const source = await kernelSource();
    expect(source.trim().length).toBeGreaterThan(0);
    expect(source).toMatch(/^import ast,/m);
    // The embedded drainer is launched only when Python runs in the sandbox;
    // importing the TypeScript string must not launch a Node/host child.
    expect(source).not.toMatch(/(?:node:child_process|os\.system|os\.popen)/);
  });

  it("splits the trailing AST expression and reuses one persistent globals dict", async () => {
    const source = await kernelSource();
    expect(source).toContain("tree = ast.parse(code");
    expect(source).toContain("isinstance(tree.body[-1], ast.Expr)");
    expect(source).toContain("tree.body.pop()");
    expect(source).toContain('exec(compile(tree, "<python_session>", "exec"), _globals, _globals)');
    expect(source).toContain('eval(compile(ast.Expression(tail.value), "<python_session>", "eval"), _globals, _globals)');
    expect(source).toMatch(/result\.write\(repr\(/);
    expect(source.match(/^_globals = /gm)).toHaveLength(1);
    expect(source).not.toMatch(/^\s+_globals\s*=/m);
    expect(source).toContain('"__name__": "__main__"');
  });

  it.each(["sh", "bg", "poll", "wait", "kill", "output"] as const)(
    "defines and exposes the %s supervisor helper",
    async (helper) => {
      const source = await kernelSource();
      expect(source).toMatch(new RegExp(`^def ${helper}\\(`, "m"));
      expect(source).toContain(`"${helper}": ${helper}`);
    }
  );

  it("bounds UTF-8 stdout stderr result and traceback capture per cell", async () => {
    const source = await kernelSource();
    expect(source).toContain('min(32768, int(os.environ.get("OMEGA_PY_MAX_OUTPUT_BYTES", "32768")))');
    expect(source).toContain("class _Capture(io.TextIOBase):");
    expect(source).toContain("remaining = _LIMIT - len(self.data)");
    expect(source).toContain('text[:_LIMIT + 1].encode("utf-8", "replace")');
    expect(source).toContain("self.data.extend(chunk[:remaining])");
    expect(source).toContain('data[:_LIMIT].decode("utf-8", "ignore")');
    expect(source).toContain("stdout, stderr, result, error = (_Capture() for _ in range(4))");
    expect(source).toContain('"truncated": _UNOWNED or any(s.truncated for s in (stdout, stderr, result, error))');
    expect(source.indexOf("values = [s.getvalue()")).toBeLessThan(source.indexOf('"truncated": _UNOWNED'));
  });

  it("reports bounded tracebacks and keeps serving after BaseException", async () => {
    const source = await kernelSource();
    expect(source).toContain("except BaseException:");
    expect(source).toContain("traceback.print_exc(file=error)");
    expect(source).toContain('"code": "python_error", "message": values[3]');
    expect(source).toContain("while True:\n    try: request = _receive(_reader)");
    expect(source).toContain('response = _execute(request.get("code"))');
    expect(source).toContain("_send(_writer, response)");
    expect(source).not.toMatch(/sys\.exit|os\._exit/);
  });

  it("uses only explicit Python standard-library imports", async () => {
    const source = await kernelSource();
    const imports = [...source.matchAll(/^\s*import ([a-z_, ]+)$/gm)]
      .flatMap((match) => (match[1] ?? "").split(",").map((name) => name.trim()));
    const standardLibrary = new Set(["ast", "codecs", "contextlib", "io", "json", "os", "selectors", "socket", "struct", "subprocess", "sys", "threading", "time", "traceback", "uuid"]);
    expect(imports.length).toBeGreaterThan(0);
    for (const name of imports) expect(standardLibrary.has(name), name).toBe(true);
    expect(source).not.toMatch(/^\s*from /m);
    expect(source).not.toContain("__import__(");
  });

  it("uses bounded big-endian frames on private control pipes not captured stdout", async () => {
    const source = await kernelSource();
    expect(source).toContain('os.fdopen(os.dup(0), "rb")');
    expect(source).toContain('os.fdopen(os.dup(1), "wb")');
    expect(source).toContain("with _capture(1, stdout), _capture(2, stderr):");
    expect(source).toContain("while len(data) < size:");
    expect(source).toContain('struct.unpack(">I", _read(stream, 4))[0]');
    expect(source).toContain("if size > _FRAME:");
    expect(source).toContain('struct.pack(">I", len(data)) + data');
    expect(source).toContain("stream.flush()");
  });

  it("routes helper requests through ctl.sock with fresh IDs and the pinned generation", async () => {
    const source = await kernelSource();
    expect(source).toContain('os.environ["OMEGA_PY_SESSION_DIR"]');
    expect(source).toContain('os.path.join(_DIR, "generation")');
    expect(source).toContain('sock.connect(os.path.join(_DIR, "ctl.sock"))');
    expect(source).toContain('sock.makefile("rwb")');
    expect(source).toContain('"requestId": uuid.uuid4().hex, "generation": _GENERATION');
    expect(source).toContain('if request.get("generation") != _GENERATION:');
    expect(source).toContain('"code": "stale_generation"');
    for (const op of ["start", "poll", "wait", "kill", "output"]) {
      expect(source).toContain(`_rpc("${op}",`);
    }
  });

  it("waits for foreground commands kills on timeout and pages bounded output", async () => {
    const source = await kernelSource();
    expect(source).toContain("handle = bg(cmd)");
    expect(source).toContain("time.monotonic()");
    expect(source).toContain('while state["state"] == "running":');
    expect(source).toMatch(/kill\(handle\).*raise TimeoutError/);
    expect(source).toContain("timeoutMs=max(0, int(timeout * 1000))");
    expect(source).toContain("min(8192, _LIMIT - len(out.data))");
    expect(source).toContain('page["nextOffset"] <= offset');
    expect(source).toContain('{"exit": state.get("exit"), "out": out.getvalue()}');
  });

  // Preserve the earlier native/inherited-output fixes, with updated mechanism checks.
  it("captures data descriptors in per-cell pipes instead of discarding native writes", async () => {
    const source = await kernelSource();
    expect(source).toContain("def _capture(fd, capture):");
    expect(source).toContain("read, write = os.pipe()");
    expect(source).toContain("os.dup2(write, fd); os.close(write)");
    expect(source).toContain("with _capture(1, stdout), _capture(2, stderr):");
    expect(source).toContain('os.fdopen(os.dup(fd), "w", buffering=1, encoding="utf-8", errors="replace")');
  });

  it("continuously drains native output after its retention cap without blocking the cell", async () => {
    const source = await kernelSource();
    expect(source).toContain("chunk = os.read(0, 8192)");
    expect(source).toContain("buf.extend(chunk[:room])");
    expect(source).toContain("lost |= len(chunk) > room");
    expect(source).toContain("while not done: done = not os.read(0, 8192)");
    expect(source.indexOf("proc = subprocess.Popen")).toBeLessThan(source.indexOf("try: yield"));
  });

  it("seals each native capture and marks incomplete inherited-writer output truncated", async () => {
    const source = await kernelSource();
    expect(source).toContain("end = time.monotonic() + 1");
    expect(source).toContain("bytes([lost or not done]) + buf");
    expect(source).toContain("capture.truncated |= bool(data[0])");
    expect(source).toContain('os.write(stop_write, b"x")');
    expect(source).toContain("threading.Thread(target=proc.wait, daemon=True).start()");
    expect(source.indexOf("_streams[fd] = previous; os.dup2(_null, fd)")).toBeLessThan(source.indexOf('os.write(stop_write, b"x")'));
  });

  // R1/P1b findings: all three predicates fail against the repair-1 source.
  it("drains in an independent Python process rather than a GIL-dependent reader thread", async () => {
    const source = await kernelSource();
    expect(source).toContain('subprocess.Popen([sys.executable, "-I", "-u", "-c", _DRAIN');
    expect(source).toContain("stdin=read, stdout=subprocess.PIPE");
    expect(source).toContain("pass_fds=(stop_read,)");
    expect(source).toContain("selectors.DefaultSelector()");
    expect(source).not.toContain("target=drain");
    expect(source).not.toContain("os.fork(");
  });

  it("routes Python streams by owner thread and reports unowned output loss for the session", async () => {
    const source = await kernelSource();
    expect(source).toContain("class _Stream:");
    expect(source).toContain("if threading.get_ident() != _OWNER:");
    expect(source).toContain("_UNOWNED = True; return len(data)");
    expect(source).toContain("def buffer(self): return _Stream(self.fd, True)");
    expect(source).toContain("for line in lines: self.write(line)");
    expect(source).toContain("_UNOWNED = True; return _null");
    expect(source).toContain("sys.stdout = sys.__stdout__ = _Stream(1)");
    expect(source).toContain("sys.stderr = sys.__stderr__ = _Stream(2)");
    expect(source).toContain('"truncated": _UNOWNED or any(');
    expect(source.match(/_UNOWNED = False/g)).toHaveLength(1);
    expect(source).not.toContain("contextlib.redirect_stdout");
    expect(source).not.toContain("contextlib.redirect_stderr");
  });

  it("marks malformed bytes lost and re-caps replacement text without inventing a capped tail", async () => {
    const source = await kernelSource();
    expect(source).toContain('try: text = self.data.decode("utf-8")');
    expect(source).toContain("except UnicodeDecodeError:");
    expect(source).toContain('codecs.getincrementaldecoder("utf-8")("replace").decode(self.data, final=not self.truncated)');
    expect(source).toContain("self.truncated = True");
    expect(source).toContain("self.truncated |= len(data) > _LIMIT");
    expect(source).toContain('return data[:_LIMIT].decode("utf-8", "ignore")');
    expect(source).not.toContain('return self.data.decode("utf-8", "ignore")');
  });

  // R4/P1b: tests are authored before the corresponding product repair.
  it("fits receipts to the supervisor ASCII frame budget including echoed metadata", async () => {
    const source = await kernelSource();
    expect(source).toContain("_FRAME, _OWNER = 262144,");
    expect(source).toContain('response.update(protocol="omega-python-session/v1", generation=_GENERATION, requestId=request.get("requestId"))');
    expect(source).toContain('while len(json.dumps(response, ensure_ascii=True).encode("utf-8")) > _FRAME:');
    expect(source).toContain('(response["error"], "message")');
    expect(source).toContain("text[:len(text) // 2]");
    expect(source).toContain('response["truncated"] = True');
    expect(source).toContain("response = _fit(response, request)");
    expect(source).toContain('if not text: return {"ok": False, "error": {"code": "frame_too_large"}}');
    expect(source).toContain('data = json.dumps(value, ensure_ascii=True).encode("utf-8", "replace")');
  });

  it("restores and seals captures after close or flush errors", async () => {
    const source = await kernelSource();
    expect(source).toContain("if not stream.closed: stream.flush()");
    expect(source).toContain("and not _streams[self.fd].closed:");
    expect(source.match(/except \(OSError, ValueError\): capture\.truncated = True/g)).toHaveLength(2);
    expect(source).toContain("finally:\n            _streams[fd] = previous; os.dup2(_null, fd)");
    expect(source).toContain("try: stream.close()");
    expect(source).toContain('except (OSError, ValueError): capture.truncated = True\n            os.write(stop_write, b"x")');
    expect(source.indexOf("try: stream.close()")).toBeLessThan(source.indexOf('os.write(stop_write, b"x")'));
    expect(source.indexOf('os.write(stop_write, b"x")')).toBeLessThan(source.indexOf("data = proc.stdout.read(_LIMIT + 1)"));
  });

  it("retries non-EOF sh pages within a drain deadline and reports incomplete output", async () => {
    const source = await kernelSource();
    expect(source).not.toContain('if page["eof"] or page["nextOffset"] <= offset: break');
    expect(source).toContain("drain_deadline = time.monotonic() + 1");
    expect(source).toContain("min(drain_deadline, deadline)");
    expect(source).toContain('if page["eof"]: complete = True; break');
    expect(source).toContain('if page["nextOffset"] <= offset: time.sleep(min(0.01, remaining))');
    expect(source).toContain('out.truncated |= bool(page.get("truncated"))');
    expect(source).toContain('if not complete or out.truncated: result["truncated"] = True');
  });
});

type Receipt = {
  ok: boolean;
  stdout?: string;
  stderr?: string;
  result?: string;
  truncated?: boolean;
  error?: { code?: string; message?: string };
};
type Kernel = { exec(code: string): Promise<Receipt> };

// Real Python is opt-in on the Linux cloud worker only. Normal unit runs (and
// all Mac runs) cannot launch these fixtures. This harness owns its process group.
const cloudOnly = process.platform === "linux" && process.env["OMEGA_PY_KERNEL_CLOUD_TESTS"] === "1";
async function withKernel(source: string, check: (kernel: Kernel) => Promise<void>): Promise<void> {
  if (!cloudOnly) throw new Error("Python kernel integration requires an opted-in Linux cloud worker");
  const { spawn } = await import("node:child_process");
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const directory = await mkdtemp(join(tmpdir(), "omega-kernel-test-"));
  const generation = "kernel-test-generation";
  await writeFile(join(directory, "generation"), generation);
  const child = spawn("python3", ["-I", "-u", "-c", source], {
    cwd: directory,
    env: { ...process.env, OMEGA_PY_SESSION_DIR: directory, OMEGA_PY_MAX_OUTPUT_BYTES: "1024" },
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  let bytes: Buffer = Buffer.alloc(0);
  let diagnostics = "";
  let failure: Error | undefined;
  let sequence = 0;
  let pending: { resolve(value: Receipt): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> } | undefined;
  const fail = (error: Error): void => {
    failure = error;
    if (pending) { clearTimeout(pending.timer); pending.reject(error); pending = undefined; }
  };
  child.on("error", fail);
  child.stdin.on("error", fail);
  child.on("exit", (code, signal) => fail(new Error(`Kernel exited ${code}/${signal}: ${diagnostics}`)));
  child.stderr.on("data", (chunk: Buffer) => { diagnostics = (diagnostics + chunk.toString("utf8")).slice(-4096); });
  child.stdout.on("data", (chunk: Buffer) => {
    try {
      bytes = Buffer.concat([bytes, chunk]);
      if (bytes.length > 1048580) throw new Error("Oversized kernel control frame");
      if (bytes.length < 4) return;
      const length = bytes.readUInt32BE(0);
      if (length > 1048576) throw new Error("Invalid kernel frame length");
      if (bytes.length < length + 4) return;
      if (!pending || bytes.length !== length + 4) throw new Error("Unexpected data on private control pipe");
      const response = JSON.parse(bytes.subarray(4).toString("utf8")) as Receipt;
      bytes = Buffer.alloc(0);
      const waiter = pending;
      pending = undefined;
      clearTimeout(waiter.timer);
      waiter.resolve(response);
    } catch (error) { fail(error instanceof Error ? error : new Error(String(error))); }
  });
  try {
    await check({
      exec(code) {
        if (failure) return Promise.reject(failure);
        if (pending) return Promise.reject(new Error("Fixture expects serial requests"));
        return new Promise<Receipt>((resolve, reject) => {
          const timer = setTimeout(() => fail(new Error("Kernel receipt timeout")), 10000);
          pending = { resolve, reject, timer };
          const body = Buffer.from(JSON.stringify({ op: "exec", code, requestId: `cell-${++sequence}`, generation }));
          const header = Buffer.alloc(4);
          header.writeUInt32BE(body.length);
          child.stdin.write(Buffer.concat([header, body]));
        });
      },
    });
  } finally {
    if (pending) clearTimeout(pending.timer);
    if (child.pid !== undefined) {
      try { process.kill(-child.pid, "SIGKILL"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    }
    await closed;
    await rm(directory, { recursive: true, force: true });
  }
}

describe.skipIf(!cloudOnly)("python session kernel cloud fd capture", () => {
  it("returns raw fd stdout and stderr without parsing payload bytes as control frames", async () => {
    const source = await kernelSource();
    await withKernel(source, async ({ exec }) => {
      const reply = await exec(String.raw`import os
os.write(1, b'\x00\x00\x00\x0b{"ok":true}')
os.write(2, b'diagnostic')
41 + 1`);
      expect(reply).toMatchObject({ ok: true, stdout: '\u0000\u0000\u0000\u000b{"ok":true}', stderr: "diagnostic", result: "42", truncated: false });
      expect(await exec("6 * 7")).toMatchObject({ ok: true, stdout: "", stderr: "", result: "42", truncated: false });
    });
  }, 20000);

  it("captures inherited subprocess stdout and stderr alongside Python stream output", async () => {
    const source = await kernelSource();
    await withKernel(source, async ({ exec }) => {
      const reply = await exec(String.raw`import subprocess, sys
print('python-out', flush=True)
print('python-err', file=sys.stderr, flush=True)
completed = subprocess.run([sys.executable, '-c', 'import os; os.write(1, b"child-out"); os.write(2, b"child-err")'])
completed.returncode`);
      expect(reply).toMatchObject({ ok: true, stdout: "python-out\nchild-out", stderr: "python-err\nchild-err", result: "0", truncated: false });
    });
  }, 20000);

  it("drains floods larger than pipe capacity while capping each stream and resetting the next cell", async () => {
    const source = await kernelSource();
    await withKernel(source, async ({ exec }) => {
      const reply = await exec(String.raw`import os
saved = 73
for index in range(256):
    os.write(1, b'x' * 8192)
    os.write(2, b'y' * 8192)
saved`);
      expect(reply).toMatchObject({ ok: true, stdout: "x".repeat(1024), stderr: "y".repeat(1024), result: "73", truncated: true });
      expect(await exec("saved + 1")).toMatchObject({ ok: true, stdout: "", stderr: "", result: "74", truncated: false });
    });
  }, 20000);

  it("preserves ordered flushed Python binary and split UTF-8 fd writes", async () => {
    const source = await kernelSource();
    await withKernel(source, async ({ exec }) => {
      const reply = await exec(String.raw`import os, sys
print('text|', end='', flush=True)
sys.stdout.buffer.write(b'binary|')
sys.stdout.buffer.flush()
os.write(1, b'\xe2')
os.write(1, b'\x82\xac')
os.write(2, b'\xe2\x82\xac')
None`);
      expect(reply).toMatchObject({ ok: true, stdout: "text|binary|€", stderr: "€", result: "None", truncated: false });
    });
  }, 20000);

  it("retains native diagnostics on exceptions and keeps the kernel alive", async () => {
    const source = await kernelSource();
    await withKernel(source, async ({ exec }) => {
      const reply = await exec(String.raw`import os
os.write(2, b'before-error')
raise ValueError('expected failure')`);
      expect(reply).toMatchObject({ ok: false, stdout: "", stderr: "before-error", truncated: false, error: { code: "python_error" } });
      expect(reply.error?.message).toContain("ValueError: expected failure");
      expect(await exec("9")).toMatchObject({ ok: true, stdout: "", stderr: "", result: "9", truncated: false });
    });
  }, 20000);

  it("does not wait forever for inherited writers or attribute their late output to another cell", async () => {
    const source = await kernelSource();
    await withKernel(source, async ({ exec }) => {
      const reply = await exec(String.raw`import os, subprocess, sys
marker = os.path.join(os.environ['OMEGA_PY_SESSION_DIR'], 'release-child')
script = 'import os, sys, time\nwhile not os.path.exists(sys.argv[1]): time.sleep(0.01)\nos.write(1, b"late-out"); os.write(2, b"late-err")'
child = subprocess.Popen([sys.executable, '-c', script, marker])
None`);
      expect(reply).toMatchObject({ ok: true, stdout: "", stderr: "", result: "None", truncated: true });
      const next = await exec(String.raw`with open(marker, 'w') as release: release.write('ready')
child.wait(timeout=5)
print('current-cell')`);
      expect(next).toMatchObject({ ok: true, stdout: "current-cell\n", stderr: "", truncated: false });
    });
  }, 20000);

  it("completes GIL-holding native floods with capped output and surviving globals", async () => {
    const source = await kernelSource();
    await withKernel(source, async ({ exec }) => {
      const reply = await exec(String.raw`import ctypes
saved = 109
native_write = ctypes.PyDLL(None).write
native_write.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_size_t]
native_write.restype = ctypes.c_ssize_t
for fd, byte in ((1, b'x'), (2, b'y')):
    payload = ctypes.create_string_buffer(byte * 1048576)
    assert native_write(fd, payload, 1048576) == 1048576
saved`);
      expect(reply).toMatchObject({ ok: true, stdout: "x".repeat(1024), stderr: "y".repeat(1024), result: "109", truncated: true });
      expect(await exec("saved + 1")).toMatchObject({ ok: true, stdout: "", stderr: "", result: "110", truncated: false });
    });
  }, 20000);

  it("keeps Event-synchronized thread stdout and stderr out of later cells with honest loss", async () => {
    const source = await kernelSource();
    await withKernel(source, async ({ exec }) => {
      const first = await exec(String.raw`import threading, sys
started, release, done = threading.Event(), threading.Event(), threading.Event()
def emit_later():
    started.set()
    release.wait()
    print('late-text-out')
    print('late-text-err', file=sys.stderr)
    sys.stdout.buffer.write(b'late-binary-out')
    sys.stderr.buffer.write(b'late-binary-err')
    sys.stdout.writelines(['late-lines-out'])
    sys.stderr.buffer.writelines([b'late-lines-err'])
    print('late-dunder-out', file=sys.__stdout__)
    print('late-dunder-err', file=sys.__stderr__)
    done.set()
worker = threading.Thread(target=emit_later)
worker.start()
assert started.wait(5)
None`);
      expect(first).toMatchObject({ ok: true, stdout: "", stderr: "", result: "None", truncated: false });
      const second = await exec(String.raw`release.set()
assert done.wait(5)
worker.join(timeout=5)
assert not worker.is_alive()
print('current-out')
print('current-err', file=sys.stderr)
42`);
      expect(second).toMatchObject({ ok: true, stdout: "current-out\n", stderr: "current-err\n", result: "42", truncated: true });
      // Unowned output is discarded at session scope, not misattributed. The
      // existing wire format has only truncated, so the loss flag stays sticky.
      expect(await exec("43")).toMatchObject({ ok: true, stdout: "", stderr: "", result: "43", truncated: true });
    });
  }, 20000);

  it("replaces short malformed native bytes on both streams and reports loss", async () => {
    const source = await kernelSource();
    await withKernel(source, async ({ exec }) => {
      const reply = await exec(String.raw`import os
os.write(1, b'\xffout')
os.write(2, b'\xfeerr')
None`);
      expect(reply).toMatchObject({ ok: true, stdout: "�out", stderr: "�err", result: "None", truncated: true });
      expect(await exec("7")).toMatchObject({ ok: true, stdout: "", stderr: "", result: "7", truncated: false });
    });
  }, 20000);

  it("keeps replacement-expanded malformed output within each UTF-8 byte cap", async () => {
    const source = await kernelSource();
    await withKernel(source, async ({ exec }) => {
      const reply = await exec(String.raw`import os
os.write(1, b'\xff' * 600)
os.write(2, b'\xfe' * 600)
None`);
      expect(reply).toMatchObject({ ok: true, stdout: "�".repeat(341), stderr: "�".repeat(341), result: "None", truncated: true });
      expect(Buffer.byteLength(reply.stdout ?? "", "utf8")).toBeLessThanOrEqual(1024);
      expect(Buffer.byteLength(reply.stderr ?? "", "utf8")).toBeLessThanOrEqual(1024);
    });
  }, 20000);

  it("distinguishes a cap-boundary partial character from uncapped incomplete UTF-8", async () => {
    const source = await kernelSource();
    await withKernel(source, async ({ exec }) => {
      const capped = await exec(String.raw`import os
os.write(1, b'a' * 1023 + b'\xe2\x82\xac')
os.write(2, b'b' * 1023 + b'\xe2\x82\xac')
None`);
      expect(capped).toMatchObject({ ok: true, stdout: "a".repeat(1023), stderr: "b".repeat(1023), result: "None", truncated: true });
      const incomplete = await exec(String.raw`os.write(1, b'\xe2')
os.write(2, b'\xe2\x82')
None`);
      expect(incomplete).toMatchObject({ ok: true, stdout: "�", stderr: "�", result: "None", truncated: true });
    });
  }, 20000);

  it.each(["stdout", "stderr"] as const)("keeps globals after closing %s normally", async (stream) => {
    const source = await kernelSource();
    await withKernel(source, async ({ exec }) => {
      expect(await exec(`import sys\nsaved = 73\nsys.${stream}.close()\nNone`))
        .toMatchObject({ ok: true, stdout: "", stderr: "", result: "None", truncated: false });
      expect(await exec("print('out'); print('err', file=sys.stderr); saved + 1"))
        .toMatchObject({ ok: true, stdout: "out\n", stderr: "err\n", result: "74", truncated: false });
    });
  }, 20000);

  it.each(["stdout", "stderr"] as const)("keeps globals after closing %s then raising", async (stream) => {
    const source = await kernelSource();
    await withKernel(source, async ({ exec }) => {
      const reply = await exec(`import sys\nsaved = 73\nsys.${stream}.close()\nraise ValueError('after close')`);
      expect(reply).toMatchObject({ ok: false, stdout: "", stderr: "", truncated: false, error: { code: "python_error" } });
      expect(reply.error?.message).toContain("ValueError: after close");
      expect(await exec("print('out'); print('err', file=sys.stderr); saved + 1"))
        .toMatchObject({ ok: true, stdout: "out\n", stderr: "err\n", result: "74", truncated: false });
    });
  }, 20000);

  it.each(["stdout", "stderr"] as const)("seals and restores %s after a flush failure", async (stream) => {
    const source = await kernelSource();
    await withKernel(source, async ({ exec }) => {
      // Leave buffered text, then invalidate only that stream's owned duplicate.
      // Both flush and close can raise EBADF; capture teardown must still finish.
      const reply = await exec(`import os, sys\nsaved = 73\nsys.${stream}.write('unflushed')\nos.close(sys.${stream}.fileno())\nNone`);
      expect(reply).toMatchObject({ ok: true, stdout: "", stderr: "", result: "None", truncated: true });
      expect(await exec("print('out'); print('err', file=sys.stderr); saved + 1"))
        .toMatchObject({ ok: true, stdout: "out\n", stderr: "err\n", result: "74", truncated: false });
    });
  }, 20000);
});

type FramedReceipt = {
  receipt: Receipt & { protocol?: string; generation?: string; requestId?: string };
  frameBytes: number;
};
type DrainObservation = { offset: number; nextOffset: number; text: string; eof: boolean; exit: number | null };
type Supervisor = {
  exec(code: string, requestId?: string): Promise<FramedReceipt>;
  drainTrace(): Promise<DrainObservation[]>;
};

// Composed fixture: execute the actual sibling driver and kernel, with their
// default 32768-byte output caps, and inspect the driver's final ASCII frames.
// Foreground entry avoids its daemonization; tracked Popen objects let teardown
// reap the exact fixture-owned kernel groups even if an assertion/transport fails.
async function withSupervisor(source: string, check: (supervisor: Supervisor) => Promise<void>, setup = ""): Promise<void> {
  if (!cloudOnly) throw new Error("Supervisor integration requires an opted-in Linux cloud worker");
  const modulePath = "./python-session-driver.js";
  const module = await import(modulePath).catch(() => ({})) as Record<string, unknown>;
  const driver = module["PYTHON_SESSION_DRIVER_SOURCE"];
  expect(typeof driver, "PYTHON_SESSION_DRIVER_SOURCE must exist for composed coverage").toBe("string");
  if (typeof driver !== "string") throw new Error("Missing Python supervisor source");
  const { spawn } = await import("node:child_process");
  const { mkdtemp, readFile, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createConnection } = await import("node:net");
  const directory = await mkdtemp(join(tmpdir(), "omega-composed-kernel-"));
  await writeFile(join(directory, "driver.py"), driver);
  await writeFile(join(directory, "kernel.py"), source);
  const bootstrap = String.raw`import os, runpy, signal, subprocess, sys
namespace = runpy.run_path(sys.argv[1], run_name='kernel_fixture')
children, original = [], subprocess.Popen
def tracked(*args, **kwargs):
    child = original(*args, **kwargs)
    children.append(child)
    return child
def stop(*args): raise SystemExit()
subprocess.Popen = tracked
signal.signal(signal.SIGTERM, stop)
try:
    if sys.argv[3]: exec(sys.argv[3], namespace['supervisor'].__globals__)
    namespace['supervisor'](sys.argv[2], os.dup(1))
finally:
    release = namespace['supervisor'].__globals__.get('_test_release')
    if release is not None: release.set()
    for child in children: namespace['terminate'](child)
`;
  const child = spawn("python3", ["-I", "-u", "-c", bootstrap, join(directory, "driver.py"), directory, setup], {
    cwd: directory,
    env: { ...process.env, OMEGA_PY_SESSION_DIR: directory, OMEGA_PY_MAX_OUTPUT_BYTES: "32768", OMEGA_PYTHON_SESSION_LIMITS: "{}" },
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  let diagnostics = "";
  child.stderr.on("data", (chunk: Buffer) => { diagnostics = (diagnostics + chunk.toString("utf8")).slice(-4096); });
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Supervisor readiness timeout: ${diagnostics}`)), 10000);
      const finish = (error?: Error): void => { clearTimeout(timer); if (error) reject(error); else resolve(); };
      child.once("error", (error) => finish(error));
      child.once("exit", () => finish(new Error(`Supervisor exited before readiness: ${diagnostics}`)));
      child.stdout.once("data", (chunk: Buffer) => finish(chunk.toString() === "1" ? undefined : new Error("Invalid supervisor readiness")));
    });
    const generation = (await readFile(join(directory, "generation"), "utf8")).trim();
    let sequence = 0;
    await check({
      async drainTrace() {
        return JSON.parse(await readFile(join(directory, "drain-trace.json"), "utf8")) as DrainObservation[];
      },
      exec(code, requestId = `composed-${++sequence}`) {
        return new Promise<FramedReceipt>((resolve, reject) => {
          const socket = createConnection(join(directory, "ctl.sock"));
          let bytes: Buffer = Buffer.alloc(0);
          let settled = false;
          const fail = (error: Error): void => { if (!settled) { settled = true; reject(error); } socket.destroy(); };
          socket.setTimeout(10000, () => fail(new Error("Composed receipt timeout")));
          socket.once("error", fail);
          socket.once("end", () => { if (!settled) fail(new Error("Supervisor closed without a complete receipt")); });
          socket.once("connect", () => {
            const body = Buffer.from(JSON.stringify({ op: "exec", code, generation, requestId, timeoutMs: 10000 }));
            const header = Buffer.alloc(4);
            header.writeUInt32BE(body.length);
            socket.write(Buffer.concat([header, body]));
          });
          socket.on("data", (chunk: Buffer) => {
            try {
              bytes = Buffer.concat([bytes, chunk]);
              if (bytes.length > 262148) throw new Error("Supervisor response exceeds its frame budget");
              if (bytes.length < 4) return;
              const frameBytes = bytes.readUInt32BE(0);
              if (frameBytes > 262144) throw new Error("Supervisor advertised an oversized frame");
              if (bytes.length < frameBytes + 4) return;
              if (bytes.length !== frameBytes + 4) throw new Error("Unexpected trailing frame bytes");
              const body = bytes.subarray(4);
              if (body.some((byte) => byte > 127)) throw new Error("Driver response was not ASCII serialized");
              const receipt = JSON.parse(body.toString("utf8")) as FramedReceipt["receipt"];
              settled = true;
              socket.destroy();
              resolve({ receipt, frameBytes });
            } catch (error) { fail(error instanceof Error ? error : new Error(String(error))); }
          });
        });
      },
    });
  } finally {
    child.kill("SIGTERM");
    await closed; // Python finally terminates/reaps only its tracked Popen groups.
    await rm(directory, { recursive: true, force: true });
  }
}

describe.skipIf(!cloudOnly)("python session composed frame budget", () => {
  it("keeps default-cap NUL output bounded through the supervisor without losing globals", async () => {
    const source = await kernelSource();
    await withSupervisor(source, async ({ exec }) => {
      const { receipt, frameBytes } = await exec(String.raw`import os
saved = 73
os.write(1, b'\x00' * 32768)
os.write(2, b'\x00' * 32768)
None`);
      expect(receipt).toMatchObject({ ok: true, result: "None", truncated: true, protocol: "omega-python-session/v1" });
      expect(frameBytes).toBeLessThanOrEqual(262144);
      for (const text of [receipt.stdout, receipt.stderr]) {
        expect(text?.length).toBeGreaterThan(0);
        expect(text).toMatch(/^\x00+$/);
        expect(Buffer.byteLength(text ?? "", "utf8")).toBeLessThanOrEqual(32768);
      }
      expect((await exec("saved + 1")).receipt).toMatchObject({ ok: true, result: "74", stdout: "", stderr: "", truncated: false, generation: receipt.generation });
    });
  }, 30000);

  it("budgets supervisor ASCII expansion and echoed request metadata while preserving UTF-8", async () => {
    const source = await kernelSource();
    await withSupervisor(source, async ({ exec }) => {
      const requestId = "\x00".repeat(16000);
      const { receipt, frameBytes } = await exec(String.raw`import os
saved = 83
os.write(1, '\u0080'.encode('utf-8') * 16384)
os.write(2, '\u0080'.encode('utf-8') * 16384)
None`, requestId);
      expect(receipt).toMatchObject({ ok: true, result: "None", truncated: true, requestId });
      expect(frameBytes).toBeLessThanOrEqual(262144);
      for (const text of [receipt.stdout, receipt.stderr]) {
        expect(text?.length).toBeGreaterThan(0);
        expect(text).toMatch(/^\u0080+$/);
        expect(Buffer.byteLength(text ?? "", "utf8")).toBeLessThanOrEqual(32768);
      }
      expect((await exec("saved + 1")).receipt).toMatchObject({ ok: true, result: "84", truncated: false, generation: receipt.generation });
      // This request fits 262144 bytes, but its echoed identity alone leaves no
      // room for a response envelope. Transport failure must not kill globals.
      await expect(exec("saved = 84", "r".repeat(262000)))
        .rejects.toThrow("Supervisor closed without a complete receipt");
      expect((await exec("saved + 1")).receipt).toMatchObject({ ok: true, result: "85", truncated: false, generation: receipt.generation });
    });
  }, 30000);

  it("fits escaped exception receipts through the supervisor and preserves partial globals", async () => {
    const source = await kernelSource();
    await withSupervisor(source, async ({ exec }) => {
      const { receipt, frameBytes } = await exec(String.raw`import os
saved = 93
os.write(1, b'\x00' * 32768)
os.write(2, b'\x00' * 32768)
raise ValueError('\x00' * 32768)`);
      expect(receipt).toMatchObject({ ok: false, truncated: true, error: { code: "python_error" } });
      expect(frameBytes).toBeLessThanOrEqual(262144);
      expect(receipt.error?.message?.length).toBeGreaterThan(0);
      for (const text of [receipt.stdout, receipt.stderr, receipt.error?.message]) {
        expect(Buffer.byteLength(text ?? "", "utf8")).toBeLessThanOrEqual(32768);
      }
      expect((await exec("saved + 1")).receipt).toMatchObject({ ok: true, result: "94", truncated: false, generation: receipt.generation });
    });
  }, 30000);
});

// R5/P1b: gate the REAL command pipe consumed by the driver's drain(job).
// Neither the kernel helper nor the driver's page() response is mocked. Release
// only after page() has produced the actual empty non-EOF page after leader exit.
function delayedCommandDrain(mode: "initial" | "after-prefix" | "never"): string {
  const prefix = mode === "initial" ? 0 : 7;
  return String.raw`_test_release = threading.Event()
_test_prefix, _test_mode = ${prefix}, '${mode}'
_test_thread, _test_page, _test_trace = threading.Thread, page, []
class _TestPipe:
    def __init__(self, stream): self.stream, self.remaining = stream, _test_prefix
    def __enter__(self): return self
    def __exit__(self, *args): self.stream.close()
    def read(self, size):
        if self.remaining:
            chunk = self.stream.read(min(size, self.remaining))
            self.remaining -= len(chunk)
            return chunk
        if not _test_release.wait(30): raise TimeoutError('fixture drain gate was not released')
        return self.stream.read(size)
def _test_start_thread(*args, **kwargs):
    if getattr(kwargs.get('target'), '__name__', '') == 'drain':
        job = kwargs['args'][0]
        job['process'].stdout = _TestPipe(job['process'].stdout)
    return _test_thread(*args, **kwargs)
def _test_observe_page(job, offset, limit):
    # The tiny command fits in the pipe even while its drainer is held.
    job['process'].wait(timeout=5)
    until = time.monotonic() + 5
    while os.path.getsize(job['path']) < _test_prefix:
        if time.monotonic() >= until: raise TimeoutError('fixture prefix was not spooled')
        time.sleep(0.001)
    result = _test_page(job, offset, limit)
    _test_trace.append(dict(offset=offset, nextOffset=result.get('nextOffset'), text=result.get('text'), eof=result.get('eof'), exit=job['process'].poll()))
    with open(os.path.join(os.environ['OMEGA_PY_SESSION_DIR'], 'drain-trace.json'), 'w') as record: json.dump(_test_trace, record)
    if result.get('nextOffset') == offset and not result.get('eof') and offset >= _test_prefix and _test_mode != 'never':
        _test_release.set()
    return result
threading.Thread, page = _test_start_thread, _test_observe_page
`;
}

describe.skipIf(!cloudOnly)("python session composed sh drain", () => {
  it("waits for retained sh output after leader exit and an empty non-EOF page", async () => {
    const source = await kernelSource();
    await withSupervisor(source, async ({ exec, drainTrace }) => {
      const { receipt } = await exec(String.raw`import json, sys
saved = 73
answer = sh([sys.executable, '-I', '-c', 'import os; os.write(1, b"retained-output")'], timeout=5)
print(json.dumps(answer))
saved`);
      expect(receipt).toMatchObject({ ok: true, stderr: "", result: "73", truncated: false });
      expect(await drainTrace()).toContainEqual({ offset: 0, nextOffset: 0, text: "", eof: false, exit: 0 });
      expect(JSON.parse(receipt.stdout ?? "null")).toEqual({ exit: 0, out: "retained-output" });
      expect((await exec("saved + 1")).receipt).toMatchObject({ ok: true, result: "74", truncated: false, generation: receipt.generation });
    }, delayedCommandDrain("initial"));
  }, 30000);

  it("keeps polling sh output after partial progress until the delayed tail reaches EOF", async () => {
    const source = await kernelSource();
    await withSupervisor(source, async ({ exec, drainTrace }) => {
      const { receipt } = await exec(String.raw`import json, sys
answer = sh([sys.executable, '-I', '-c', 'import os; os.write(1, b"prefix|delayed-tail")'], timeout=5)
print(json.dumps(answer))
None`);
      expect(receipt).toMatchObject({ ok: true, stderr: "", truncated: false });
      expect(await drainTrace()).toContainEqual({ offset: 7, nextOffset: 7, text: "", eof: false, exit: 0 });
      expect(JSON.parse(receipt.stdout ?? "null")).toEqual({ exit: 0, out: "prefix|delayed-tail" });
      expect((await drainTrace()).some((page) => page.eof)).toBe(true);
    }, delayedCommandDrain("after-prefix"));
  }, 30000);

  it("returns explicit incomplete sh capture when a post-exit drainer stays blocked", async () => {
    const source = await kernelSource();
    await withSupervisor(source, async ({ exec, drainTrace }) => {
      const { receipt } = await exec(String.raw`import json, sys
saved = 91
answer = sh([sys.executable, '-I', '-c', 'import os; os.write(1, b"prefix|pending-tail")'], timeout=5)
print(json.dumps(answer))
saved`);
      expect(receipt).toMatchObject({ ok: true, stderr: "", result: "91", truncated: false });
      expect(await drainTrace()).toContainEqual({ offset: 7, nextOffset: 7, text: "", eof: false, exit: 0 });
      expect(JSON.parse(receipt.stdout ?? "null")).toEqual({ exit: 0, out: "prefix|", truncated: true });
      // The gate stays closed for 30s; the 10s cell/RPC limit catches an unbounded
      // wait. A successful receipt must arrive on the bounded drain path instead.
      expect((await exec("saved + 1")).receipt).toMatchObject({ ok: true, result: "92", truncated: false, generation: receipt.generation });
    }, delayedCommandDrain("never"));
  }, 30000);

  it("marks sh output incomplete at the retention cap instead of silently dropping bytes", async () => {
    const source = await kernelSource();
    await withSupervisor(source, async ({ exec }) => {
      const { receipt } = await exec(String.raw`import json, sys
answer = sh([sys.executable, '-I', '-c', 'import os; os.write(1, b"x" * 40000)'], timeout=5)
print(json.dumps(dict(exit=answer['exit'], size=len(answer['out']), truncated=answer.get('truncated'), all_x=answer['out'] == 'x' * 32768)))
None`);
      expect(receipt).toMatchObject({ ok: true, stderr: "", truncated: false });
      expect(JSON.parse(receipt.stdout ?? "null")).toEqual({ exit: 0, size: 32768, truncated: true, all_x: true });
    });
  }, 30000);
});
