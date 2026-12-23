import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

/**
 * On a slow line the terminal takes a frame more slowly than the chat can draw the next one. Frames must not pile up:
 * a key, the end of an answer and the way out would show only when all of them had gone out.
 */
const APP = `
import { writeSync } from "node:fs";
import { createElement, useEffect, useState } from "react";
import { render, Text } from "ink";
process.stdout._handle.setBlocking(false); // as the chat does
let most = 0;
const App = () => {
  const [step, setStep] = useState(0);
  useEffect(() => {
    most = Math.max(most, process.stdout.writableLength);
    const timer = setTimeout(() => setStep(step + 1), 20);
    return () => clearTimeout(timer);
  }, [step]);
  return createElement(Text, null, ("step " + step + " ").repeat(150));
};
render(createElement(App));
setTimeout(() => { writeSync(2, "MOST " + most + ";"); process.exit(0); }, 5000);
`;
const DRIVER = `
import fcntl, os, pty, struct, subprocess, sys, termios
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 80, 0, 0))
app = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=subprocess.PIPE, start_new_session=True)
print(app.communicate(timeout=60)[1].decode())
`;

describe.skipIf(process.platform === "win32")("a terminal that takes no more output", () => {
  it("gets the newest frame next, not every frame in between", async () => {
    const cwd = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const command = [process.execPath, "--input-type=module", "-e", APP];
    const { stdout } = await promisify(execFile)("python3", ["-I", "-c", DRIVER, ...command], {
      cwd,
      env: { PATH: process.env.PATH, TERM: "xterm-256color" }, // where CI is set, Ink draws only the last frame
      timeout: 90_000,
    });
    const most = Number(/MOST (\d+);/.exec(stdout)?.[1]);
    expect(most).toBeGreaterThan(0); // the line was full
    expect(most).toBeLessThan(10_000); // a few frames of about 1,500 characters; without a limit about 200 of them
  }, 100_000);
});
