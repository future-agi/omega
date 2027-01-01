import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createBaselineBashTools } from "./baseline-bash-tools.js";
import { createSshSandbox, LocalSandbox } from "./sandbox.js";
import {
  planTerminalExecCommand,
  shellLineArgs,
  SSH_RUN_COMMAND,
  sshCommandHeader,
  terminalExecSpawnArgv,
} from "./terminal-exec-command.js";
import type { JsonObject, Sandbox, ToolExecutionContext } from "./types.js";
import { windowsCommandSpawn } from "./windows-command-spawn.js";
import { routeWslProcess } from "./wsl.js";

const LINE = `npm test && echo "it's $HOME" | tail -1`;

describe("one line on every kind of machine", () => {
  const argvOn = (platform: NodeJS.Platform) =>
    terminalExecSpawnArgv(planTerminalExecCommand(LINE, [], platform));

  it("is the same shell line on Linux, macOS and Windows", () => {
    for (const platform of ["linux", "darwin", "win32"] as const)
      expect(argvOn(platform)).toEqual(["bash", "-lc", LINE]);
  });

  it("goes to the bash of Git on Windows, with the line untouched", () => {
    const bash = "C:\\Program Files\\Git\\bin\\bash.exe";
    const [command, ...args] = argvOn("win32");
    const spawned = windowsCommandSpawn(command!, args, {
      platform: "win32",
      env: { PATH: "C:\\Program Files\\Git\\cmd" },
      hostEnv: { SystemRoot: "C:\\Windows" },
      isFile: (file) => [bash, "C:\\Program Files\\Git\\cmd\\git.EXE"].includes(file),
    });
    expect(spawned).toEqual({ command: bash, args: ["-lc", LINE] });
  });

  it("goes to the shell of the distribution for a folder of WSL", () => {
    const [command, ...args] = argvOn("win32");
    const routed = routeWslProcess(
      command!,
      args,
      "\\\\wsl.localhost\\Ubuntu\\home\\me",
      {},
      {
        platform: "win32",
        hostCwd: "C:\\Windows",
      },
    );
    expect(routed).toMatchObject({
      command: "wsl.exe",
      args: ["-d", "Ubuntu", "--cd", "/home/me", "--exec", "bash", "-lc", LINE],
    });
  });

  it.skipIf(process.platform === "win32")("arrives whole on another machine over ssh", () => {
    // The account's shell there runs the fixed text; a program that prints its arguments stands for bash.
    const header = sshCommandHeader({
      argv: [
        process.execPath,
        "-e",
        "console.log(JSON.stringify(process.argv.slice(1)))",
        "--",
        ...argvOn("linux"),
      ],
      cwd: "/",
      token: "ab12",
    });
    const there = spawnSync("/bin/sh", ["-c", SSH_RUN_COMMAND], {
      input: header,
      encoding: "utf8",
    });
    expect(there.stderr).toMatch(/^omega-ssh ab12 \d+\n$/u);
    expect(JSON.parse(there.stdout)).toEqual(["bash", "-lc", LINE]);
  });
});

describe("a PowerShell line and the checks of the sandbox", () => {
  const inspect = (policy: object, line: string) =>
    new LocalSandbox({ mode: "local", root: tmpdir(), ...policy }).inspectCommand({
      command: "pwsh",
      args: [...shellLineArgs("pwsh", line)],
    });

  it("refuses a denied program and a protected file in it, and asks about every other line", async () => {
    expect(
      (await inspect({ commandDenylist: ["curl"] }, "echo x; curl http://localhost")).refusal,
    ).toMatch(/curl/u);
    expect(
      (await inspect({ antiLeak: { forbiddenPaths: [".env"] } }, "Get-Content .env")).refusal,
    ).toMatch(/\.env/u);
    const other = await inspect({ commandDenylist: ["curl"] }, "npm test");
    expect(other.refusal).toBeUndefined();
    expect(other.unresolved).not.toEqual([]);
  });
});

/** Run, output, exit code, time limit and stop, with the `shell` tool, on each target that this computer has. */
describe("the shell tool on each target", () => {
  let at: string;
  beforeAll(async () => {
    at = await realpath(await mkdtemp(path.join(tmpdir(), "omega-shell-targets-")));
    if (process.platform === "win32") return;
    // Stands for ssh: the remote command runs here, in a session of its own.
    await writeFile(
      path.join(at, "ssh.mjs"),
      `import { spawn } from "node:child_process";
const there = spawn("/bin/sh", ["-c", process.argv.at(-1)], { stdio: "inherit", detached: true });
there.on("exit", (code) => process.exit(code ?? 255));\n`,
    );
    await writeFile(
      path.join(at, "ssh"),
      `#!/bin/sh\nexec "${process.execPath}" "${path.join(at, "ssh.mjs")}" "$@"\n`,
    );
    await chmod(path.join(at, "ssh"), 0o755);
    vi.stubEnv("PATH", `${at}${path.delimiter}${process.env.PATH ?? ""}`);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await rm(at, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  const targets: [string, () => Sandbox][] = [
    [`this computer (${process.platform})`, () => new LocalSandbox({ mode: "local", root: at })],
    ...(process.platform === "win32"
      ? []
      : ([["another machine over ssh", () => createSshSandbox(`ssh://devbox${at}`)]] as [
          string,
          () => Sandbox,
        ][])),
  ];

  describe.each(targets)("%s", (name, open) => {
    const shell = async (
      command: string,
      more: JsonObject = {},
      signal?: AbortSignal,
    ): Promise<JsonObject> => {
      const tool = createBaselineBashTools().find((one) => one.name === "shell")!;
      const context = { sandbox: open(), ...(signal === undefined ? {} : { signal }) };
      return (await tool.execute(
        { command, ...more },
        context as unknown as ToolExecutionContext,
      )) as JsonObject;
    };
    const file = `late-${name.includes("ssh") ? "ssh" : "local"}.txt`;
    /** Starts a child that writes a file after two seconds, and tells when that child runs. */
    const LATE = `(sleep 2; echo late > ${file}) & echo started; wait`;

    it("runs a line and gives its output and exit code", async () => {
      expect(await shell("echo one two | wc -w; echo oops >&2; exit 3")).toMatchObject({
        exitCode: 3,
        timedOut: false,
        stdout: expect.stringMatching(/^\s*2\s*$/u),
        stderr: expect.stringMatching(/oops/u),
      });
    });

    it("ends the line and its children when its time is over, and when it is stopped", async () => {
      expect(await shell(LATE, { timeoutMs: 700 })).toMatchObject({
        timedOut: true,
        stdout: expect.stringMatching(/started/u),
      });
      const stop = new AbortController();
      setTimeout(() => stop.abort(), 700);
      expect(await shell(LATE, {}, stop.signal)).toMatchObject({ cancelled: true });
      await new Promise((resolve) => setTimeout(resolve, 2_300));
      await expect(readFile(path.join(at, file))).rejects.toThrow("ENOENT");
    }, 30_000);
  });
});
