/** Python 3.8+: initial stdin/stdout PIPEs carry 4-byte big-endian length + UTF-8 JSON (max 262144 bytes); private dup FDs retain control.
 * OMEGA_PY_SESSION_DIR + generation file; ctl.sock helpers need concurrent service; timeouts are seconds. Output cap: 32768 bytes/field.
 * Receipts fit the supervisor's ASCII JSON budget including its envelope; shortening preserves Unicode and flags truncation.
 * Independent drainers seal within 1s/stream then discard late bytes until EOF/reap. Unowned Python writes flag sticky session loss.
 * sh drains for at most 1s after exit (or remaining timeout); cap/deadline/loss adds truncated:true to its {exit,out} result.
 */
export const PYTHON_SESSION_KERNEL_SOURCE: string = String.raw`
import ast, codecs, contextlib, io, json, os, socket, struct, subprocess, sys, threading, time, traceback, uuid
_DIR = os.environ["OMEGA_PY_SESSION_DIR"]
_LIMIT = max(1, min(32768, int(os.environ.get("OMEGA_PY_MAX_OUTPUT_BYTES", "32768"))))
_FRAME, _OWNER = 262144, threading.get_ident(); _UNOWNED = False
with open(os.path.join(_DIR, "generation"), encoding="utf-8") as source: _GENERATION = source.read(256).strip()
_reader, _writer = os.fdopen(os.dup(0), "rb"), os.fdopen(os.dup(1), "wb")
_null = os.open(os.devnull, os.O_RDWR)
for fd in (0, 1, 2): os.dup2(_null, fd)
def _read(stream, size):
    data = bytearray()
    while len(data) < size:
        chunk = stream.read(size - len(data))
        if not chunk: raise EOFError("session control closed")
        data.extend(chunk)
    return bytes(data)
def _receive(stream):
    size = struct.unpack(">I", _read(stream, 4))[0]
    if size > _FRAME: raise ValueError("session frame too large")
    return json.loads(_read(stream, size))
def _send(stream, value):
    data = json.dumps(value, ensure_ascii=True).encode("utf-8", "replace")
    if len(data) > _FRAME: raise ValueError("session frame too large")
    stream.write(struct.pack(">I", len(data)) + data); stream.flush()
def _fit(response, request):
    response.update(protocol="omega-python-session/v1", generation=_GENERATION, requestId=request.get("requestId"))
    fields = [(response, key) for key in ("stdout", "stderr", "result") if key in response] + ([(response["error"], "message")] if "error" in response else [])
    while len(json.dumps(response, ensure_ascii=True).encode("utf-8")) > _FRAME:
        owner, key = max(fields, key=lambda item: len(item[0].get(item[1], "")), default=({}, "")); text = owner.get(key, "")
        if not text: return {"ok": False, "error": {"code": "frame_too_large"}}
        owner[key] = text[:len(text) // 2]; response["truncated"] = True
    return response
def _rpc(op, **fields):
    request = dict(fields, op=op, **{"requestId": uuid.uuid4().hex, "generation": _GENERATION})
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
        sock.connect(os.path.join(_DIR, "ctl.sock"))
        with sock.makefile("rwb") as stream: _send(stream, request); reply = _receive(stream)
    if not reply.get("ok"): raise RuntimeError(reply.get("error", "supervisor request failed"))
    return reply
def bg(cmd): return _rpc("start", command=cmd)["handle"]
def poll(handle): return _rpc("poll", handle=handle)
def wait(handle, timeout): return _rpc("wait", handle=handle, timeoutMs=max(0, int(timeout * 1000)))
def kill(handle): return _rpc("kill", handle=handle)
def output(handle, offset=0, limit=8192): return _rpc("output", handle=handle, offset=offset, limit=limit)
def sh(cmd, timeout=None):
    if timeout is not None and timeout < 0: raise ValueError("timeout must be nonnegative")
    deadline = None if timeout is None else time.monotonic() + timeout
    handle = bg(cmd); state = poll(handle)
    while state["state"] == "running":
        remaining = 1 if deadline is None else deadline - time.monotonic()
        if remaining <= 0: kill(handle); raise TimeoutError("command timed out")
        state = wait(handle, min(1, remaining))
    out, offset, complete = _Capture(), 0, False
    drain_deadline = time.monotonic() + 1
    if deadline is not None: drain_deadline = min(drain_deadline, deadline)
    while len(out.data) < _LIMIT:
        page = output(handle, offset, min(8192, _LIMIT - len(out.data))); out.write(page["text"])
        out.truncated |= bool(page.get("truncated"))
        if page["eof"]: complete = True; break
        remaining = drain_deadline - time.monotonic()
        if remaining <= 0: break
        if page["nextOffset"] <= offset: time.sleep(min(0.01, remaining))
        offset = page["nextOffset"]
    result = {"exit": state.get("exit"), "out": out.getvalue()}
    if not complete or out.truncated: result["truncated"] = True
    return result
class _Capture(io.TextIOBase):
    def __init__(self): self.data, self.truncated = bytearray(), False
    def append(self, chunk):
        remaining = _LIMIT - len(self.data)
        self.truncated |= len(chunk) > remaining; self.data.extend(chunk[:remaining])
    def write(self, text):
        self.append(text[:_LIMIT + 1].encode("utf-8", "replace")); return len(text)
    def getvalue(self):
        try: text = self.data.decode("utf-8")
        except UnicodeDecodeError:
            text = codecs.getincrementaldecoder("utf-8")("replace").decode(self.data, final=not self.truncated)
            self.truncated = True
        data = text.encode("utf-8"); self.truncated |= len(data) > _LIMIT
        return data[:_LIMIT].decode("utf-8", "ignore")
_DRAIN = '''
import os, selectors, sys, time
limit, stop = map(int, sys.argv[1:]); buf = bytearray(); lost = done = False; end = None
sel = selectors.DefaultSelector()
sel.register(0, selectors.EVENT_READ); sel.register(stop, selectors.EVENT_READ)
while not done or end is None:
    events = sel.select(None if end is None else max(0, end - time.monotonic()))
    if not events: break
    for key, _ in events:
        if key.fd == stop:
            os.read(stop, 1); sel.unregister(stop); end = time.monotonic() + 1
        else:
            chunk = os.read(0, 8192)
            if not chunk: done = True; sel.unregister(0)
            else:
                room = limit - len(buf); lost |= len(chunk) > room; buf.extend(chunk[:room])
    if end is not None and time.monotonic() >= end: break
with os.fdopen(1, "wb") as report: report.write(bytes([lost or not done]) + buf)
while not done: done = not os.read(0, 8192)
'''
_streams = {fd: os.fdopen(os.dup(fd), "w", encoding="utf-8") for fd in (1, 2)}
class _Stream:
    def __init__(self, fd, binary=False): self.fd, self.binary = fd, binary
    def __getattr__(self, name): return getattr(_streams[self.fd], name)
    @property
    def buffer(self): return _Stream(self.fd, True)
    def write(self, data):
        global _UNOWNED
        if threading.get_ident() != _OWNER:
            _UNOWNED = True; return len(data)
        return (_streams[self.fd].buffer if self.binary else _streams[self.fd]).write(data)
    def writelines(self, lines):
        for line in lines: self.write(line)
    def flush(self):
        if threading.get_ident() == _OWNER and not _streams[self.fd].closed: _streams[self.fd].flush()
    def fileno(self):
        global _UNOWNED
        if threading.get_ident() == _OWNER: return _streams[self.fd].fileno()
        _UNOWNED = True; return _null
sys.stdout = sys.__stdout__ = _Stream(1)
sys.stderr = sys.__stderr__ = _Stream(2)
@contextlib.contextmanager
def _capture(fd, capture):
    read, write = os.pipe(); stop_read, stop_write = os.pipe()
    proc = subprocess.Popen([sys.executable, "-I", "-u", "-c", _DRAIN, str(_LIMIT), str(stop_read)], stdin=read, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, pass_fds=(stop_read,))
    os.close(read); os.close(stop_read); os.dup2(write, fd); os.close(write)
    stream = os.fdopen(os.dup(fd), "w", buffering=1, encoding="utf-8", errors="replace")
    previous, _streams[fd] = _streams[fd], stream
    try: yield
    finally:
        try:
            if not stream.closed: stream.flush()
        except (OSError, ValueError): capture.truncated = True
        finally:
            _streams[fd] = previous; os.dup2(_null, fd)
            try: stream.close()
            except (OSError, ValueError): capture.truncated = True
            os.write(stop_write, b"x"); os.close(stop_write)
            data = proc.stdout.read(_LIMIT + 1); proc.stdout.close()
            threading.Thread(target=proc.wait, daemon=True).start()
            capture.append(data[1:]); capture.truncated |= bool(data[0])
_globals = {"__name__": "__main__", "__builtins__": __builtins__, "sh": sh, "bg": bg, "poll": poll, "wait": wait, "kill": kill, "output": output}
def _execute(code):
    stdout, stderr, result, error = (_Capture() for _ in range(4)); ok, tail = True, None
    with _capture(1, stdout), _capture(2, stderr):
        try:
            tree = ast.parse(code, "<python_session>", "exec"); tail = tree.body.pop() if tree.body and isinstance(tree.body[-1], ast.Expr) else None
            exec(compile(tree, "<python_session>", "exec"), _globals, _globals)
            if tail is not None: result.write(repr(eval(compile(ast.Expression(tail.value), "<python_session>", "eval"), _globals, _globals)))
        except BaseException: ok = False; traceback.print_exc(file=error)
    values = [s.getvalue() for s in (stdout, stderr, result, error)]
    response = {"ok": ok, "stdout": values[0], "stderr": values[1], "truncated": _UNOWNED or any(s.truncated for s in (stdout, stderr, result, error))}
    if ok and tail is not None: response["result"] = values[2]
    if not ok: response["error"] = {"code": "python_error", "message": values[3]}
    return response
while True:
    try: request = _receive(_reader)
    except EOFError: break
    if request.get("generation") != _GENERATION: response = {"ok": False, "error": {"code": "stale_generation"}}
    elif request.get("op") != "exec": response = {"ok": False, "error": {"code": "invalid_operation"}}
    else: response = _execute(request.get("code"))
    response = _fit(response, request); _send(_writer, response)
`;
