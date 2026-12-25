#!/usr/bin/env python3
"""Ctrl-Z at a question, with a script around Omega, in a real pseudo-terminal.

usage: ctrl_z_pty.py <module.js> <question|card|token|json> <key|stop|no-shell>

A script starts a Node child and waits for it, as `npx` does, so the two share the group in front of the terminal. The
child asks one question with the built module: a yes/no question, an approval card, the hidden token of `hub login`, or a
task for the REPL with machine output, which shows nothing of its prompt. "key" presses Ctrl-Z once under
an interactive bash, which must get the terminal back. "stop" stops the job from outside instead. "no-shell" presses
Ctrl-Z where no shell could bring the job back, and nothing may stop. Then the question must take keys again: a block of
lines is refused, a typed answer is taken. Prints that answer. A token typed around the stop must never be on the screen.
"""
import os, pty, select, signal, sys, tempfile, termios, time

module, kind, case = sys.argv[1:4]
CHILD = """
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
const [module, kind] = process.argv.slice(1);
const loaded = await import(pathToFileURL(module).href);
let answer;
if (kind === "card") {
  const reader = loaded.codeWorkerAnswerReader(process.stdin);
  do answer = await reader.read(process.stdout, () => process.stdout.write("QUESTION > "), 60_000, undefined, "card");
  while (answer.ending === "answer" && answer.line === "");
  reader.close();
  answer = answer.line;
} else if (kind === "json") {
  const reader = loaded.codeWorkerAnswerReader(process.stdin);
  answer = await reader.read(new PassThrough(), () => process.stdout.write("QUESTION > "), 60_000);
  reader.close();
  answer = answer.line;
} else if (kind === "token") {
  const parsed = { positional: [], values: new Map(), flags: new Set(), passthrough: [] };
  answer = await loaded.registryCommand("login", () => parsed, { env: {} });
} else answer = await loaded.readTypedAnswer("QUESTION > ");
process.stdout.write(`\\nANSWER <${answer}>\\n`);
"""
folder = tempfile.TemporaryDirectory()
with open(f"{folder.name}/child.mjs", "w") as file:
    file.write(CHILD.replace("process.argv.slice(1)", "process.argv.slice(2)"))
with open(f"{folder.name}/start.sh", "w") as file:
    file.write('node "$1/child.mjs" "$2" "$3"\nexit 0\n')  # the last line keeps the script from handing over its process
start = ["sh", f"{folder.name}/start.sh", folder.name, module, kind]
pid, terminal = pty.fork()
if pid == 0:
    os.environ.update(PS1="SHELL$ ", TERM="xterm")
    if case == "no-shell":
        os.execvp("sh", start)
    os.execvp("bash", ["bash", "--norc", "--noprofile", "-i"])
screen = b""
QUESTION = b"(input hidden): " if kind == "token" else b"QUESTION > "


def pump(until, seconds):
    """Read the screen until `until()` holds."""
    global screen
    end = time.monotonic() + seconds
    while not (met := until()) and time.monotonic() < end:
        if select.select([terminal], [], [], 0.01)[0]:
            try:
                screen += os.read(terminal, 65_536)
            except OSError:
                return until()
    return met


def expect(text, what, start=0):
    assert pump(lambda: text in screen[start:], 20), f"{what}: {screen[-600:]!r}"


def takes_keys():
    return not termios.tcgetattr(terminal)[3] & termios.ICANON


def marks_on():
    return screen.rfind(b"\x1b[?2004h") > screen.rfind(b"\x1b[?2004l")


try:
    if case != "no-shell":
        expect(b"SHELL$ ", "the shell did not start")
        os.write(terminal, " ".join(f"'{word}'" for word in start).encode() + b"\n")
    expect(QUESTION, "the question was not shown")
    assert pump(takes_keys, 5), "the question does not take keys"
    if kind == "token":
        os.write(terminal, b"never-")
    pump(lambda: False, 0.4)
    before = len(screen)
    if case == "stop":
        os.killpg(os.tcgetpgrp(terminal), signal.SIGSTOP)
    else:
        os.write(terminal, b"\x1a")
    if case == "no-shell":
        pump(lambda: False, 0.6)
    else:
        expect(b"Stopped", "the shell did not come back", before)
        os.write(terminal, b"echo BA''CK\n")
        expect(b"BACK", "the shell took no command", before)
        before = len(screen)
        os.write(terminal, b"fg\n")
        # The shell's own prompt also takes single keys. The shell names the job once that prompt is closed.
        expect(b"start.sh", "fg did not name the job", before)
        if kind != "json":
            expect(b"still open" if kind == "card" else QUESTION, "the question did not come back", before)
    assert pump(lambda: takes_keys() and (kind in ("token", "json") or marks_on()), 5), "the terminal was not set up again"
    pump(lambda: False, 0.4)
    before = len(screen)
    if kind == "token":
        os.write(terminal, b"seen\r")
        expect(b"That is not a Hub token", "the token was not taken", before)
        expect(b"ANSWER <2>", "the login did not end", before)
        assert b"never-" not in screen and b"seen" not in screen, f"the token was shown: {screen!r}"
        print("unseen")
        sys.exit()
    if kind != "json":
        os.write(terminal, b"y\recho 1")
    if kind == "question":
        expect(b"Pasted input was ignored", "a block of lines answered", before)
    elif kind == "card":
        expect(b"QUESTION > ", "a block of lines answered", before)
        pump(lambda: False, 0.4)
        os.write(terminal, b"\r")  # ends the line that the block left at the next card
        expect(b"not taken as an answer", "the rest of the block answered", before)
    pump(lambda: False, 0.4)
    os.write(terminal, b"n\r")
    expect(b"ANSWER <", "the typed answer was not taken", before)
    expect(b">\r\n", "the answer was cut", screen.index(b"ANSWER <"))
    print(screen[screen.index(b"ANSWER <") + 8 :].split(b">")[0].decode())
finally:
    # The job may be stopped: the hang-up of a closed terminal would not end it.
    try:
        os.killpg(os.tcgetpgrp(terminal), signal.SIGKILL)
        os.kill(pid, signal.SIGKILL)
    except (OSError, ProcessLookupError):
        pass  # already gone
    os.close(terminal)
    os.waitpid(pid, 0)
    folder.cleanup()
