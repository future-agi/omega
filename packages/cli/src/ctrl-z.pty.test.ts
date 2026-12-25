/**
 * Ctrl-Z at a question when a script around Omega, such as `npx`, waits for it. In raw mode the terminal stops nobody, so
 * the reader has to stop the whole job: with Omega alone stopped, the shell stays away and the terminal takes nothing.
 */
import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const DRIVER = path.resolve(here, "../scripts/tui-e2e/ctrl_z_pty.py");
const MODULES = {
  question: path.resolve(here, "../../agent-harness/dist/pasted-input.js"),
  card: path.resolve(here, "../dist/code-worker-answer-reader.js"),
  json: path.resolve(here, "../dist/code-worker-answer-reader.js"),
  token: path.resolve(here, "../dist/hub/hub-registry-command.js"),
};

describe.skipIf(process.platform === "win32")(
  "a script around Omega (real PTY)",
  { timeout: 90_000 },
  () => {
    it.each([
      ["one Ctrl-Z gives the shell back, and after fg the question goes on", "key"],
      ["the question goes on after a stop from outside and fg", "stop"],
      ["the question goes on after Ctrl-Z where no shell can bring it back", "no-shell"],
    ] as const)("%s", async (_what, scenario) => {
      for (const kind of ["question", "card", "json", "token"] as const) {
        const { stdout } = await promisify(execFile)(
          "python3",
          ["-I", DRIVER, MODULES[kind], kind, scenario],
          { timeout: 80_000 },
        );
        expect(stdout, kind).toBe(kind === "token" ? "unseen\n" : "n\n");
      }
    });
  },
);
