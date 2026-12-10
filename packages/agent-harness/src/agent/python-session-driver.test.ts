import { describe, expect, it } from "vitest";

// Keep the missing BASE module inside each test: every RED is an assertion,
// rather than an unresolved static import aborting test collection.
async function driver(): Promise<Record<string, unknown>> {
  const path = "./python-session-driver.js";
  return await import(path).catch(() => ({})) as Record<string, unknown>;
}

async function source(): Promise<string> {
  const module = await driver();
  expect(module["PYTHON_SESSION_DRIVER_SOURCE"]).toBeTypeOf("string");
  return module["PYTHON_SESSION_DRIVER_SOURCE"] as string;
}

describe("embedded python session driver", () => {
  it("exports the protocol and nonempty Python source", async () => {
    const module = await driver();
    expect(module["PYTHON_SESSION_PROTOCOL"]).toBe("omega-python-session/v1");
    expect(await source()).toContain("omega-python-session/v1");
  });

  it("contains supervisor and one-line client entry modes", async () => {
    const text = await source();
    expect(text).toContain('"supervisor"');
    expect(text).toContain('"client"');
    expect(text).toContain("sys.stdin.buffer.readline(");
    expect(text).toContain("print(json.dumps(");
  });

  it("bounds and frames socket messages with big-endian lengths", async () => {
    const text = await source();
    expect(text).toContain("socket.AF_UNIX");
    expect(text).toContain('struct.pack(">I",');
    expect(text).toContain('struct.unpack(">I",');
    expect(text).toContain("MAX_FRAME = 262144");
    expect(text).toMatch(/if .* > MAX_FRAME:/u);
  });

  it("serializes bounded cell admission and uses dedicated kernel pipes", async () => {
    const text = await source();
    expect(text).toContain("queue.Queue(");
    expect(text).toContain("put_nowait(");
    expect(text).toContain("kernel.py");
    expect(text).toContain("stdin=subprocess.PIPE");
    expect(text).toContain("stdout=subprocess.PIPE");
  });

  it("creates private control paths and generation checks", async () => {
    const text = await source();
    expect(text).toContain("0o700");
    expect(text).toContain('"ctl.sock"');
    expect(text).toContain('"generation"');
    expect(text).toContain('"stale_generation"');
    expect(text).toContain('"session_unavailable"');
  });

  it("detaches the supervisor and starts owned process groups", async () => {
    const text = await source();
    expect(text).toContain("os.setsid()");
    expect(text).toContain("start_new_session=True");
    expect(text).toContain("os.devnull");
    expect(text).toContain("os.dup2(");
  });

  it("kills process groups and reaps owned children", async () => {
    const text = await source();
    expect(text).toContain("os.killpg(");
    expect(text).toContain("os.waitpid(");
    expect(text).toContain(".wait(");
    expect(text).toContain(".poll()");
  });

  it("spools capped job bytes and pages retained output", async () => {
    const text = await source();
    expect(text).toContain("MAX_OUTPUT_BYTES = 32768");
    expect(text).toContain('"jobs"');
    expect(text).toContain('".out"');
    expect(text).toContain("max(0, MAX_OUTPUT_BYTES -");
    expect(text).toContain('"nextOffset"');
    expect(text).toContain('"eof"');
  });

  // P1a repair regressions are deliberately source-only. These four tests
  // also fail by assertion against the original P1a writer source, not just BASE.
  it("opens the spool before spawning and rolls back a failed registry handoff", async () => {
    const text = await source();
    const start = text.slice(text.indexOf('elif op == "start":'), text.indexOf('\n            else:'));
    const opened = start.indexOf('spool = open(path, "wb", buffering=0)');
    const spawned = start.indexOf("process = subprocess.Popen(");
    expect(opened).toBeGreaterThanOrEqual(0);
    expect(spawned).toBeGreaterThan(opened);
    expect(start).toMatch(/try:\n\s+process = subprocess\.Popen\([\s\S]+jobs\[handle\] =[\s\S]+threading\.Thread\([\s\S]+except BaseException:/u);
    expect(start).toMatch(/except BaseException:\n\s+try:\n\s+if process is not None: terminate\(process\)\n\s+finally: jobs\.pop\(handle, None\); spool\.close\(\); os\.unlink\(path\)\n\s+raise/u);
  });

  it("bounds all retained jobs and bytes and reports evicted handles explicitly", async () => {
    const text = await source();
    expect(text).toContain("MAX_JOBS = 64; MAX_RETAINED_BYTES = 2097152");
    expect(text).toContain("MAX_RETAINED_BYTES // MAX_JOBS");
    expect(text).toMatch(/if len\(jobs\) >= MAX_JOBS:\n\s+expired = next\(\(key for key, job in jobs\.items\(\) if job\["drained"\]\), None\)\n\s+if expired is None: return error\("job_limit"\)/u);
    expect(text).toContain('terminate(jobs[expired]["process"]); os.unlink(jobs[expired]["path"]); del jobs[expired]');
    expect(text).toContain('state.update(generation=uuid.uuid4().hex, issued=0)');
    expect(text).toContain('handle = state["generation"] + "-" + str(state["issued"])');
    expect(text).toContain('0 < int(serial) <= state["issued"]');
    expect(text).toContain('"output_expired" if expired and op == "output" else "handle_expired" if expired else "unknown_handle"');
    // Capping storage must not stop pipe draining or let an active spool be evicted.
    expect(text).toContain('while chunk := stream.read(8192): output.write(chunk[:max(0, MAX_OUTPUT_BYTES - output.tell())]); job["bytes"] += len(chunk)');
  });

  it("pages complete UTF-8 characters without advancing over split sequences", async () => {
    const text = await source();
    const paging = text.slice(text.indexOf("def page("), text.indexOf("def daemonize("));
    expect(paging).toContain('drained = job["drained"]');
    expect(paging).toContain("output.read(limit + 3)");
    expect(paging).toContain('offset > end or (data and 128 <= data[0] < 192): return error("invalid_offset")');
    expect(paging).toContain('codecs.getincrementaldecoder("utf-8")()');
    expect(paging).toContain("decoder.decode(data[:limit], final=drained and len(data) <= limit)");
    expect(paging).toContain('except UnicodeDecodeError as exc: return error("invalid_utf8_output", exc)');
    expect(paging).toContain('size = len(text.encode("utf-8"))');
    expect(paging).toContain('if data and not size and len(data) > limit: return error("page_limit_too_small"');
    expect(paging).toContain('"nextOffset": offset + size');
    expect(paging).toContain('"eof": drained and offset + size >= end');
    expect(paging).not.toContain('"replace"');
    expect(text).toMatch(/elif op == "output": return page\(job, max\(0, int\(request\.get\("offset", 0\)\)\), max\(1, min\(8192, int\(request\.get\("limit", 8192\)\)\)\)\)/u);
  });

  it("shares the supervisor default cell timeout with clients lacking its environment", async () => {
    const text = await source();
    expect(text).toContain('def cell_timeout(request, limits=LIMITS): return max(1, int(request.get("timeoutMs", limits.get("cellTimeoutMs", 120000)))) / 1000');
    const supervisor = text.slice(text.indexOf("def supervisor("), text.indexOf("def client("));
    const client = text.slice(text.indexOf("def client("));
    expect(supervisor).toContain('with open(os.path.join(directory, "limits.json"), "w") as output: json.dump(LIMITS, output)');
    expect(supervisor).toContain("deadline = time.monotonic() + cell_timeout(request)");
    expect(client).toContain('with open(os.path.join(directory, "limits.json")) as current: limits = json.load(current)');
    expect(client).toContain("reply = receive(connection.fileno(), time.monotonic() + max(120, cell_timeout(request, limits)) + 5)");
    expect(client).not.toContain('request.get("timeoutMs", 120000)');
  });

  it("includes the complete MVP operation set", async () => {
    const text = await source();
    for (const op of ["exec", "start", "poll", "wait", "kill", "output", "reset"]) {
      expect(text).toContain(`"${op}"`);
    }
  });

  it("imports only explicitly allowed Python standard library modules", async () => {
    const text = await source();
    const allowed = new Set([
      "codecs", "collections", "contextlib", "errno", "json", "os", "pathlib", "queue",
      "secrets", "select", "signal", "socket", "struct", "subprocess", "sys",
      "threading", "time", "uuid"
    ]);
    const modules: string[] = [];
    for (const line of text.split("\n")) {
      const imported = /^\s*import\s+([^;#]+)/u.exec(line)?.[1];
      const from = /^\s*from\s+([\w.]+)\s+import\s/u.exec(line)?.[1];
      if (from !== undefined) modules.push(from.split(".")[0] ?? "");
      if (imported !== undefined) {
        for (const name of imported.split(",")) {
          modules.push(name.trim().split(/\s+as\s+|\./u)[0] ?? "");
        }
      }
    }
    expect(modules.length).toBeGreaterThan(0);
    for (const name of modules) expect(allowed.has(name), `stdlib import ${name}`).toBe(true);
    expect(text).not.toMatch(/\b(?:__import__|importlib)\b/u);
  });
});
