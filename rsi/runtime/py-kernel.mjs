// Persistent per-task Python kernel — fixes the "stateless run_python" harness bug.
// One long-lived python3 process per kernel; the SANDBOX preamble is exec'd ONCE into a
// shared globals dict at startup (its import/open/os.open hooks are process-global, so they
// hold for every later cell — security boundary preserved). Each run() sends ONE code cell as
// base64 over stdin; the driver decodes + exec()s it in the persistent namespace (vars/imports
// survive between cells) and prints a unique sentinel after each cell so we know when output is
// complete. Streaming stdout reader (no read-once deadlock on >64KB output). Per-run timeout
// kills the process and marks the kernel dead. Fail-closed: never runs a cell without SANDBOX.
//
// CONCURRENCY CONTRACT: a kernel is a single stdin/stdout pipe and is safe ONLY for SEQUENTIAL
// run() calls (one agent's tool loop). NEVER share one kernel across concurrent agents
// (Promise.all branches / pooled solve()s) — interleaved cells desync the sentinel. Create one
// kernel per concurrently-running agent and dispose() it when that agent finishes.
import { spawn } from "node:child_process";

// Driver runs inside the child python. It exec's the preamble into G once, then loops:
// read one base64 line (a cell), decode, exec in G with stdout/stderr captured, print the
// captured output, then a unique END sentinel line. Output is capped to keep the model's
// window sane. A blank/EOF line ends the loop.
function driverSource(sentinel) {
  // HARD MEMORY CAP per kernel via a WATCHDOG THREAD (macOS setrlimit(RLIMIT_AS) is broken —
  // it rejects even valid (cap, INF) calls, so an rlimit cannot be relied on here). A daemon
  // thread polls peak RSS every 50ms and os._exit(137)s the kernel the instant a cell exceeds
  // the cap — the runaway PYTHON RUN dies (the org's run() times out -> graceful task failure)
  // instead of the whole machine OOMing. Tunable via OMEGA_PY_MEM_MB (default 1.5GB; 256MB floor).
  const _memMB = Math.max(256, Number(process.env.OMEGA_PY_MEM_MB || 1536));
  const _memBytes = _memMB * 1024 * 1024;
  return [
    "import sys, base64, io, traceback",
    "try:",
    "    import threading as _omthr, resource as _omres, os as _omos, time as _omtime",
    `    _om_cap = ${_memBytes}`,
    "    _om_mult = 1 if sys.platform == 'darwin' else 1024",  // ru_maxrss: bytes on macOS, KB on Linux
    "    def _om_memwatch():",
    "        while True:",
    "            try:",
    "                _rss = _omres.getrusage(_omres.RUSAGE_SELF).ru_maxrss * _om_mult",
    "                if _rss > _om_cap:",
    "                    _omos.write(2, b'[KERNEL] memory cap exceeded - killing run\\n')",
    "                    _omos._exit(137)",
    "            except Exception:",
    "                pass",
    "            _omtime.sleep(0.05)",
    "    _omthr.Thread(target=_om_memwatch, daemon=True).start()",
    "except Exception:",
    "    pass",
    "G = {'__name__': '__main__'}",
    "_PRE = base64.b64decode(sys.stdin.buffer.readline()).decode('utf-8','replace')",
    "try:",
    "    exec(compile(_PRE, '<sandbox_preamble>', 'exec'), G)",
    "except Exception:",
    "    sys.stderr.write('[KERNEL] preamble failed:\\n' + traceback.format_exc())",
    "    sys.stderr.flush()",
    `    sys.stdout.write(${JSON.stringify(sentinel)} + '\\n'); sys.stdout.flush()`,
    "    sys.exit(1)",
    `sys.stdout.write(${JSON.stringify(sentinel)} + '\\n'); sys.stdout.flush()`,  // ready marker
    "while True:",
    "    line = sys.stdin.buffer.readline()",
    "    if not line:",
    "        break",
    "    line = line.strip()",
    "    if not line:",
    "        continue",
    "    try:",
    "        code = base64.b64decode(line).decode('utf-8','replace')",
    "    except Exception:",
    `        sys.stdout.write('[KERNEL] bad cell encoding\\n' + ${JSON.stringify(sentinel)} + '\\n'); sys.stdout.flush(); continue`,
    "    buf = io.StringIO()",
    "    _so, _se = sys.stdout, sys.stderr",
    "    sys.stdout = buf; sys.stderr = buf",
    "    try:",
    "        exec(compile(code, '<cell>', 'exec'), G)",
    "    except SystemExit:",
    "        pass",
    "    except Exception:",
    "        buf.write(traceback.format_exc())",
    "    finally:",
    "        sys.stdout, sys.stderr = _so, _se",
    "    out = buf.getvalue()",
    "    if len(out) > 200000:",
    "        out = out[:200000] + '\\n[KERNEL] output truncated]'",
    "    sys.stdout.write(out)",
    "    if out and not out.endswith('\\n'):",
    "        sys.stdout.write('\\n')",
    `    sys.stdout.write(${JSON.stringify(sentinel)} + '\\n')`,
    "    sys.stdout.flush()",
  ].join("\n");
}

// Create a persistent Python kernel. PY = python interpreter path; sandbox = preamble source text.
// Returns { run(code, timeoutMs) -> Promise<{stdout}|{error}>, dispose() }.
export function createPyKernel(PY, sandbox) {
  const sentinel = "<<<OMEGA_CELL_END_" + Math.random().toString(36).slice(2) + Date.now().toString(36) + ">>>";
  let dead = false;
  let deadReason = "";
  let proc = null;
  let acc = "";            // accumulated stdout
  let waiter = null;       // { resolve, timer } for the in-flight run()
  let queue = Promise.resolve(); // serialize run() calls per kernel

  function markDead(reason) {
    if (dead) return;
    dead = true; deadReason = reason;
    try { proc && proc.kill("SIGKILL"); } catch {}
    if (waiter) { const w = waiter; waiter = null; clearTimeout(w.timer); w.resolve({ error: "[KERNEL] " + reason }); }
  }

  function start() {
    proc = spawn(PY, ["-u", "-c", driverSource(sentinel)], { stdio: ["pipe", "pipe", "pipe"] });
    proc.stdout.setEncoding("utf-8");
    proc.stdout.on("data", (chunk) => {
      acc += chunk;
      // Resolve as many completed cells as the buffer contains (only one waiter at a time).
      let idx;
      while (waiter && (idx = acc.indexOf(sentinel)) !== -1) {
        const out = acc.slice(0, idx);
        acc = acc.slice(idx + sentinel.length).replace(/^\n/, "");
        const w = waiter; waiter = null; clearTimeout(w.timer);
        w.resolve({ stdout: out });
      }
    });
    let errBuf = "";
    proc.stderr.on("data", (c) => { errBuf += String(c); if (errBuf.length > 8000) errBuf = errBuf.slice(-8000); });
    proc.on("error", (e) => markDead("spawn error: " + String(e && e.message).slice(0, 200)));
    proc.on("exit", (code) => markDead("python exited (code " + code + ")" + (errBuf ? ": " + errBuf.slice(-400) : "")));
    // Handle async pipe errors (e.g. EPIPE when writing to a stdin whose process just died): an
    // unhandled 'error' on a stream throws and crashes the whole Node process (killing every
    // concurrent pool task). Convert them to a clean fail-closed kernel-death instead.
    proc.stdin.on("error", (e) => markDead("stdin error: " + String(e && e.message).slice(0, 120)));
    proc.stdout.on("error", () => {});
    proc.stderr.on("error", () => {});
    // Feed the preamble (base64) as the first line; the driver exec's it before any cell.
    try {
      proc.stdin.write(Buffer.from(sandbox, "utf-8").toString("base64") + "\n");
    } catch (e) { markDead("preamble write failed: " + String(e && e.message)); }
  }

  // Wait for the kernel's ready marker (the sentinel emitted after the preamble exec).
  function ready(timeoutMs) {
    return new Promise((resolve) => {
      const idx = acc.indexOf(sentinel);
      if (idx !== -1) { acc = acc.slice(idx + sentinel.length).replace(/^\n/, ""); return resolve(true); }
      if (dead) return resolve(false);
      const timer = setTimeout(() => { waiter = null; markDead("startup timeout"); resolve(false); }, timeoutMs);
      waiter = { resolve: (r) => resolve(r && !r.error ? true : (r && r.stdout !== undefined)), timer };
    });
  }

  start();
  const readyP = ready(30000);

  function runOne(code, timeoutMs) {
    return new Promise((resolve) => {
      if (dead) return resolve({ error: "[KERNEL] dead: " + deadReason });
      const timer = setTimeout(() => {
        // Cell hung past budget — the process is poisoned (cell may still be running). Kill it.
        waiter = null;
        markDead("cell timeout after " + timeoutMs + "ms");
        resolve({ error: "[KERNEL] timeout after " + timeoutMs + "ms" });
      }, timeoutMs);
      waiter = { resolve: (r) => resolve(r), timer };
      try {
        proc.stdin.write(Buffer.from(String(code), "utf-8").toString("base64") + "\n");
      } catch (e) {
        clearTimeout(timer); waiter = null;
        markDead("stdin write failed: " + String(e && e.message));
        resolve({ error: "[KERNEL] write failed" });
      }
    });
  }

  // Serialize run() per kernel so two awaited calls in the same agent loop can't interleave.
  function run(code, timeoutMs = 150000) {
    const p = queue.then(async () => {
      const ok = await readyP;
      if (!ok || dead) return { error: "[KERNEL] not ready: " + (deadReason || "startup failed") };
      return runOne(code, timeoutMs);
    });
    queue = p.then(() => {}, () => {});
    return p;
  }

  function dispose() { markDead("disposed"); }

  return { run, dispose };
}
