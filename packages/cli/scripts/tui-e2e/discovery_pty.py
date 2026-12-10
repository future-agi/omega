#!/usr/bin/env python3
"""Run one command under a real PTY, drive it with keys, and return every byte it wrote.

Usage: discovery_pty.py <spec-json>

The spec is one JSON object:
  argv   the command (argv[0] is looked up on the spec's PATH)
  cwd    its working directory
  env    its whole environment; nothing is inherited from this process
  cols   terminal width; rows: terminal height
  steps  run in order:
           ["send", text]              write text (escapes such as \\x10, \\r and \\x1b[B are decoded)
           ["wait", needle, seconds]   read until needle appears, ANSI sequences removed, in the output
                                       after the previous wait's match; fail the run if it does not
           ["quiet", seconds, max]     read until nothing has arrived for `seconds` (at most `max`)
           ["mark"]                    record how many bytes have arrived so far

Prints {"ok", "failedWait", "marks", "raw"}: raw is every byte the program wrote, base64, for the caller
to replay in a terminal emulator of the same size, and marks the byte counts the mark steps recorded.
The child gets SIGTERM at the end, SIGKILL 3 s later.
Used by src/chat/tui/help-discovery.pty.test.ts.
"""
import base64
import fcntl
import json
import os
import pty
import re
import select
import signal
import struct
import sys
import termios
import time

ANSI = re.compile(rb"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][0-9A-Za-z]|\x1b[=>78DEHMNOZc]")

spec = json.loads(sys.argv[1])
pid, fd = pty.fork()
if pid == 0:
    os.chdir(spec["cwd"])
    os.execvpe(spec["argv"][0], spec["argv"], spec["env"])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", spec["rows"], spec["cols"], 0, 0))

raw = bytearray()
last = [time.time()]


def read_for(seconds):
    """Read what arrives within `seconds`. False once the child has closed the terminal."""
    ready, _, _ = select.select([fd], [], [], seconds)
    if not ready:
        return True
    try:
        data = os.read(fd, 65536)
    except OSError:
        return False
    if not data:
        return False
    raw.extend(data)
    last[0] = time.time()
    return True


ok, failed, alive, plain_from, marks = True, None, True, 0, []
for step in spec["steps"]:
    if step[0] == "mark":
        marks.append(len(raw))
    elif step[0] == "send":
        os.write(fd, step[1].encode().decode("unicode_escape").encode("latin1"))
        stop = time.time() + 0.2
        while alive and time.time() < stop:
            alive = read_for(0.05)
    elif step[0] == "quiet":
        stop = time.time() + step[2]
        while alive and time.time() < stop and time.time() - last[0] < step[1]:
            alive = read_for(0.05)
    elif step[0] == "wait":
        needle = step[1].encode()
        stop = time.time() + step[2]
        while True:
            plain = ANSI.sub(b"", bytes(raw))
            at = plain.find(needle, plain_from)
            if at >= 0:
                plain_from = at + len(needle)
                break
            if not alive or time.time() >= stop:
                ok, failed = False, step[1]
                break
            alive = read_for(0.05)
        if not ok:
            break

try:
    os.kill(pid, signal.SIGTERM)
except ProcessLookupError:
    pass
stop = time.time() + 3
while alive and time.time() < stop:
    alive = read_for(0.05)
try:
    if os.waitpid(pid, os.WNOHANG) == (0, 0):
        os.kill(pid, signal.SIGKILL)
        os.waitpid(pid, 0)
except (ChildProcessError, ProcessLookupError):
    pass
print(json.dumps({"ok": ok, "failedWait": failed, "marks": marks, "raw": base64.b64encode(bytes(raw)).decode()}))
sys.exit(0 if ok else 1)
