import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";

/**
 * The real `omega chat`, from this source tree, when its terminal is closed. The chat is not in the session the
 * terminal controls, so no SIGHUP comes: it gets the end of its input and, while it draws, a write that fails.
 */
const CLI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const TSX_LOADER = createRequire(path.join(CLI_ROOT, "package.json")).resolve("tsx");
const START = `
import fcntl, os, pty, select, signal, struct, subprocess, sys, termios, time
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 80, 0, 0))
chat = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
os.close(slave)
seen = b""
end = time.monotonic() + 150
while b"type a task, or /help" not in seen and time.monotonic() < end:
  if select.select([master], [], [], 0.1)[0]:
    seen += os.read(master, 65536)
# It waits for a message once it has drawn everything: no output for that many seconds. With 0 it is still drawing.
still = 5
quiet = time.monotonic() + still
while time.monotonic() < min(quiet, end + 30):
  if select.select([master], [], [], 0.1)[0]:
    os.read(master, 65536)
    quiet = time.monotonic() + still
ready = "READY" if b"type a task, or /help" in seen else seen[-2000:]
`;
const CLOSED = `${START}
os.close(master)
try:
  code = chat.wait(10)
except subprocess.TimeoutExpired:
  chat.kill()
  code = "still running"
print(ready, code)
`;
/** The line hangs: nobody reads while the chat draws until no more fits. It is stopped then, and later the line is back. */
const HANGING = `${START}
for turn in range(150):
  fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 80 + turn % 2, 0, 0))
  os.killpg(chat.pid, signal.SIGWINCH)
  time.sleep(0.03)
for _ in range(SIGNALS):
  chat.send_signal(signal.SIGTERM)
  time.sleep(0.3)
time.sleep(2)
out = b""
end = time.monotonic() + 20
while time.monotonic() < end:
  if select.select([master], [], [], 0.1)[0]:
    try:
      out += os.read(master, 65536)
    except OSError:
      break
code = chat.wait(10)
modes = [name for name, code_ in (("paste", b"[?2004l"), ("keys", b"[>4;0m"), ("screen", b"[?1049l")) if code_ in out]
print(ready, len(out) > 20000, " ".join(modes), code)
`;

const roots: string[] = [];
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function runChat(driver: string, flags: readonly string[]): Promise<string> {
  const root = mkdtempSync(path.join(tmpdir(), "omega-terminal-gone-"));
  roots.push(root);
  const work = path.join(root, "work");
  mkdirSync(work);
  const chat = [
    process.execPath,
    "--import",
    pathToFileURL(TSX_LOADER).href,
    path.join(CLI_ROOT, "src", "index.ts"),
  ];
  const args = [
    "chat",
    "--backend",
    "echo",
    "--no-onboarding",
    "--trust-directory",
    "trusted",
    ...flags,
  ];
  const { stdout } = await promisify(execFile)("python3", ["-I", "-c", driver, ...chat, ...args], {
    cwd: work,
    env: {
      PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
      HOME: root,
      OMEGA_HOME: path.join(root, ".omega"),
      OMEGA_BRAIN_DIR: path.join(root, "brain"),
      TERM: "xterm-256color",
      LANG: "en_US.UTF-8",
      TSX_TSCONFIG_PATH: path.join(CLI_ROOT, "tsconfig.json"),
      OMEGA_MODELS_DEV_REFRESH: "0",
      OMEGA_NO_UPDATE_CHECK: "1",
      OMEGA_OFFLINE: "1",
      OMEGA_TELEMETRY: "0",
      OLLAMA_HOST: "127.0.0.1:9",
      FUTURE_AGI_LICENSE_URL: "http://127.0.0.1:9",
    },
    timeout: 200_000,
  });
  return stdout.trim();
}

describe.skipIf(process.platform === "win32")("a chat whose terminal is closed", () => {
  it.each([
    ["inline, waiting for a message", 5, []],
    ["full screen, waiting for a message", 5, ["--fullscreen"]],
    ["inline, still drawing", 0, []],
    ["full screen, still drawing", 0, ["--fullscreen"]],
  ])(
    "ends by itself, through its own shutdown (%s)",
    async (_name, still, flags) => {
      const said = await runChat(CLOSED.replace("still = 5", `still = ${still}`), flags);
      // 129 is the chat's own hang-up code: 0 or 1 would mean that a failed write ended it before its shutdown was done.
      expect(said).toBe("READY 129");
    },
    210_000,
  );
});

describe.skipIf(process.platform === "win32")(
  "a chat that is stopped while its terminal takes no output",
  () => {
    it.each([1, 2])(
      "gives the terminal back when the line returns, and ends through its own shutdown (%d signals)",
      async (signals) => {
        const said = await runChat(HANGING.replace("SIGNALS", String(signals)), ["--fullscreen"]);
        expect(said).toBe("READY True paste keys screen 143");
      },
      210_000,
    );
  },
);
