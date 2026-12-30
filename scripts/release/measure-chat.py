#!/usr/bin/env python3
"""Measures what an open chat costs, with a model that stands in on this machine. Linux only; prints one line of JSON.

    python3 scripts/release/measure-chat.py    (the bundle in packages/cli/dist-bundle)

No number is a time on the clock, because the machines of the checks are shared and differ. Processor time is given as a multiple of a
fixed piece of work of Node on the same machine, and the rest is counted. The chat runs without the full screen: in it an answer
moves every row of the window, so what a frame costs too much would not be seen.

  start      processor time of a later start until the chat is ready
  enter      processor time from Enter until the request is at the model, for a later message
  memory     memory of the chat 3 s after it is ready, in MB (what it shares with others counts by its share)
  key        bytes that the terminal gets for one typed letter
  answer     bytes that the terminal gets for each row of an answer that comes in 200 pieces a second
  wakeups    how often the main thread wakes up in a second while nobody touches the chat
  requests   requests to the model for one message
  stall      the longest time in ms in which a chat in a window of 80 x 24 reads no key, from its launch until a first answer has settled. On a
             machine that needs longer for the fixed piece of work than FAST_WORK_S it counts for so much less
  waited     programs that it waited for in that time, with the event loop held
  json       the largest JSON text in KB that it read or wrote in one piece in that time
"""
import fcntl, http.server, json, os, pty, re, select, shutil, signal, struct, subprocess, tempfile, termios, threading, time

HERE = os.path.dirname(os.path.abspath(__file__))
BUNDLE = os.path.abspath(os.path.join(HERE, "../../packages/cli/dist-bundle"))
PROGRAM = os.path.join(BUNDLE, "omega-launch.cjs")
NODE = os.path.realpath(shutil.which("node"))
STARTS, LETTERS, REST_S = 5, "the quick brown fox jumps over", 10
WORK = "let n=0;for(let i=0;i<60;i++){const o=JSON.parse(JSON.stringify(Array.from({length:2e4},(_,k)=>({k,s:'a'+k}))));n+=o.filter(x=>/7$/.test(x.s)).length}process.exit(n>0?0:1)"
FAST_WORK_S = 1.7  # the fixed piece of work on the server of 2026 where the limit was set
TICK = os.sysconf("SC_CLK_TCK")
arrived = []


class Model(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_):
        pass

    def do_GET(self):
        self.whole("application/json", b'{"object":"list","data":[{"id":"stand-in","object":"model"}]}')

    def whole(self, kind, body):
        self.send_response(200)
        self.send_header("content-type", kind)
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("content-length", 0) or 0)))
        arrived.append(cpu(chat.pid) if chat else 0)
        asked = next((json.dumps(m.get("content")) for m in reversed(body.get("messages", [])) if m.get("role") == "user"), "")
        pieces = [f"word{i} " + ("\n" if i % 12 == 11 else "") for i in range(480)] if "a long answer" in asked else ["Hello there."]
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.send_header("connection", "close")
        self.end_headers()
        part = {"id": "c", "created": 1, "model": "stand-in", "object": "chat.completion.chunk"}
        begun = time.monotonic()
        for i, text in enumerate([*pieces, None]):
            choice = {"index": 0, "delta": {}, "finish_reason": "stop"} if text is None else {"index": 0, "delta": {"content": text}}
            usage = {"usage": {"prompt_tokens": 9, "completion_tokens": len(pieces), "total_tokens": 9 + len(pieces)}} if text is None else {}
            self.wfile.write(b"data: " + json.dumps({**part, "choices": [choice], **usage}).encode() + b"\n\n")
            self.wfile.flush()
            time.sleep(max(0, begun + (i + 1) / 200 - time.monotonic()) if len(pieces) > 1 else 0)
        self.wfile.write(b"data: [DONE]\n\n")


def cpu(pid):
    """Processor seconds of a process and of the children it has waited for."""
    with open(f"/proc/{pid}/stat") as f:
        parts = f.read().rsplit(")", 1)[1].split()
    return sum(int(x) for x in parts[11:15]) / TICK


def fixed_work():
    best = float("inf")
    for _ in range(3):
        child = subprocess.Popen([NODE, "-e", WORK])
        _, status, used = os.wait4(child.pid, 0)
        assert status == 0, "the fixed piece of work failed"
        best = min(best, used.ru_utime + used.ru_stime)
    return best


ESCAPE = re.compile(rb"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[P_][^\x1b]*\x1b\\|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[()][0-9A-Za-z]|\x1b[=>78cDEHM]")
READY = re.compile(r"asks first|asks before|shift\+tab")


class Chat:
    def __init__(self, home, gaps=None, key=None):
        self.seen, self.answered = b"", 0
        env = {"HOME": home, "PATH": f"{os.path.dirname(NODE)}:/usr/local/bin:/usr/bin:/bin", "LANG": "C.UTF-8", "TERM": "xterm-256color", "COLORTERM": "truecolor", "OMEGA_TELEMETRY": "0",
               "DO_NOT_TRACK": "1", "OMEGA_NO_AUTO_UPDATE": "1", "OMEGA_MODEL_BASE_URL": f"http://127.0.0.1:{server.server_address[1]}/v1", "OMEGA_MODEL_API_KEY": "fake-key-000"}
        self.pid, self.fd = pty.fork()
        if self.pid == 0:
            fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", *((34, 120) if gaps is None else (24, 80)), 0, 0))
            os.chdir(home + "/shop")
            if gaps is not None:
                env.update(OMEGA_MEASURE_GAPS=gaps, OMEGA_MEASURE_PROGRAM=PROGRAM)
            if key is not None:
                env[key] = "fake-key-000"
            os.execve(NODE, [NODE, *([PROGRAM, "chat", "--no-fullscreen"] if gaps is None else [os.path.join(HERE, "measure-gaps.cjs"), "chat", *([] if key is None else ["--backend", "gateway"])])], env)

    def pump(self, seconds, until=None):
        """Reads what the chat writes, for so long or until `until` is true. A terminal answers when it is asked, so this does too."""
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            if until is not None and until():
                return True
            ready, _, _ = select.select([self.fd], [], [], min(0.01, max(0, end - time.monotonic())))
            if not ready:
                continue
            try:
                self.seen += os.read(self.fd, 1 << 16)
            except OSError:
                break
            new, self.answered = self.seen[self.answered:], len(self.seen)
            for question, answer in ((b"\x1b]11;?", b"\x1b]11;rgb:1e1e/1e1e/1e1e\x1b\\"), (b"\x1b[6n", b"\x1b[5;1R"), (b"\x1b[c", b"\x1b[?62;22c")):
                if question in new:
                    os.write(self.fd, answer)
        return until is None

    def text(self, start=0):
        return ESCAPE.sub(b"", self.seen[start:]).decode("utf8", "replace")

    def ready(self):
        def is_ready():
            text = self.text()
            return "What should we do?" in text and READY.search(text) is not None

        asked = lambda: "trust" in self.text().lower() and "enter" in self.text().lower()
        self.pump(60, lambda: is_ready() or asked())
        for _ in range(8):
            if is_ready():
                break
            self.pump(1.5)
            os.write(self.fd, b"\r")
        if not self.pump(60, is_ready):
            raise SystemExit("the chat did not get ready; its screen: " + self.text()[-1500:])
        return cpu(self.pid)

    def say(self, words, last):
        self.pump(0.5)
        os.write(self.fd, words.encode())
        self.pump(0.5)
        arrived.clear()
        start, before = len(self.seen), cpu(self.pid)
        os.write(self.fd, b"\r")
        if not self.pump(60, lambda: last in self.text(start)):
            raise SystemExit("no answer on the screen; it shows: " + self.text(start)[-1500:])
        self.pump(1)
        return arrived[0] - before, len(arrived), len(self.seen) - start

    def end(self):
        os.kill(self.pid, signal.SIGKILL)
        os.waitpid(self.pid, 0)
        os.close(self.fd)


def middle(numbers):
    return sorted(numbers)[len(numbers) // 2]


def switches(pid):
    with open(f"/proc/{pid}/task/{pid}/status") as f:
        return int(re.search(r"^voluntary_ctxt_switches:\s+(\d+)", f.read(), re.M).group(1))


def share_of_memory(pid):
    with open(f"/proc/{pid}/smaps_rollup") as f:
        return int(re.search(r"^Pss:\s+(\d+)", f.read(), re.M).group(1)) / 1024


chat = None
server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Model)
threading.Thread(target=server.serve_forever, daemon=True).start()
home = tempfile.mkdtemp(prefix="omega-measure-")
try:
    os.makedirs(home + "/.omega", 0o700)
    with open(home + "/.omega/config.json", "w") as f:
        json.dump({"backend": "gateway", "model": "stand-in"}, f)
    os.makedirs(home + "/shop/src")
    with open(home + "/shop/src/cart.js", "w") as f:
        f.write("export const total = 1;\n")
    for words in (["init", "-q", "-b", "main"], ["add", "-A"], ["-c", "user.name=p", "-c", "user.email=p@example.invalid", "commit", "-qm", "start"]):
        subprocess.run(["git", *words], cwd=home + "/shop", check=True)
    work = fixed_work()
    # The first starts answer the question about the folder and fill the compiled code that a later start uses.
    for _ in range(2):
        chat = Chat(home)
        chat.ready()
        chat.say("say hello", "Hello there.")
        os.write(chat.fd, b"/exit\r")
        chat.pump(8, lambda: os.waitid(os.P_PID, chat.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is not None)
        chat.end()
    starts, memory = [], []
    for n in range(STARTS):
        chat = Chat(home)
        starts.append(chat.ready())
        chat.pump(3)
        memory.append(share_of_memory(chat.pid))
        if n < STARTS - 1:
            chat.end()
    stalls, waited, texts = [], [], []
    kept = chat
    for n in range(STARTS):
        gaps = f"{home}/gaps-{n}.json"
        chat = Chat(home, gaps)
        chat.ready()
        chat.say("say hello", "Hello there.")
        with open(gaps) as f:
            held = json.load(f)
        stalls.append(max(length for _, length in held["gaps"]))
        waited.append(held["waitedFor"])
        texts.append(held["json"])
        chat.end()
    keyStalls = []
    for n in range(STARTS):
        gaps = f"{home}/gaps-key-{n}.json"
        chat = Chat(home, gaps, "OPENAI_API_KEY")
        chat.ready()
        chat.say("say hello", "Hello there.")
        with open(gaps) as f:
            keyStalls.append(max(length for _, length in json.load(f)["gaps"]))
        chat.end()
    chat = kept
    asked = [chat.say(f"say hello {n}", "Hello there.") for n in range(6)]
    chat.pump(2)
    before = len(chat.seen)
    for letter in LETTERS:
        os.write(chat.fd, letter.encode())
        chat.pump(0.08)
    key = (len(chat.seen) - before) / len(LETTERS)
    os.write(chat.fd, b"\x15")
    chat.pump(25)  # V8 and the chat put things away for a while after work
    before = switches(chat.pid)
    chat.pump(0.001)
    time.sleep(REST_S)
    wakeups = (switches(chat.pid) - before) / REST_S
    _, _, size = chat.say("a long answer please", "word479")
    chat.end()
    print(json.dumps({"start": round(middle(starts) / work, 2), "enter": round(middle([a for a, _, _ in asked[1:]]) / work, 3), "memory": round(middle(memory)), "key": round(key), "answer": round(size / 40),
                      "wakeups": round(wakeups, 2), "requests": max(n for _, n, _ in asked), "stall": round(middle(stalls) / max(1, work / FAST_WORK_S)), "stallWithKey": round(middle(keyStalls) / max(1, work / FAST_WORK_S)), "waited": max(len(names) for names in waited), "waitedFor": max(waited, key=len), "json": round(max(texts) / 1000), "stalls": stalls, "fixedWorkMs": round(work * 1000), "startMs": round(middle(starts) * 1000)}))
finally:
    shutil.rmtree(home, ignore_errors=True)
