import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";

/** The line chat of this source tree in a real terminal, behind a parent that stops and continues jobs as a shell does. */
const CLI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CHAT = [
  process.execPath,
  "--import",
  pathToFileURL(createRequire(path.join(CLI_ROOT, "package.json")).resolve("tsx")).href,
  path.join(CLI_ROOT, "src", "index.ts"),
  ...["chat", "--backend", "echo", "--no-tui", "--no-society-auto"],
];
const TERMINAL = `
import os, pty, select, signal, sys, time
shell, master = pty.fork()
if shell == 0:
  signal.signal(signal.SIGTTOU, signal.SIG_IGN)
  chat = os.fork()
  if chat == 0:
    os.setpgid(0, 0)
    os.tcsetpgrp(0, os.getpid())
    signal.signal(signal.SIGTTOU, signal.SIG_DFL)
    os.execv(sys.argv[1], sys.argv[1:])
  while True:
    _, status = os.waitpid(chat, os.WUNTRACED)
    if not os.WIFSTOPPED(status):
      os.write(1, b"<ended>")
      os._exit(0)
    os.tcsetpgrp(0, os.getpid())
    os.write(1, b"<stopped>" + b"".join(b"line %d\\r\\n" % line for line in range(60)))
    time.sleep(0.5)
    os.tcsetpgrp(0, chat)
    os.kill(-chat, signal.SIGCONT)
seen = b""
def read(seconds, mark, times=1):
  global seen
  end = time.monotonic() + seconds
  while time.monotonic() < end and seen.count(mark) < times and b"<ended>" not in seen:
    if select.select([master], [], [], 0.05)[0]:
      try: seen += os.read(master, 65536)
      except OSError: break
# The chat asks for marked pastes when its prompt takes keys. Before that Ctrl-Z is the terminal's own.
TAKES_KEYS = b"\\x1b[?2004h"
read(60, TAKES_KEYS)
stops = 0
def stop():
  global stops
  stops += 1
  read(1.5, b"<never>")
  os.write(master, b"\\x1a")
  read(20, b"<stopped>", stops)
  read(1.5, b"<never>")
`;
const TWO_MESSAGES = `${TERMINAL}
for round in (1, 2):
  stop()
  os.write(master, b"message %d\\r" % round)
  read(20, b"message %d" % round, 2)
print("ENDED", b"<ended>" in seen)
print("ANSWERED", [seen.count(b"message %d" % round) >= 2 for round in (1, 2)])
os.kill(shell, signal.SIGKILL)
`;
/** The question about the folder, then the one about a command, each with 60 lines of the shell over it. */
const TWO_QUESTIONS = `${TERMINAL}
def shown(*words):
  screen = seen.rsplit(b"line 59", 1)[1]
  return [word in screen for word in words] + [screen.count(b"\\n") < 24]
stop()
print("TRUST", shown(b"a-folder-to-trust", b"don't trust"))
os.write(master, b"trust\\r")
read(1.5, b"<never>")
os.write(master, b"!rm -rf build\\r")
read(20, b"(default: deny) >") # the open question; the typed command stands on the screen before it
stop()
print("COMMAND", shown(b"rm -rf build", b"once", b"deny"), os.path.exists("build"))
os.write(master, b"o\\r")
end = time.monotonic() + 20
while os.path.exists("build") and time.monotonic() < end: read(0.2, b"<never>")
print("DONE", not os.path.exists("build"), b"<ended>" in seen)
os.kill(shell, signal.SIGKILL)
`;

/** The same two questions. The answer is typed while the shell has the terminal, so it was not given to what stands there. */
const ANSWERS_WHILE_STOPPED = `${TERMINAL}
def stop_and_type(keys):
  global stops
  stops += 1
  read(1.5, b"<never>")
  os.write(master, b"\\x1a")
  read(20, b"<stopped>", stops)
  os.write(master, keys)
  read(3, b"<never>")
  return b"answer again" in seen.rsplit(b"line 59", 1)[1]
decided = os.path.join(os.environ["OMEGA_HOME"], "directory-trust", "decisions.json")
print("TRUST", stop_and_type(b"trust\\r"), os.path.exists(decided))
os.write(master, b"trust\\r")
read(1.5, b"<never>")
os.write(master, b"!rm -rf build\\r")
read(20, b"(default: deny) >") # the open question; the typed command stands on the screen before it
print("COMMAND", stop_and_type(b"o\\r"), os.path.exists("build"))
os.write(master, b"o\\r")
end = time.monotonic() + 20
while os.path.exists("build") and time.monotonic() < end: read(0.2, b"<never>")
print("DONE", os.path.exists(decided), not os.path.exists("build"), b"<ended>" in seen)
os.kill(shell, signal.SIGKILL)
`;

const roots: string[] = [];
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function inTerminal(driver: string, ...flags: readonly string[]): Promise<string> {
  const root = mkdtempSync(path.join(tmpdir(), "omega-line-fg-"));
  roots.push(root);
  const work = path.join(root, "a-folder-to-trust");
  for (const dir of [path.join(work, "build"), path.join(root, "home")])
    mkdirSync(dir, { recursive: true });
  const { stdout } = await promisify(execFile)("python3", ["-I", "-c", driver, ...CHAT, ...flags], {
    cwd: work,
    env: {
      PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
      HOME: path.join(root, "home"),
      OMEGA_HOME: path.join(root, "home", ".omega"),
      TERM: "xterm-256color",
      LANG: "en_US.UTF-8",
      TSX_TSCONFIG_PATH: path.join(CLI_ROOT, "tsconfig.json"),
      OMEGA_TELEMETRY: "0",
      OMEGA_MODELS_DEV_REFRESH: "0",
      OMEGA_NO_UPDATE_CHECK: "1",
      OMEGA_OFFLINE: "1",
    },
    timeout: 170_000,
  });
  return stdout;
}

describe.skipIf(process.platform === "win32")("the line chat after Ctrl+Z and fg", () => {
  it("goes on and answers, also the second time", async () => {
    expect(await inTerminal(TWO_MESSAGES, "--trust-directory", "trusted")).toBe(
      "ENDED False\nANSWERED [True, True]\n",
    );
  }, 180_000);

  it("takes no answer to a question that was typed while it was stopped, and asks again", async () => {
    expect(await inTerminal(ANSWERS_WHILE_STOPPED)).toBe(
      "TRUST True False\nCOMMAND True True\nDONE True True False\n",
    );
  }, 180_000);

  it("writes a question that was open once more, with all it asks about", async () => {
    expect(await inTerminal(TWO_QUESTIONS)).toBe(
      "TRUST [True, True, True]\nCOMMAND [True, True, True, True] True\nDONE True False\n",
    );
  }, 180_000);
});
