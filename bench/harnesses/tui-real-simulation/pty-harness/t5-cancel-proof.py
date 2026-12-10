"""
t5-cancel-proof — does Esc actually cancel, and does the busy affordance tell the truth?

Drives a REAL `omega chat` binary (compiled from a pinned commit) in a REAL pty (120x42) through
pexpect, renders with pyte so what is asserted is what a human would SEE, and measures T5 against
the OS PROCESS TABLE rather than against the UI's own claims — a receipt that says "stopped" while
the process runs is the defect wearing a nicer hat.

  T5  type `!sleep 60`, wait until the governed child is genuinely alive in `ps`, press Esc, then
      poll every 50 ms and report how long the process survived the cancel.
  T6  submit a text-only turn and, while it streams, press Enter with a follow-up — then read back
      what the UI told the user AT THAT MOMENT (not at settle), and whether that prediction held.

USAGE (needs pexpect + pyte; build the binary from a pinned commit first)

  git archive <sha> | tar -x -C <tree> packages/cli && cp tsconfig.base.json <tree>/
  ln -s <repo>/packages/cli/node_modules <tree>/packages/cli/node_modules
  (cd <tree>/packages/cli && npx tsc -p tsconfig.json)     # check the exit code: tsc EMITS on error

  python3 t5-cancel-proof.py --binary <tree>/packages/cli/dist/index.js \
      --workspace <scratch dir> --backend echo --case t5 --out res-t5.json
  python3 t5-cancel-proof.py --binary … --backend codex --case t6 --out res-t6.json

MEASURED (macOS 15.5, node 26.4, 120x42)

  pre-fix  9e44de92   Esc → `sleep 60` alive 1 s later; died at 26,939 ms — the 30 s tool timeout,
                      not the cancel. No salvage line at all.
  fixed    a63ce849   Esc → process gone in 58 ms; "⊘ interrupted — stopped the shell command
                      `sleep 60`; its output is discarded."; HUD leaves "working"; no exit-130
                      output block (the killed run is DISOWNED, so its late settle posts nothing).
  fixed    a63ce849   T6: footer reads "⏎ steer this turn · ⇥ queue next turn"; Enter-while-busy is
                      answered in 82-137 ms while the turn is still running, and the prediction
                      holds at settle ("queued for a follow-up turn", the text preserved in ⏳ 1.).
"""

import argparse
import json
import os
import re
import subprocess
import sys
import threading
import time

import pexpect
import pyte

COLS = 120
ROWS = 42


class Term:
    def __init__(self, argv, cwd, env):
        self.screen = pyte.Screen(COLS, ROWS)
        self.stream = pyte.ByteStream(self.screen)
        self.lock = threading.Lock()
        self.pending = []
        self.child = pexpect.spawn(
            argv[0], argv[1:], cwd=cwd, env=env,
            dimensions=(ROWS, COLS), encoding=None, timeout=None, echo=False,
        )
        self.child.delaybeforesend = None
        threading.Thread(target=self._pump, daemon=True).start()

    def _pump(self):
        while True:
            try:
                data = self.child.read_nonblocking(size=65536, timeout=0.05)
            except pexpect.exceptions.TIMEOUT:
                continue
            except Exception:
                return
            if data:
                with self.lock:
                    self.pending.append(data)

    def text(self):
        with self.lock:
            chunks = self.pending
            self.pending = []
        for chunk in chunks:
            self.stream.feed(chunk)
        return "\n".join(line.rstrip() for line in self.screen.display)

    def send(self, data):
        self.child.send(data)

    def type_text(self, text, per_key=0.06):
        # Slow enough that the composer's own input path is not what we are measuring here.
        for ch in text:
            self.child.send(ch.encode())
            time.sleep(per_key)

    def close(self):
        try:
            self.child.close(force=True)
        except Exception:
            pass


def flat(screen_text):
    """The screen as the user reads it: wrapped lines rejoined, whitespace collapsed."""
    return re.sub(r"\s+", " ", screen_text.replace("\n", " "))


def wait_for(term, predicate, timeout, poll=0.15):
    deadline = time.time() + timeout
    last = ""
    while time.time() < deadline:
        last = term.text()
        if predicate(last):
            return True, last
        time.sleep(poll)
    return False, last


def ps_rows():
    out = subprocess.run(["ps", "-eo", "pid,ppid,command"], capture_output=True, text=True).stdout
    rows = []
    for line in out.splitlines()[1:]:
        parts = line.split(None, 2)
        if len(parts) < 3:
            continue
        try:
            rows.append((int(parts[0]), int(parts[1]), parts[2]))
        except ValueError:
            continue
    return rows


def descendants_matching(root_pid, needle):
    """pids matching `needle` whose ppid chain reaches root_pid — never another lane's sleep."""
    rows = ps_rows()
    parent = {pid: ppid for pid, ppid, _ in rows}
    hits = []
    for pid, _ppid, cmd in rows:
        if needle not in cmd or "ps -eo" in cmd:
            continue
        seen = 0
        cur = pid
        while cur > 1 and seen < 40:
            cur = parent.get(cur, 1)
            seen += 1
            if cur == root_pid:
                hits.append((pid, cmd))
                break
    return hits


def alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def ready(term, timeout=90):
    # First run in a fresh directory shows the trust ceremony (a select list, no bare hotkeys).
    # Answer it the way a human would: tab to "trust this directory", enter to confirm.
    trusted, screen = wait_for(term, lambda s: "trust check" in s, 20)
    if trusted:
        # The ceremony disarms Enter until a deliberate selection is made (T4). Walk the list until
        # the gloss shows the option we want, then confirm.
        for _ in range(6):
            time.sleep(0.6)
            if "trust this directory:" in term.text():
                break
            term.send(b"\x1b[B")
        time.sleep(0.6)
        term.send(b"\r")
        time.sleep(1.5)
    ok, screen = wait_for(
        term,
        lambda s: ("Esc" in s or "/ commands" in s or "⏎ send" in s) and "›" in s,
        timeout,
    )
    return ok, screen


def run_t5(args, env):
    term = Term(["node", args.binary, "chat", "--backend", args.backend, "--no-onboarding"],
                args.workspace, env)
    result = {"case": "T5", "backend": args.backend}
    try:
        ok, screen = ready(term)
        result["startup_ready"] = ok
        if not ok:
            result["startup_screen"] = screen
            return result

        term.type_text("!sleep 60")
        time.sleep(0.4)
        result["composer_before_enter"] = [l for l in term.text().split("\n") if "sleep 60" in l][:3]
        term.send(b"\r")

        # The claim under test is about a process that is genuinely running, so wait for the OS to
        # say so before touching Esc.
        spawn_deadline = time.time() + 60
        hits = []
        while time.time() < spawn_deadline:
            hits = descendants_matching(term.child.pid, "sleep 60")
            if hits:
                break
            time.sleep(0.1)
        result["shell_pid"] = hits[0][0] if hits else None
        result["shell_cmd"] = hits[0][1] if hits else None
        if not hits:
            result["screen_no_spawn"] = term.text()
            return result
        pid = hits[0][0]

        # Let it run a while — the owner's report is Esc SECONDS into a long command.
        time.sleep(3.0)
        result["alive_before_esc"] = alive(pid)
        before = term.text()
        result["screen_before_esc"] = before.split("\n")
        result["hud_says_working_before_esc"] = ("working" in before) or ("Esc or Ctrl-C" in before)

        esc_at = time.time()
        term.send(b"\x1b")

        gone_at = None
        alive_at_1s = None
        deadline = esc_at + 45
        while time.time() < deadline:
            elapsed = time.time() - esc_at
            if alive_at_1s is None and elapsed >= 1.0:
                # Sampled ON THE WAY, not inferred afterwards: "still running one second after Esc?"
                alive_at_1s = gone_at is None
            if not alive(pid):
                gone_at = time.time()
                break
            time.sleep(0.05)
        if alive_at_1s is None:
            alive_at_1s = gone_at is None
        result["kill_latency_ms"] = None if gone_at is None else round((gone_at - esc_at) * 1000)
        result["alive_1s_after_esc"] = alive_at_1s

        ok_note, after = wait_for(term, lambda s: "⊘ interrupted" in s, 10)
        result["salvage_line_seen"] = ok_note
        result["salvage_line"] = next((l.strip() for l in after.split("\n") if "⊘ interrupted" in l), None)
        time.sleep(1.5)
        after2 = term.text()
        result["screen_after_esc"] = after2.split("\n")
        result["hud_working_after_esc"] = "working" in after2
        result["still_running_warning"] = "cancel incomplete" in after2
        # The tool timeout is 30 s; prove we did not simply wait it out.
        result["elapsed_from_esc_to_gone_under_1s"] = (
            result["kill_latency_ms"] is not None and result["kill_latency_ms"] < 1000
        )
        return result
    finally:
        term.close()


def run_t6(args, env):
    term = Term(["node", args.binary, "chat", "--backend", args.backend, "--no-onboarding"],
                args.workspace, env)
    result = {"case": "T6", "backend": args.backend}
    try:
        ok, screen = ready(term)
        result["startup_ready"] = ok
        if not ok:
            result["startup_screen"] = screen
            return result

        term.type_text(args.prompt, per_key=0.05)
        time.sleep(0.3)
        term.send(b"\r")

        # Wait until the turn is genuinely in flight (the busy affordance is on screen).
        busy_ok, busy_screen = wait_for(
            term, lambda s: "agent working" in s or "esc to interrupt" in s.lower(), 60
        )
        result["turn_busy"] = busy_ok
        result["footer_while_busy"] = next(
            (l.strip() for l in busy_screen.split("\n") if "agent working" in l), None
        )
        if not busy_ok:
            result["screen"] = busy_screen.split("\n")
            return result

        # Enter-while-busy, exactly as a user reaching for the footer's affordance would.
        term.type_text(args.followup, per_key=0.05)
        time.sleep(0.2)
        enter_at = time.time()
        term.send(b"\r")

        receipt_ok, receipt_screen = wait_for(
            term, lambda s: "steering in" in flat(s), 10, poll=0.05
        )
        result["receipt_latency_ms"] = round((time.time() - enter_at) * 1000)
        result["receipt_seen"] = receipt_ok
        lines = receipt_screen.split("\n")
        idx = next((i for i, l in enumerate(lines) if "steering in" in l), None)
        result["receipt_lines"] = [l.strip() for l in lines[idx:idx + 3]] if idx is not None else None
        # Substring checks run on the FLATTENED screen: the receipt wraps at the terminal width, so a
        # naive per-line check would report a missing phrase that the user can plainly read.
        flat_receipt = flat(receipt_screen)
        result["receipt_names_fallback"] = "runs as the next turn instead" in flat_receipt
        result["receipt_names_escape_hatch"] = "hands your text back" in flat_receipt
        result["turn_still_busy_at_receipt"] = "agent working" in flat_receipt
        result["screen_at_receipt"] = lines

        # And the prediction must hold: the steer really does fall through to a follow-up turn.
        settle_ok, settle_screen = wait_for(
            term, lambda s: "queued for a follow-up turn" in flat(s), args.settle_timeout
        )
        result["fallback_confirmed"] = settle_ok
        result["fallback_line"] = next(
            (l.strip() for l in settle_screen.split("\n") if "follow-up" in l), None
        )
        result["reached_tool_boundary"] = "steer delivered at the tool boundary" in flat(settle_screen)
        result["screen_at_settle"] = settle_screen.split("\n")
        return result
    finally:
        term.close()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--binary", required=True)
    ap.add_argument("--workspace", required=True)
    ap.add_argument("--backend", default="echo")
    ap.add_argument("--case", default="t5", choices=["t5", "t6"])
    ap.add_argument("--prompt", default="Write a careful 400-word essay on why cancellation is a correctness property, not a UX nicety.")
    ap.add_argument("--followup", default="actually make it about the sea")
    ap.add_argument("--settle-timeout", type=int, default=300)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    env = dict(os.environ)
    env["TERM"] = "xterm-256color"
    env["COLUMNS"] = str(COLS)
    env["LINES"] = str(ROWS)

    result = run_t5(args, env) if args.case == "t5" else run_t6(args, env)
    with open(args.out, "w") as fh:
        json.dump(result, fh, indent=1)
    print(json.dumps({k: v for k, v in result.items() if not k.startswith("screen")}, indent=1))


if __name__ == "__main__":
    main()
