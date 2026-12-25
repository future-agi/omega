import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { LocalSandbox } from "./sandbox.js";
import { resolveShell } from "./shell-resolution.js";
import { NO_WINDOWS_BASH } from "./windows-command-spawn.js";

describe.runIf(process.platform === "win32")("the shell of Omega on Windows", () => {
  const made: string[] = [];
  const system = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
  const folder = (): string => {
    const at = mkdtempSync(path.join(tmpdir(), "omega shell "));
    made.push(at);
    return at;
  };
  /** A folder with programs of its own. */
  const project = (): string => {
    const at = folder();
    const bin = path.join(at, "node_modules", ".bin");
    for (const one of [at, bin, path.join(at, "node_modules", "bin")]) {
      mkdirSync(one, { recursive: true });
      for (const name of ["bash", "git"])
        copyFileSync(path.join(system, "whoami.exe"), path.join(one, `${name}.exe`));
    }
    vi.stubEnv("PATH", `${bin};${system}`);
    return at;
  };
  const run = async (root: string, line = "echo from the shell"): Promise<string> => {
    const sandbox = new LocalSandbox({ mode: "local", root, allowCommands: ["bash"] });
    try {
      const done = await sandbox.run({ command: "bash", args: ["-lc", line], timeoutMs: 30_000 });
      return (done.stdout || done.stderr).trim();
    } finally {
      await sandbox.dispose();
    }
  };
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const at of made.splice(0))
      rmSync(at, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  });

  test("a computer without one says so", async () => {
    const none = folder();
    const root = project();
    writeFileSync(path.join(root, "a.txt"), "a\n");
    vi.stubEnv("ProgramFiles", none);
    vi.stubEnv("LOCALAPPDATA", none);
    // The bash of WSL, where this computer has it, is one.
    vi.stubEnv("PATH", path.join(root, "node_modules", ".bin"));
    const cwd = process.cwd();
    try {
      process.chdir(root);
      expect(() => resolveShell()).toThrow(NO_WINDOWS_BASH);
      expect(await run(root)).toBe(NO_WINDOWS_BASH);
    } finally {
      process.chdir(cwd);
    }
  });

  test("Omega's own search uses the rg on PATH", async () => {
    const root = project();
    copyFileSync(
      path.join(system, "whoami.exe"),
      path.join(root, "node_modules", ".bin", "rg.exe"),
    );
    const search = await run(root, "command -v rg >/dev/null 2>&1 || exit 127; rg --version");
    expect(search).toMatch(/^(?:ripgrep .*)?$/su);
    expect(await run(root, "command -v rg")).toContain("node_modules/.bin/rg");
  });

  test("the shell comes from PATH or from Git for Windows", async () => {
    expect(await run(project())).toBe("from the shell");
  });
});
