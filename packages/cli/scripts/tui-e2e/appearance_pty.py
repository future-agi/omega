#!/usr/bin/env python3
"""Drive the full-screen `omega chat` under a real PTY that answers terminal colour queries.

Usage: appearance_pty.py <scenario-json>

The scenario is one JSON object:
  argv        the command to run (the test passes node + the CLI entry + `chat ...`)
  cwd         the workspace directory
  env         the child's whole environment (the test builds it; nothing is inherited)
  cols, rows  the terminal size
  osc11       the colour an OSC 11 query is answered with (e.g. "rgb:ffff/ffff/ffff"), or null for none
  osc11Delay  seconds before that answer is written (a slow SSH or tmux link)
  da1         true to answer a DA1 query (CSI c) the way a terminal does
  da1Delay    seconds before the DA1 answer is written
  steps       ["send", text] | ["wait", needle, seconds] | ["sleep", seconds]

Every terminal answers DA1 and answers queries in the order it received them, so with both delays
equal the colour report always comes first, as on a real link. Waits match the output with escape
sequences removed. Prints one JSON object: ok, failedWait, osc11Queries, da1Queries, the raw output
(latin-1, so every byte survives) and the stripped transcript. Exits 0 when every wait was met.
"""
import fcntl, json, os, pty, re, select, signal, struct, sys, termios, threading, time

scenario = json.loads(sys.argv[1])
OSC11_QUERY = b"\x1b]11;?"
DA1_QUERY = re.compile(rb"\x1b\[0?c")
STRIP = re.compile(r"\x1b\[[0-9;?<>=]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][0-9A-Za-z]|\x1b[=>78]")

pid, fd = pty.fork()
if pid == 0:
    os.chdir(scenario["cwd"])
    os.execve(scenario["argv"][0], scenario["argv"], scenario["env"])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", scenario.get("rows", 24), scenario.get("cols", 80), 0, 0))

lock = threading.Lock()
buf = bytearray()
counts = {"osc11": 0, "da1": 0}
scanned = {"osc11": 0, "da1": 0}


def answer_later(data, delay):
    def go():
        if delay:
            time.sleep(delay)
        try:
            os.write(fd, data)
        except OSError:
            pass
    threading.Thread(target=go, daemon=True).start()


def answer_queries():
    """Answer every query once, by its offset in the output (a query can straddle two reads)."""
    while True:
        j = buf.find(OSC11_QUERY, scanned["osc11"])
        if j < 0:
            break
        scanned["osc11"] = j + len(OSC11_QUERY)
        counts["osc11"] += 1
        if scenario.get("osc11"):
            answer_later(b"\x1b]11;" + scenario["osc11"].encode() + b"\x1b\\", scenario.get("osc11Delay", 0))
    for m in DA1_QUERY.finditer(bytes(buf), scanned["da1"]):
        scanned["da1"] = m.end()
        counts["da1"] += 1
        if scenario.get("da1"):
            answer_later(b"\x1b[?62;22c", scenario.get("da1Delay", 0))


def pump(seconds):
    end = time.time() + seconds
    while time.time() < end:
        ready, _, _ = select.select([fd], [], [], 0.05)
        if not ready:
            continue
        try:
            data = os.read(fd, 65536)
        except OSError:
            return False
        if not data:
            return False
        with lock:
            buf.extend(data)
            answer_queries()
    return True


def transcript():
    return STRIP.sub("", bytes(buf).decode("utf8", "replace"))


ok = True
failed = None
mark = 0
for step in scenario["steps"]:
    if step[0] == "sleep":
        pump(step[1])
    elif step[0] == "send":
        mark = len(transcript())
        os.write(fd, step[1].encode("utf8"))
        pump(0.2)
    else:
        needle, deadline, found = step[1], time.time() + step[2], False
        while time.time() < deadline:
            alive = pump(0.1)
            if needle in transcript()[mark:]:
                found = True
                break
            if not alive:
                break
        if not found:
            ok, failed = False, needle
            break
try:
    os.kill(pid, signal.SIGTERM)
except ProcessLookupError:
    pass
pump(0.5)
try:
    os.kill(pid, signal.SIGKILL)
except ProcessLookupError:
    pass
print(json.dumps({
    "ok": ok,
    "failedWait": failed,
    "osc11Queries": counts["osc11"],
    "da1Queries": counts["da1"],
    "raw": bytes(buf).decode("latin1"),
    "transcript": transcript(),
}))
sys.exit(0 if ok else 1)
