#!/usr/bin/env python3
"""Drive `omega chat --classic` (the readline line source) under a real PTY.

Usage: line_mode_pty.py <cli-index.js> <workspace> <home> <steps-json> [<chat-args-json>]
The chat arguments default to line mode on the echo backend.
Each step is ["send", text] (escape sequences as \\xNN / \\n / \\t are decoded) or ["wait", needle, seconds].
Prints a JSON object { "ok": bool, "transcript": str }. Exits 0 when every wait was met.
"""
import fcntl, json, os, pty, re, select, struct, sys, termios, time

cli, workspace, home, steps_json = sys.argv[1:5]
steps = json.loads(steps_json)
chat_args = json.loads(sys.argv[5]) if len(sys.argv) > 5 else ["--classic", "--no-onboarding", "--backend", "echo", "--model", "echo"]
env = {k: v for k, v in os.environ.items() if k in ("PATH", "LANG")}
env.update(HOME=home, TERM="xterm-256color", OMEGA_PRODUCT_ROOT="/nonexistent-noee", NO_COLOR="1")
env.update(json.loads(os.environ.get("LINE_PTY_ENV", "{}")))
pid, fd = pty.fork()
if pid == 0:
    os.chdir(workspace)
    os.execvpe("node", ["node", cli, "chat", *chat_args], env)
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 120, 0, 0))
buf = b""

ok = True
failed = None
mark = 0
for step in steps:
    if step[0] == "sleep":
        time.sleep(step[1])
        continue
    if step[0] == "send":
        mark = len(buf)
        os.write(fd, step[1].encode().decode("unicode_escape").encode("latin1"))
        t_end = time.time() + 0.3
        while time.time() < t_end:
            ready, _, _ = select.select([fd], [], [], 0.05)
            if ready:
                try:
                    buf += os.read(fd, 65536)
                except OSError:
                    break
    else:
        # wait only on output produced since the last send
        start = mark
        end = time.time() + step[2]
        found = False
        while time.time() < end:
            ready, _, _ = select.select([fd], [], [], 0.05)
            if ready:
                try:
                    data = os.read(fd, 65536)
                except OSError:
                    found = step[1].encode() in buf[start:]
                    break
                if not data:
                    found = step[1].encode() in buf[start:]
                    break
                buf += data
            if step[1].encode() in buf[start:]:
                found = True
                break
        if not found:
            ok = False
            failed = step[1]
            break
try:
    os.kill(pid, 15)
except ProcessLookupError:
    pass
text = re.sub(r"\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07", "", buf.decode("utf8", "replace"))
print(json.dumps({"ok": ok, "failedWait": failed, "transcript": text}))
sys.exit(0 if ok else 1)
