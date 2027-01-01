/**
 * Ctrl-Z at a question when a script around Omega, such as `npx`, waits for it. In raw mode the terminal stops nobody, so
 * the reader has to stop the whole job: with Omega alone stopped, the shell stays away and the terminal takes nothing.
 */
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const MODULES = {
  question: path.resolve(here, "../dist/after-stop.js"),
  card: path.resolve(here, "../dist/code-worker-answer-reader.js"),
  token: path.resolve(here, "../dist/hub/hub-registry-command.js"),
  terms: path.resolve(here, "../dist/auth-command.js"),
  key: path.resolve(here, "../dist/auth-command.js"),
  harness: path.resolve(here, "../../agent-harness/dist/foreground-stop.js"),
};

/**
 * A script starts a Node child and waits for it, as `npx` does, so the two share the group in front of the terminal. The
 * child asks one question with the built module. "key" presses Ctrl-Z once under an interactive bash, which must get the
 * terminal back. "stop" stops the job from outside instead. "no-shell" presses Ctrl-Z where no shell could bring the job
 * back, and nothing may stop. "behind" types an answer in one go with `fg`, for the shell and not for the question. Then
 * the question must take keys again. Prints the answer it took, or `unseen` for a hidden one that was never on the screen.
 */
const DRIVER = String.raw`
import os, pty, select, signal, sys, termios, time
module, kind, case, folder = sys.argv[1:5]
CHILD = """
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
const [module, kind, home] = process.argv.slice(2);
const loaded = await import(pathToFileURL(module).href);
const env = { HOME: home, OMEGA_HOME: home + "/.omega", OMEGA_TELEMETRY: "0", OMEGA_OFFLINE: "1", PATH: process.env.PATH };
const noNetwork = async () => { throw new Error("no network in this test"); };
let answer;
if (kind === "card") {
  const reader = loaded.codeWorkerAnswerReader(process.stdin);
  do answer = await reader.read(process.stdout, () => process.stdout.write("QUESTION > "), 60_000, undefined, "card");
  while (answer.ending === "answer" && answer.line === "");
  reader.close();
  answer = answer.line;
} else if (kind === "token") {
  const parsed = { positional: [], values: new Map(), flags: new Set(), passthrough: [] };
  answer = await loaded.registryCommand("login", () => parsed, { env });
} else if (kind === "terms") {
  const openBrowser = () => { process.stdout.write("\\nANSWER <acknowledged>\\n", () => process.exit(0)); };
  const code = await loaded.authCommand(["login", "--openai", "--oauth", "--browser"], { stdout: process.stdout, isTty: true, env, openBrowser, fetch: noNetwork });
  answer = "refused " + code;
} else if (kind === "key") {
  answer = (await loaded.readLine("QUESTION > ", { masked: true })).length;
  loaded.closeInteractivePrompt();
} else if (kind === "harness") {
  const readline = createInterface({ input: process.stdin, output: process.stderr });
  loaded.goOnAfterStop(readline, process.stdin, { onContinue: () => { Object.assign(readline, { line: "", cursor: 0 }); readline.prompt(true); } });
  answer = await readline.question("QUESTION > ");
  readline.close();
} else {
  const readline = loaded.noAnswerAfterStop(createInterface({ input: process.stdin, output: process.stdout }));
  answer = await readline.question("QUESTION > ");
  readline.close();
}
process.stdout.write("\\nANSWER <" + answer + ">\\n");
"""
with open(f"{folder}/child.mjs", "w") as file:
    file.write(CHILD)
with open(f"{folder}/start.sh", "w") as file:
    file.write('"$4" "$1/child.mjs" "$2" "$3" "$1"\nexit 0\n')  # the last line keeps the script from handing over its process
start = ["sh", f"{folder}/start.sh", folder, module, kind, sys.argv[5]]
pid, terminal = pty.fork()
if pid == 0:
    os.environ.update(PS1="SHELL$ ", TERM="xterm")
    if case == "no-shell":
        os.execvp("sh", start)
    os.execvp("bash", ["bash", "--norc", "--noprofile", "-i"])
screen = b""
QUESTION = {"token": b"(input hidden): ", "terms": b"acknowledge and continue: "}.get(kind, b"QUESTION > ")

def pump(until, seconds):
    global screen
    end = time.monotonic() + seconds
    while not (met := until()) and time.monotonic() < end:
        if select.select([terminal], [], [], 0.01)[0]:
            try:
                screen += os.read(terminal, 65_536)
            except OSError:
                return until()
    return met

def expect(text, what, begin=0):
    if not pump(lambda: text in screen[begin:], 15):
        sys.exit(f"{what}: {screen[-900:]!r}")

def takes_keys():
    return not termios.tcgetattr(terminal)[3] & termios.ICANON

try:
    if case != "no-shell":
        expect(b"SHELL$ ", "the shell did not start")
        os.write(terminal, " ".join(f"'{word}'" for word in start).encode() + b"\n")
    expect(QUESTION, "the question was not shown")
    if not pump(takes_keys, 5): sys.exit("the question does not take keys")
    pump(lambda: False, 0.4)
    if kind != "card":
        # A part of an answer from before the stop. For a hidden question it must never be on the screen.
        os.write(terminal, {"terms": b"yes", "question": b"y", "harness": b"y"}.get(kind, b"never-"))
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
        os.write(terminal, b"fg\nyes\n" if case == "behind" else b"fg\n")
        # The shell's own prompt also takes single keys. The shell names the job once that prompt is closed.
        expect(b"start.sh", "fg did not name the job", before)
    if kind == "question" and case != "no-shell":
        # Asked once about a text from before the stop: it ends without a yes.
        expect(b"it is not answered", "the question did not say that it is over", before)
    else:
        if case != "no-shell" and kind != "token":
            expect(QUESTION, "the question did not come back", before)
        if not pump(takes_keys, 5): sys.exit("the terminal was not set up again")
        pump(lambda: False, 0.6)
        if b"ANSWER <" in screen: sys.exit(f"answered by what was typed for the shell: {screen!r}")
        os.write(terminal, {"terms": b"yes\r", "token": b"seen\r", "key": b"seen\r"}.get(kind, b"n\r"))
    expect(b"ANSWER <", "the typed answer was not taken", before)
    expect(b">\r\n", "the answer was cut", screen.index(b"ANSWER <"))
    if kind in ("token", "key"):
        if b"never-" in screen or b"seen" in screen: sys.exit(f"a hidden answer was shown: {screen!r}")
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
`;

async function answerOf(kind: keyof typeof MODULES, scenario: string): Promise<string> {
  const folder = mkdtempSync(path.join(tmpdir(), "omega-ctrl-z-"));
  try {
    const driver = path.join(folder, "driver.py");
    writeFileSync(driver, DRIVER);
    const { stdout } = await promisify(execFile)(
      "python3",
      ["-I", driver, MODULES[kind], kind, scenario, folder, process.execPath],
      { timeout: 80_000 },
    );
    return stdout;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

describe.skipIf(process.platform === "win32")(
  "a script around Omega (real PTY)",
  { timeout: 90_000 },
  () => {
    describe.each([
      ["one Ctrl-Z gives the shell back, and fg returns to the question", "key"],
      ["fg returns to the question after a stop from outside", "stop"],
      ["the question goes on after Ctrl-Z where no shell can bring it back", "no-shell"],
    ] as const)("%s", (_what, scenario) => {
      it.concurrent.each([
        // Asked once about a text from before the stop, it is over without a yes; where nothing stopped it goes on.
        ["a yes-or-no question", "question", scenario === "no-shell" ? "n\n" : "\n"],
        ["an approval card", "card", "n\n"],
        ["the hidden token of `hub login`", "token", "2\n"],
        // What was typed before the stop is no part of the answer: "yesyes" would be none.
        ["the terms of a subscription", "terms", "acknowledged\n"],
        ["a hidden key", "key", "4\n"],
        ["a question of omega-agents", "harness", "n\n"],
      ] as const)("%s", async (_name, kind, answer) => {
        expect(await answerOf(kind, scenario)).toBe(answer);
      });
    });

    it("a yes that was typed in one go with fg does not accept the terms", async () => {
      expect(await answerOf("terms", "behind")).toBe("acknowledged\n"); // by the second yes; the driver fails on the first
    });
  },
);
