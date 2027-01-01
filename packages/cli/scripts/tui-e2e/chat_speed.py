#!/usr/bin/env python3
"""Times of a real `omega` program in a terminal, with a stand-in model on this machine. Nothing here is a check: the checks count, see
connect/models-dev-size.test.ts, chat/first-turn-payload.test.ts and chat/tui/wheel-step.test.ts. Linux; needs `pip install pyte`.

    chat_speed.py PROGRAM NODE SCENE [RUNS]      PROGRAM: dist-bundle/omega-launch.cjs, NODE: the node to run it with

  version     `omega --version`
  start       first byte, first picture with the message box, ready, and how long each letter took that was typed meanwhile
  owner       the same in a home that was used for months: 5,725 answers about folders, a long history, no repository.
              owner:kept in a project, with compiled code; owner:due with a list of models that has to be asked for anew
  payload     what the first request holds, and the time from Enter to it
  scroll      trackpad streams in a chat of 1,800 lines: pictures, the longest gap, and what comes after the last report

OMEGA_MODELS_DEV names a saved https://models.dev/api.json. Compare two programs in turn on the same processors: a shared machine moves
every number here by more than a small change does."""
import fcntl, http.server, json, os, pty, re, select, shutil, signal, struct, subprocess, sys, tempfile, termios, threading, time
import pyte

PROGRAM, NODE, SCEN = sys.argv[1:4]
RUNS = int(sys.argv[4]) if len(sys.argv) > 4 else 5
ROWS, COLS = int(os.environ.get("ROWS", 61)), int(os.environ.get("COLS", 221))
CATALOG = os.environ.get("OMEGA_MODELS_DEV", "models-dev.json")
bodies, arrivals = [], []
PROTOCOL, GENESIS, CONTRACT = "omega-directory-trust/v1", "genesis", "v2"

count = [0]
def numbered():
    out = []
    for b in range(12):
        for i in range(6): count[0] += 1; out.append(f"L{count[0]:05d} some words of a **paragraph** with `code` in it and a [link](https://example.com/{count[0]}) that go on for a while\n\n")
        out.append("```ts\n");
        for i in range(8): count[0] += 1; out.append(f"const L{count[0]:05d} = compute({i}, 'text', [1, 2, 3]); // comment\n")
        out.append("```\n\n")
        for i in range(5): count[0] += 1; out.append(f"- L{count[0]:05d} an item of a list with words\n")
        out.append("\n")
    return ["".join(out[i:i+8]) for i in range(0, len(out), 8)]

class Model(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *_): pass
    def whole(self, kind, body):
        self.send_response(200); self.send_header("content-type", kind); self.send_header("content-length", str(len(body))); self.end_headers(); self.wfile.write(body)
    def do_GET(self): self.whole("application/json", b'{"object":"list","data":[{"id":"stand-in","object":"model"}]}')
    def do_POST(self):
        arrivals.append(time.perf_counter())
        raw = self.rfile.read(int(self.headers.get("content-length", 0) or 0)); bodies.append(raw)
        body = json.loads(raw)
        asked = next((json.dumps(m.get("content")) for m in reversed(body.get("messages", [])) if m.get("role") == "user"), "")
        if "numbered" in asked: pieces = numbered()
        elif "long answer" in asked: pieces = [f"word{i} " + ("\n\n" if i % 12 == 11 else "") for i in range(1200)]
        else: pieces = ["Hello there."]
        self.send_response(200); self.send_header("content-type", "text/event-stream"); self.send_header("connection", "close"); self.end_headers()
        part = {"id": "c", "created": 1, "model": "stand-in", "object": "chat.completion.chunk"}
        begun = time.monotonic()
        for i, text in enumerate([*pieces, None]):
            choice = {"index": 0, "delta": {}, "finish_reason": "stop"} if text is None else {"index": 0, "delta": {"content": text}}
            usage = {"usage": {"prompt_tokens": 9, "completion_tokens": len(pieces), "total_tokens": 9 + len(pieces)}} if text is None else {}
            self.wfile.write(b"data: " + json.dumps({**part, "choices": [choice], **usage}).encode() + b"\n\n"); self.wfile.flush()
            if len(pieces) > 300: time.sleep(max(0, begun + (i + 1) / 300 - time.monotonic()))
        self.wfile.write(b"data: [DONE]\n\n")

server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Model)
threading.Thread(target=server.serve_forever, daemon=True).start()

STRIP = re.compile(rb"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[P_^][^\x1b]*\x1b\\|\x1b\[[<>=][0-9;:]*[a-zA-Z]|\x1b\[[0-9;]* q|\x1b\[\?[0-9;]*\$p|\x1b\[[0-9;:]*u")

def gone(pid):
    try: return os.waitid(os.P_PID, pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is not None
    except (AttributeError, ChildProcessError): return False

class Pty:
    def __init__(self, home, args=("chat",), cwd=None, extra=None):
        env = {"HOME": home, "PATH": f"{os.path.dirname(NODE)}:/usr/local/bin:/usr/bin:/bin", "LANG": "C.UTF-8", "TERM": "xterm-256color", "COLORTERM": "truecolor", "TERM_PROGRAM": "iTerm.app", "LC_TERMINAL": "iTerm2",
               "OMEGA_TELEMETRY": "0", "DO_NOT_TRACK": "1", "OMEGA_NO_AUTO_UPDATE": "1", "OMEGA_MODELS_DEV_REFRESH": "0",
               "OMEGA_MODEL_BASE_URL": f"http://127.0.0.1:{server.server_address[1]}/v1", "OMEGA_MODEL_API_KEY": "fake-key-000", **(extra or {})}
        env = {k: v for k, v in env.items() if v != ""}; self.out, self.inp, self.replied = [], [], 0
        self.t0 = time.perf_counter()
        self.pid, self.fd = pty.fork()
        if self.pid == 0:
            fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLS, 0, 0))
            os.chdir(cwd or home + "/shop"); os.execve(NODE, [NODE, PROGRAM, *args], env)
        self.tail = b""
    def write(self, data): self.inp.append((time.perf_counter() - self.t0, data)); os.write(self.fd, data)
    def pump(self, seconds, until=None, every=None):
        end = time.perf_counter() + seconds; nxt = time.perf_counter();
        while time.perf_counter() < end:
            if until and until(): return True
            if every and time.perf_counter() >= nxt:
                d = every[1]()
                if d: self.write(d)
                nxt += every[0]
            wait = max(0, min(end, nxt if every else end) - time.perf_counter())
            r, _, _ = select.select([self.fd], [], [], min(0.004, wait))
            if not r: continue
            try: data = os.read(self.fd, 1 << 16)
            except OSError: return bool(until and until())
            self.out.append((time.perf_counter() - self.t0, data))
            seen = self.tail + data
            for q, a in ((b"\x1b]11;?", b"\x1b]11;rgb:1e1e/1e1e/1e1e\x1b\\"), (b"\x1b[6n", b"\x1b[5;1R"), (b"\x1b[c", b"\x1b[?62;22c"), (b"\x1b[0c", b"\x1b[?62;22c")):
                for _ in range(seen.count(q) - self.tail.count(q)): os.write(self.fd, a)
            self.tail = seen[-16:]
        return bool(until and until())
    def raw(self): return b"".join(d for _, d in self.out)
    def end(self):
        try: os.kill(self.pid, signal.SIGKILL)
        except ProcessLookupError: pass
        os.waitpid(self.pid, 0); os.close(self.fd)

class Screen:
    """replays a recording"""
    def __init__(self): self.s = pyte.Screen(COLS, ROWS); self.st = pyte.ByteStream(self.s); self.carry = b""
    def feed(self, data):
        data = self.carry + data; cut = data.rfind(b"\x1b")
        self.carry = b""
        if cut >= 0 and len(data) - cut < 40 and not re.match(rb"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*\x07|[()].|[=>78cDEHM])", data[cut:]): self.carry, data = data[cut:], data[:cut]
        self.st.feed(STRIP.sub(b"", data).replace(b"\x1b[?2026h", b"").replace(b"\x1b[?2026l", b""))
    def text(self): return "\n".join(self.s.display)

def make_home(catalog, trust_entries=0, settle=True):
    home = tempfile.mkdtemp(prefix="omega-speed-"); os.makedirs(home + "/.omega", 0o700)
    json.dump({"backend": "gateway", "model": "stand-in"}, open(home + "/.omega/config.json", "w"))
    os.makedirs(home + "/shop/src"); open(home + "/shop/src/cart.js", "w").write("export const total = 1;\n")
    for w in (["init", "-q", "-b", "main"], ["add", "-A"], ["-c", "user.name=p", "-c", "user.email=p@example.invalid", "commit", "-qm", "start"]): subprocess.run(["git", *w], cwd=home + "/shop", check=True)
    set_catalog(home, catalog)
    return home

def owner_home(kind="due"):
    """a home as full as one that is used for months: 5,725 answers about folders, 1,006 old lines, a home folder of 360 things that is no
    repository. All of it is made up. kind "due": the list of models is two days old, so this start asks for a new one."""
    import hashlib, hmac
    home = make_home("fresh"); o = home + "/.omega/"
    for i in range(300): os.makedirs(f"{home}/folder-{i:03d}/src"); open(f"{home}/folder-{i:03d}/src/a.js", "w").write("1\n")
    for i in range(60): open(f"{home}/note-{i:02d}.md", "w").write("# a note\n" * 40)
    key = os.urandom(32); open(o + "directory-trust.key", "w").write(key.hex() + "\n"); os.chmod(o + "directory-trust.key", 0o600); os.makedirs(o + "directory-trust", 0o700)
    prev, entries = GENESIS, []
    real = os.path.realpath(home)
    dirs = [f"/private/var/folders/xx/some-long-name-of-a-folder/T/task-{i:05d}/workspace" for i in range(5723)] + [real, real + "/shop"]
    for i, d in enumerate(dirs):
        e = {"seq": i + 1, "dir": d, "gitRoot": "", "decision": "trusted", "contractVersion": CONTRACT, "at": "2026-12-01T00:00:00.000Z", "sessionId": f"session-{i:06d}", "prevHash": prev}
        prev = e["hash"] = hmac.new(key, "\n".join([PROTOCOL, str(e["seq"]), *[e[k] for k in ("dir", "gitRoot", "decision", "contractVersion", "at", "sessionId", "prevHash")]]).encode(), hashlib.sha256).hexdigest(); entries.append(e)
    json.dump({"protocol": PROTOCOL, "entries": entries}, open(o + "directory-trust/decisions.json", "w"), indent=2); os.chmod(o + "directory-trust/decisions.json", 0o600)
    with open(o + "chat-input-history.jsonl", "w") as f:
        for i in range(1006): f.write(json.dumps({"text": f"an old line number {i} " + "with some words " * 55}) + "\n")
    os.chmod(o + "chat-input-history.jsonl", 0o600)
    set_catalog(home, kind); return home

def set_catalog(home, kind):
    f = home + "/.omega/models-dev.json"; lst = home + "/.omega/model-list.json"
    now = int(time.time() * 1000)
    for x in (f, lst):
        if os.path.exists(x): os.remove(x)
    if kind == "none": return
    api = open(CATALOG, "rb").read()
    at = now if kind == "fresh" else now - 2 * 86400000
    open(f, "wb").write(b'{"fetchedAt":%d,"api":' % at + api + b"}"); os.chmod(f, 0o600)
    json.dump({"version": 1, "checkedAt": now - (2 * 86400000 if kind == "due" else 0), "providers": {}, "limits": {}, "baselined": ["models.dev"], "firstSeen": {}}, open(lst, "w"))

READY = re.compile(r"asks first|asks before|shift\+tab")
def settle(home, times=2, **more):
    """answers the question about the folder and fills the compiled code"""
    for _ in range(times):
        c = Pty(home, **more); s = Screen(); at = [0]
        def text():
            while at[0] < len(c.out): s.feed(c.out[at[0]][1]); at[0] += 1
            return s.text()
        c.pump(25, lambda: READY.search(text()) or "trust" in text().lower())
        for _ in range(8):
            if READY.search(text()) and "Yes" not in text(): break
            c.pump(1.2); c.write(b"\r")
        c.pump(20, lambda: READY.search(text()) is not None)
        c.pump(1.0)
        if os.environ.get("SHOW"): print(text())
        c.write(b"say hello"); c.pump(0.6); c.write(b"\r"); c.pump(20, lambda: "Hello there." in text()); c.pump(0.6)
        c.write(b"/exit"); c.pump(0.5); c.write(b"\r"); c.pump(8, lambda: gone(c.pid)); c.end()

med = lambda xs: sorted(xs)[len(xs) // 2] if xs else None
def pct(xs, p): return sorted(xs)[min(len(xs) - 1, int(len(xs) * p))] if xs else None

PLACE = "Ask anything"
LETTERS = "the quick brown fox jumps over the lazy dog and then it goes home to sleep for a very long time indeed until morning comes"
def startup(home, args=("chat",), type_for=3.0, **more):
    """types a letter every 33 ms from the first picture of the box on, and says when each stood on the screen"""
    c = Pty(home, args, **more)
    c.pump(20, lambda: b"should we do" in c.raw() or b"What should" in STRIP.sub(b"", c.raw()))
    it = iter(LETTERS); sent = []
    def nxt():
        ch = next(it, None)
        if ch is None: return None
        sent.append(time.perf_counter() - c.t0); return ch.encode()
    c.pump(type_for, every=(0.033, nxt)); c.pump(0.6)
    out, first = c.out, c.out[0][0]
    c.end()
    s = Screen(); ready = None; prompt = None; shown = {}; firstpaint = None
    for t, d in out:
        s.feed(d); tx = s.text()
        if firstpaint is None and tx.strip(): firstpaint = t
        if prompt is None and PLACE in tx: prompt = t
        if ready is None and READY.search(tx): ready = t
        if sent and prompt is not None:
            flat = " ".join(x.strip(" │┃▌▐▏▕>❯") for x in tx.split("\n"))
            n = len(shown)
            while n < len(sent) and LETTERS[: n + 1].rstrip() in flat: shown[n] = t; n += 1
    lat = [(shown[i] - sent[i]) * 1000 for i in shown]
    return {"firstByte": first * 1000, "firstPaint": (firstpaint or 0) * 1000, "prompt": (prompt or 0) * 1000, "firstKeyShown": shown[0] * 1000 if 0 in shown else None, "ready": (ready or 0) * 1000,
            "keyP50": pct(lat, .5), "keyP95": pct(lat, .95), "keyMax": max(lat) if lat else None, "over50": sum(1 for x in lat if x > 50), "lost": len(sent) - len(shown), "keys": len(sent)}

def table(rows):
    keys = rows[0].keys(); return {k: round(med([r[k] for r in rows if r[k] is not None]) or 0, 1) for k in keys}

def scroll():
    home = make_home("fresh"); settle(home)
    c = Pty(home); s = Screen(); at = [0]
    def text():
        while at[0] < len(c.out): s.feed(c.out[at[0]][1]); at[0] += 1
        return s.text()
    c.pump(20, lambda: READY.search(text()) is not None); c.pump(1.5)
    for n in range(int(os.environ.get("TURNS", 8))):
        before = count[0]; c.write(f"numbered {n}".encode()); c.pump(.25); c.write(b"\r"); c.pump(30, lambda: count[0] > before and f"L{count[0]:05d}" in text()); c.pump(.5)
    if os.environ.get("SHOW"): print(text())
    UP, DOWN = b"\x1b[<64;100;30M", b"\x1b[<65;100;30M"
    NUM = re.compile(r"L(\d{5})")
    def play(events, label, settle_s=.8):
        """events: (time, bytes). Position = the smallest and the largest number seen."""
        c.pump(.6); text(); mark = len(c.out); t0 = time.perf_counter(); i = 0; end = events[-1][0] + settle_s
        while time.perf_counter() - t0 < end:
            while i < len(events) and time.perf_counter() - t0 >= events[i][0]: os.write(c.fd, events[i][1]); i += 1
            nxt = events[i][0] if i < len(events) else end
            c.pump(max(0.0005, min(0.004, nxt - (time.perf_counter() - t0))))
        base = t0 - c.t0; frames = []; last = s.text(); rows0 = last.split("\n")
        size = 0
        for t, d in c.out[mark:]:
            size += len(d); s.feed(d); now = s.text()
            if now != last: frames.append((t - base) * 1000); last = now
        at[0] = len(c.out)
        ev = sum(b.count(b"M") if b"<6" in b else 1 for _, b in events); lastEv = events[-1][0] * 1000
        gaps = [b - a for a, b in zip(frames, frames[1:]) if b <= lastEv + 50]
        first = frames[0] - events[0][0] * 1000 if frames else None
        return {"play": label, "events": ev, "frames": len(frames), "firstFrameMs": round(first, 1) if frames else None, "gapP50": round(med(gaps) or 0, 1), "gapP95": round(pct(gaps, .95) or 0, 1), "gapMax": round(max(gaps or [0]), 1), "lagAfterLastMs": round(frames[-1] - lastEv, 1) if frames else None, "KB": round(size / 1024)}
    def top():
        m = NUM.findall(s.text()); return (int(m[0]), int(m[-1])) if m else None
    def measure(events, label):
        text(); a = top(); r = play(events, label); b = top(); r["from"], r["to"] = a, b; return r
    def flick(d, secs=1.2, peak=9):
        """a trackpad flick as iTerm2 sends it: one report for each row, in groups that come each 16 ms and get smaller"""
        out, t = [], 0
        while t < secs: n = max(1, round(peak * (1 - t / secs) ** 2)); out.append((t, d * n)); t += .0167
        return out
    out = [measure([(i * .01, UP) for i in range(100)], "100 even in 1 s"), measure(flick(UP), "flick up"), measure(flick(UP, 1.6, 14), "hard flick up"), measure([(i * .12, UP) for i in range(10)], "slow notches"),
           measure([(i * .033, b"\x1b[5~") for i in range(20)], "PgUp held"), measure(flick(DOWN), "flick down"), measure([(0, b"\x1b[F")], "End")]
    print("\n".join(json.dumps(r) for r in out))
    c.end(); shutil.rmtree(home, ignore_errors=True)

def seconds_version():
    xs = []
    for _ in range(max(RUNS, 15)):
        t = time.perf_counter(); subprocess.run([NODE, PROGRAM, "--version"], stdout=subprocess.DEVNULL, env={"HOME": "/tmp", "PATH": "/usr/bin:/bin"}); xs.append((time.perf_counter() - t) * 1000)
    return {"versionP50": round(med(xs), 1), "min": round(min(xs), 1)}

if __name__ == "__main__":
    out = {}
    if SCEN == "version": out = seconds_version()
    elif SCEN == "scroll": scroll(); sys.exit()
    elif SCEN.startswith("start"):
        kinds = SCEN.split(":")[1].split(",") if ":" in SCEN else ["none", "fresh", "stale"]
        home = make_home("fresh"); settle(home)
        for k in kinds:
            rows = []
            for _ in range(RUNS): set_catalog(home, k); rows.append(startup(home));
            out[k] = table(rows)
        shutil.rmtree(home, ignore_errors=True)
    elif SCEN.startswith("owner"):
        for k in (SCEN.split(":")[1].split(",") if ":" in SCEN else ["fresh", "due"]):
            # "kept": in a project, where the compiled code is kept, and with the list of models as the start before left it
            home = owner_home("fresh" if k == "kept" else k); net = {"OMEGA_MODELS_DEV_REFRESH": ""} if k == "due" else {}
            where = home + "/shop" if k == "kept" else home
            settle(home, 2 if k == "kept" else 1, cwd=where, extra={}); rows = []
            for _ in range(RUNS):
                if k != "kept": set_catalog(home, k)
                rows.append(startup(home, cwd=where, extra=net, type_for=3.5 if k == "kept" else 5.0))
            out["owner-" + k] = table(rows); shutil.rmtree(home, ignore_errors=True)
    elif SCEN == "payload":
        home = make_home("fresh"); settle(home, 1); bodies.clear(); arrivals.clear()
        res = []
        for q in ("fix the failing test in src/cart.js", "hi"):
            c = Pty(home); s = Screen(); at = [0]
            def text():
                while at[0] < len(c.out): s.feed(c.out[at[0]][1]); at[0] += 1
                return s.text()
            c.pump(20, lambda: READY.search(text()) is not None); c.pump(2)
            c.write(q.encode()); c.pump(.6); bodies.clear(); arrivals.clear(); t = time.perf_counter(); c.write(b"\r")
            c.pump(20, lambda: "Hello there." in text()); c.pump(.5); shown = next((x for x, d in c.out if b"there." in d), 0)
            b = json.loads(bodies[0]); sysm = [m for m in b["messages"] if m["role"] in ("system", "developer")]; tools = b.get("tools", [])
            res.append({"q": q, "enterToRequestMs": round((arrivals[0] - t) * 1000, 1), "requests": len(bodies), "bodyChars": len(bodies[0]), "systemChars": sum(len(m["content"]) if isinstance(m["content"], str) else len(json.dumps(m["content"])) for m in sysm), "tools": len(tools), "toolChars": len(json.dumps(tools, separators=(",", ":"))), "names": [x["function"]["name"] for x in tools]})
            c.end()
        out = res; shutil.rmtree(home, ignore_errors=True)
    print(json.dumps(out, indent=1))
