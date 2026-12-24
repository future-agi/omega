import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBaselineBashTools } from "./baseline-bash-tools.js";
import { LocalSandbox } from "./sandbox.js";
import { resolveShell } from "./shell-resolution.js";
import type { ToolExecutionContext } from "./types.js";
import {
  windowsBash,
  windowsCommandSpawn,
  windowsMissingCommandMessage,
  type WindowsSpawnHost,
} from "./windows-command-spawn.js";

const NODE = "C:\\Program Files\\nodejs";
const GIT = "C:\\Program Files\\Git";

function host(
  files: readonly string[],
  folders: readonly string[],
  hostEnv: NodeJS.ProcessEnv = {},
): WindowsSpawnHost {
  const known = new Set(files.map((file) => file.toLowerCase()));
  return {
    platform: "win32",
    env: { Path: folders.join(";") },
    hostEnv: { SystemRoot: "C:\\Windows", ProgramFiles: "C:\\Program Files", ...hostEnv },
    isFile: (candidate) => known.has(candidate.toLowerCase()),
  };
}

const missing = Object.assign(new Error("spawn bash ENOENT"), { code: "ENOENT" });

describe("windowsCommandSpawn", () => {
  it("runs the bash of Git for Windows, whose installer puts only git on PATH", () => {
    const found = host([`${GIT}\\cmd\\git.exe`, `${GIT}\\bin\\bash.exe`], [NODE, `${GIT}\\cmd`]);
    expect(windowsCommandSpawn("bash", ["-lc", "ls | wc -l"], found)).toEqual({
      command: `${GIT}\\bin\\bash.exe`,
      args: ["-lc", "ls | wc -l"],
    });
  });

  it("finds Git for Windows in another folder, in Program Files and in a one-person install", () => {
    const other = "D:\\tools\\Git";
    expect(
      windowsCommandSpawn(
        "bash",
        [],
        host([`${other}\\cmd\\git.exe`, `${other}\\bin\\bash.exe`], [`${other}\\cmd`]),
      ).command,
    ).toBe(`${other}\\bin\\bash.exe`);
    expect(windowsCommandSpawn("bash", [], host([`${GIT}\\bin\\bash.exe`], [NODE])).command).toBe(
      `${GIT}\\bin\\bash.exe`,
    );
    const local = "C:\\Users\\dev\\AppData\\Local";
    expect(
      windowsCommandSpawn(
        "bash",
        [],
        host([`${local}\\Programs\\Git\\bin\\bash.exe`], [NODE], { LOCALAPPDATA: local }),
      ).command,
    ).toBe(`${local}\\Programs\\Git\\bin\\bash.exe`);
  });

  it("keeps a bash that is on PATH, and every program Windows starts by itself", () => {
    const files = [
      "C:\\msys\\bash.exe",
      `${GIT}\\bin\\bash.exe`,
      `${NODE}\\node.exe`,
      "C:\\early\\node.cmd",
    ];
    const found = host(files, ["C:\\early", "C:\\msys", NODE]);
    expect(windowsCommandSpawn("bash", ["-lc", "ls"], found)).toEqual({
      command: "bash",
      args: ["-lc", "ls"],
    });
    expect(windowsCommandSpawn("node", ["-v"], found)).toEqual({ command: "node", args: ["-v"] });
  });

  it("runs npm, a .cmd file, through the cmd.exe of Windows with every argument quoted", () => {
    const found = host([`${NODE}\\npm.cmd`, `${NODE}\\npm`], [NODE]);
    const plan = windowsCommandSpawn("npm", ["test", "a&calc"], found);
    expect(plan.command).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(plan.windowsVerbatimArguments).toBe(true);
    expect(plan.args.at(-1)).toBe(`""${NODE}\\npm.CMD" "test" "a&calc""`);
  });

  it("never turns a path or a name with an extension into a .cmd file", () => {
    const found = host([`${NODE}\\npm.cmd`, "C:\\work\\npm.cmd"], [NODE]);
    for (const command of ["npm.cmd", ".\\npm", "C:\\work\\npm", "nothing"]) {
      expect(windowsCommandSpawn(command, ["test"], found)).toEqual({ command, args: ["test"] });
    }
  });
});

describe("windowsBash", () => {
  it("keeps the bash that is first on PATH, WSL's too, as people may have chosen it", () => {
    const folder = "C:\\WINDOWS\\system32";
    const files = [`${folder}\\bash.exe`, `${GIT}\\bin\\bash.exe`];
    expect(windowsBash(host(files, [folder, NODE]))).toBe("bash");
    expect(windowsBash(host(files.slice(0, 1), [folder, NODE]))).toBe("bash");
  });

  it("finds none when there is none", () => {
    expect(windowsBash(host([`${GIT}\\cmd\\git.exe`], [`${GIT}\\cmd`]))).toBeUndefined();
  });
});

describe("windowsMissingCommandMessage", () => {
  it("says that bash is missing and how to install it", () => {
    expect(
      windowsMissingCommandMessage("bash", ["-lc", "ls"], missing, host([], [NODE])),
    ).toContain("winget install --id Git.Git");
    // The bash is there, so what is missing is something else (the folder the command runs in).
    expect(
      windowsMissingCommandMessage(
        "bash",
        ["-lc", "ls"],
        missing,
        host([`${GIT}\\bin\\bash.exe`], []),
      ),
    ).toBeUndefined();
  });

  it("gives the cmd line for a word of cmd, and nothing for other names or failures", () => {
    expect(windowsMissingCommandMessage("dir", ["src"], missing, host([], []))).toBe(
      "dir is a word of cmd, not a program. Run it as: cmd /c dir src",
    );
    expect(windowsMissingCommandMessage("nothing", [], missing, host([], []))).toBeUndefined();
    expect(
      windowsMissingCommandMessage("dir", [], new Error("spawn EPERM"), host([], [])),
    ).toBeUndefined();
  });
});

describe.runIf(process.platform === "win32")("the local sandbox on Windows", () => {
  it("runs a shell line and npm, and ends everything a stopped command started", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-windows-spawn-"));
    try {
      const sandbox = new LocalSandbox({ mode: "local", root, allowCommands: ["bash", "npm"] });
      expect(
        await sandbox.run({ command: "bash", args: ["-lc", "echo one two | wc -w"] }),
      ).toMatchObject({ exitCode: 0, stdout: expect.stringMatching(/^\s*2\s*$/) });
      expect(await sandbox.run({ command: "npm", args: ["--version"] })).toMatchObject({
        exitCode: 0,
        stdout: expect.stringMatching(/^\d+\./),
      });
      await writeFile(
        path.join(root, "late.mjs"),
        'import { writeFileSync } from "node:fs"; setTimeout(() => writeFileSync("late.txt", ""), 5000);',
      );
      expect(
        await sandbox.run({
          command: "bash",
          args: ["-lc", "node late.mjs; echo end"],
          timeoutMs: 2_000,
        }),
      ).toMatchObject({ timedOut: true });
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      expect(existsSync(path.join(root, "late.txt"))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  }, 60_000);
});

describe.runIf(process.platform === "win32")("the shell tool on Windows", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("runs a line with the bash of Git for Windows, which is not on PATH", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-windows-shell-"));
    try {
      const folders = (process.env.PATH ?? "").split(";");
      const noBash = folders.filter((folder) => !existsSync(path.join(folder, "bash.exe")));
      vi.stubEnv("PATH", noBash.join(";"));
      vi.stubEnv("OMEGA_SHELL", undefined);
      const shell = createBaselineBashTools().find((tool) => tool.name === "shell");
      const sandbox = new LocalSandbox({ mode: "local", root, allowCommands: ["bash", "wc"] });
      expect(
        await shell?.execute({ command: "echo one two | wc -w" }, {
          sandbox,
        } as ToolExecutionContext),
      ).toMatchObject({ exitCode: 0, stdout: expect.stringMatching(/^\s*2\s*$/) });
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  }, 60_000);

  it("says how to install bash when there is none, and refuses a named shell that is not there", () => {
    vi.stubEnv("ProgramFiles", "C:\\no-such-folder");
    vi.stubEnv("LOCALAPPDATA", "C:\\no-such-folder");
    expect(() => resolveShell({ env: { PATH: "" } })).toThrow("winget install --id Git.Git");
    vi.unstubAllEnvs();
    expect(() => resolveShell({ env: { OMEGA_SHELL: "C:\\no-such-folder\\bash.exe" } })).toThrow(
      "from OMEGA_SHELL was not found or is not executable",
    );
  });
});
