/** The full screen without a terminal: the real CLI process, with nothing on standard input. */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const DIST = path.resolve(import.meta.dirname, "../../dist");
let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-no-terminal-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function node(...args: string[]) {
  return spawnSync(process.execPath, args, {
    cwd: root,
    encoding: "utf8",
    timeout: 60_000,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH,
      HOME: root,
      OMEGA_HOME: root,
      OMEGA_TELEMETRY: "0",
      OMEGA_NO_UPDATE_CHECK: "1",
    },
  });
}

describe("the full screen without a terminal", () => {
  it.each([
    ["with a prompt", ["say hi"]],
    ["without a prompt", []],
    ["with --no-tui beside it", ["--no-tui", "say hi"]],
  ])(
    "omega chat --tui %s says so and exits 1",
    (_name, rest) => {
      const run = node(path.join(DIST, "index.js"), "chat", "--tui", "--backend", "echo", ...rest);
      expect(run.status).toBe(1);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain("--tui opens the full screen, which needs a terminal");
    },
    90_000,
  );

  it("a file given with --attach is still answered as text", () => {
    const run = node(
      path.join(DIST, "index.js"),
      "chat",
      "--tui",
      "--backend",
      "echo",
      "--attach",
      path.join(DIST, "../package.json"),
      "say hi",
    );
    expect(run.stderr).not.toContain("needs a terminal");
    expect(run.stdout).toContain("say hi");
    expect(run.status).toBe(0);
  }, 90_000);

  it("a full screen that crashes exits 1", () => {
    const entry = pathToFileURL(path.join(DIST, "chat/tui/entry.js")).href;
    const run = node(
      "--input-type=module",
      "-e",
      `const { runChatTui } = await import(${JSON.stringify(entry)}); await runChatTui(["--demo"]);`,
    );
    expect(run.stdout).toContain("TUI-CRASH-001");
    expect(run.status).toBe(1);
  }, 90_000);
});
