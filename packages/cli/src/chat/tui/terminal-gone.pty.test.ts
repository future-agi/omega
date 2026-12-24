import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";

/**
 * The real `omega chat`, from this source tree, waiting for a message when its terminal is closed. The chat is not in
 * the session the terminal controls, so no SIGHUP comes: the end of its input is all it gets.
 */
const CLI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const TSX_LOADER = createRequire(path.join(CLI_ROOT, "package.json")).resolve("tsx");
const DRIVER = `
import fcntl, os, pty, select, struct, subprocess, sys, termios, time
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 80, 0, 0))
chat = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
os.close(slave)
seen = b""
end = time.monotonic() + 150
while b"type a task, or /help" not in seen and time.monotonic() < end:
  if select.select([master], [], [], 0.1)[0]:
    seen += os.read(master, 65536)
# It waits for a message once it has drawn everything: no output for five seconds.
quiet = time.monotonic() + 5
while time.monotonic() < min(quiet, end + 30):
  if select.select([master], [], [], 0.1)[0]:
    os.read(master, 65536)
    quiet = time.monotonic() + 5
os.close(master)
try:
  code = chat.wait(10)
except subprocess.TimeoutExpired:
  chat.kill()
  code = "still running"
print("READY" if b"type a task, or /help" in seen else seen[-2000:], code)
`;

const roots: string[] = [];
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("a chat whose terminal is closed", () => {
  it.each([
    ["inline", []],
    ["full screen", ["--fullscreen"]],
  ])(
    "ends by itself, through its own shutdown (%s)",
    async (_name, flags) => {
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
      const { stdout } = await promisify(execFile)(
        "python3",
        ["-I", "-c", DRIVER, ...chat, ...args],
        {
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
        },
      );
      // 129 is the chat's own hang-up code: 0 or 1 would mean that a failed write ended it before its shutdown was done.
      expect(stdout.trim()).toBe("READY 129");
    },
    210_000,
  );
});
