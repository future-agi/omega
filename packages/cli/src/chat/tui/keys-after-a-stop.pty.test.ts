import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

/**
 * When a stopped process runs again, Node hands over the keys typed meanwhile first, and SIGCONT later: a turn of its
 * event loop on a quiet machine, much later on a busy one. A key typed at the shell must not trust a folder then. A
 * program that only stood still, on a busy machine or a laptop that slept, gets no signal, and there the key counts.
 */
const CLI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const source = (file: string): string =>
  JSON.stringify(pathToFileURL(path.join(CLI_ROOT, "src/chat/tui", file)).href);
const TSX = pathToFileURL(
  createRequire(path.join(CLI_ROOT, "package.json")).resolve("tsx"),
).href;
/** What happens at each question, and how much later the program hears of a stop (ms). */
const ROUNDS = [
  ["stop", 0],
  ["stop", 250],
  ["sleep", 0],
] as const;
/**
 * One program asks all the questions: to load it takes most of the time. SIGUSR2 lets it stand still for 1.5 seconds.
 */
const APP = `
import { writeSync } from "node:fs";
import { createElement } from "react";
import { render } from "ink";
import { TrustPrompt } from ${source("components/TrustPrompt.tsx")};
import { buildTrustCeremony } from ${source("../directory-trust.ts")};
import { defaultTuiTheme } from ${source("theme.ts")};
const late = ${JSON.stringify(ROUNDS.map(([, ms]) => ms))};
let round = 0;
const on = process.on.bind(process);
process.on = (name, listener) =>
  on(name, name === "SIGCONT" ? (...args) => setTimeout(listener, late[round] ?? 0, ...args) : listener);
process.on("SIGUSR2", () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_500));
const question = () => {
  setTimeout(() => writeSync(1, "ASKED " + round + ";"), 100);
  return createElement(TrustPrompt, {
    key: round, theme: defaultTuiTheme, columns: 80, opensOn: "trusted",
    ceremony: buildTrustCeremony({ workspaceRoot: "/work/repo", homeDir: "/home/dev" }),
    onDecide: ({ decision }) => {
      writeSync(1, "ANSWER " + round + " " + decision + ";");
      round += 1;
      setImmediate(() => app.rerender(question()));
    },
  });
};
const app = render(question());
setInterval(() => {}, 1_000);
`;
const DRIVER = `
import os, pty, select, signal, subprocess, sys, time
master, slave = pty.openpty()
app = subprocess.Popen(sys.argv[2:], stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
os.close(slave)
seen = b""
def read(seconds, mark=None):
  global seen
  end = time.monotonic() + seconds
  while time.monotonic() < end and not (mark and mark in seen):
    if select.select([master], [], [], 0.05)[0]:
      seen += os.read(master, 65536)
  return mark is not None and mark in seen
try:
  for round, what in enumerate(sys.argv[1].split(",")):
    trusted = b"ANSWER %d trusted;" % round
    if not read(400, b"ASKED %d;" % round):
      print("NOT ASKED", round)
      break
    read(2)
    if what == "stop":
      os.kill(app.pid, signal.SIGSTOP)
      os.waitpid(app.pid, os.WUNTRACED)
      time.sleep(1.2)
      os.write(master, b"\\r")
      os.kill(app.pid, signal.SIGCONT)
    else:
      os.kill(app.pid, signal.SIGUSR2)
      time.sleep(0.5)
      os.write(master, b"\\r")
    first = read(3, trusted)
    if not first:
      os.write(master, b"\\r")
    print(what, first, read(20, trusted))
finally:
  app.kill()
`;

describe.skipIf(process.platform === "win32")("Enter at the trust question in a terminal", () => {
  it("does not count when it was typed while the chat was stopped, and counts after a standstill", async () => {
    const app = [process.execPath, "--import", TSX, "--input-type=module", "-e", APP];
    const rounds = ROUNDS.map(([what]) => what).join(",");
    const { stdout } = await promisify(execFile)("python3", ["-I", "-c", DRIVER, rounds, ...app], {
      cwd: CLI_ROOT,
      env: { ...process.env, TSX_TSCONFIG_PATH: path.join(CLI_ROOT, "tsconfig.json") },
      timeout: 540_000,
    });
    // What was done, whether that Enter counted, and whether the next one did.
    expect(stdout).toBe("stop False True\nstop False True\nsleep True True\n");
  }, 600_000);
});
