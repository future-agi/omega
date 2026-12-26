import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import { recordDirectoryTrustDecision } from "./directory-trust.js";

// A person closes the terminal window, or the ssh or tmux session ends, while omega chat is open. Writes to that
// terminal then fail with EIO, and so does the readline call that gives it back its normal mode. Both used to end chat
// with a Node stack trace and exit code 1. Each case runs the built CLI on a real pseudo-terminal and closes it.
const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../dist/index.js");
const scratch = mkdtempSync(path.join(os.tmpdir(), "omega-closed-terminal-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/**
 * Starts `omega chat` on a terminal, waits for the text in its first argument, closes the terminal and reports how the
 * program ended. A program between the two (as sudo, npx or a wrapper script) holds the terminal and outlives it, so
 * omega chat learns of the closed terminal from its own reads and writes and not from a signal.
 */
const DRIVER = `
import fcntl, json, os, pty, select, signal, struct, subprocess, sys, termios, time
wait, root, argv = sys.argv[1], sys.argv[2], sys.argv[3:]
pid, terminal = pty.fork()
if pid == 0:
    signal.signal(signal.SIGHUP, signal.SIG_IGN)
    chat = subprocess.Popen(argv, stderr=open(root + "/stderr.txt", "w"))
    open(root + "/pid", "w").write(str(chat.pid))
    open(root + "/code.part", "w").write(str(chat.wait()))
    os.rename(root + "/code.part", root + "/code")
    os._exit(0)
fcntl.ioctl(terminal, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 100, 0, 0))
seen, limit = b"", time.time() + 90
while wait.encode() not in seen and time.time() < limit:
    if select.select([terminal], [], [], 0.2)[0]:
        try:
            chunk = os.read(terminal, 65536)
        except OSError:
            break
        seen += chunk
        if b"\\x1b[6n" in chunk:
            os.write(terminal, b"\\x1b[1;1R")
time.sleep(1)
os.close(terminal)
limit = time.time() + 30
while not os.path.exists(root + "/code") and time.time() < limit:
    time.sleep(0.1)
ended = os.path.exists(root + "/code")
if not ended:
    os.kill(int(open(root + "/pid").read()), signal.SIGKILL)
os.waitpid(pid, 0)
print(json.dumps({"found": wait.encode() in seen, "ended": ended, "code": int(open(root + "/code").read()) if ended else None}))
`;

interface Ending {
  readonly found: boolean;
  readonly ended: boolean;
  readonly code: number | null;
}

async function closeTerminal(input: {
  readonly name: string;
  readonly args: readonly string[];
  readonly wait: string;
  readonly trusted: boolean;
}): Promise<Ending & { readonly stderr: string }> {
  const root = path.join(scratch, input.name);
  const ws = path.join(root, "ws");
  const home = path.join(root, "home");
  mkdirSync(path.join(ws, ".omega"), { recursive: true });
  mkdirSync(home);
  writeFileSync(
    path.join(ws, ".omega", "chat.config.json"),
    JSON.stringify({
      backend: "echo",
      model: "echo",
      setup: { completedAt: "2026-06-20T00:00:00.000Z", smokePreference: "local-no-secret" },
    }),
  );
  if (input.trusted)
    recordDirectoryTrustDecision({
      workspaceRoot: ws,
      decision: "trusted",
      sessionId: "fixture-trusted",
      env: { OMEGA_HOME: path.join(home, ".omega") },
    });
  const { stdout } = await promisify(execFile)(
    "python3",
    ["-I", "-c", DRIVER, input.wait, root, process.execPath, CLI, "chat", ...input.args],
    {
      cwd: ws,
      timeout: 150_000,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        TERM: "xterm-256color",
        OMEGA_NO_UPDATE_CHECK: "1",
        OMEGA_TELEMETRY: "0",
        DO_NOT_TRACK: "1",
      },
    },
  );
  return {
    ...(JSON.parse(stdout) as Ending),
    stderr: readFileSync(path.join(root, "stderr.txt"), "utf8"),
  };
}

describe.skipIf(process.platform === "win32" || !existsSync(CLI))(
  "omega chat when its terminal closes (real PTY)",
  () => {
    it.each([
      { name: "full-screen", args: [], wait: "plans", trusted: true },
      { name: "trust-card", args: [], wait: "trust card", trusted: false },
      { name: "line-prompt", args: ["--classic"], wait: "▸", trusted: true },
      { name: "line-trust-question", args: ["--classic"], wait: "decide later:", trusted: false },
    ])(
      "$name ends without a crash",
      async (input) => {
        const run = await closeTerminal(input);
        expect(run.found).toBe(true);
        expect(run.ended).toBe(true);
        expect(run.stderr).not.toMatch(/EIO|Unhandled|\bat .*node:/u);
        // The full screen sees that its input ended and leaves as for a hangup. The line prompt still has its last lines
        // to print, and a write to a terminal that is gone ends a command with 129, so a script does not go on after it.
        expect(input.args.length === 0 ? [0, 129] : [129]).toContain(run.code);
      },
      180_000,
    );
  },
);
