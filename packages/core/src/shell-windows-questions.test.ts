/**
 * On Windows git, ssh and PowerShell ask for a password or a yes in a window that nobody sees from here. The command waited
 * there until its limit, and the model was told to try again with a longer one.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createBaselineBashTools } from "./baseline-bash-tools.js";
import { LocalSandbox } from "./sandbox.js";
import type {
  JsonObject,
  SandboxCommandResult,
  SandboxRunCommand,
  ToolExecutionContext,
} from "./types.js";

const platform = Object.getOwnPropertyDescriptor(process, "platform") ?? {};
const on = (value: string): void =>
  void Object.defineProperty(process, "platform", { ...platform, value });
afterEach(() => void Object.defineProperty(process, "platform", platform));

const LONGER = "re-run with a larger timeoutMs";
const NOBODY = {
  GIT_TERMINAL_PROMPT: "0",
  GCM_INTERACTIVE: "never",
  SSH_ASKPASS: "false",
  SSH_ASKPASS_REQUIRE: "force",
};

async function shell(
  command: string,
  answer: Partial<SandboxCommandResult> = {},
  sandbox: object = {},
) {
  const ran: SandboxRunCommand[] = [];
  const tool = createBaselineBashTools({
    shell: { name: "bash", executable: "bash", source: "default" },
  }).find(({ name }) => name === "shell");
  const context = {
    sandbox: {
      mode: "local",
      run: async (one: SandboxRunCommand) => {
        ran.push(one);
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false, ...answer };
      },
      ...sandbox,
    },
  } as unknown as ToolExecutionContext;
  return { ran, result: (await tool?.execute({ command }, context)) as JsonObject };
}

describe("on Windows", () => {
  it("git and ssh are told that nobody can answer; the command line stays as it is", async () => {
    on("win32");
    const { ran, result } = await shell("git push");
    expect(ran[0]).toMatchObject({ args: ["-lc", "git push"], env: NOBODY });
    expect(result).toMatchObject({ exitCode: 0, stderr: "" });
    expect(result).not.toHaveProperty("timeoutHint");
  });

  it("what the host of the sandbox has set itself stays", async () => {
    on("win32");
    const environmentOf = () => ({
      PATH: "x",
      ssh_askpass: "C:/tools/answer.exe",
      GCM_INTERACTIVE: "auto",
    });
    expect((await shell("git push", {}, { environmentOf })).ran[0]?.env).toEqual({
      GIT_TERMINAL_PROMPT: "0",
    });
  });

  it.each([
    [
      "git push",
      "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
      "password or a sign-in",
    ],
    [
      "git fetch",
      "fatal: Cannot prompt because user interactivity has been disabled.",
      "password or a sign-in",
    ],
    ["ssh me@host ls", "me@host: Permission denied (publickey,password).", "password or a sign-in"],
    ["ssh me@new ls", "Host key verification failed.", "host is not known here"],
    [
      "ssh me@old ls",
      "@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @\nHost key verification failed.",
      "only a person can tell",
    ],
  ])("%s: the failure says what a person has to do (%s)", async (command, stderr, says) => {
    on("win32");
    const { result } = await shell(command, { exitCode: 128, stderr });
    expect(String(result["stderr"]).startsWith(`${stderr}\n`)).toBe(true);
    expect(result["stderr"]).toContain(says);
    expect(result["stderr"]).toContain("Ask the person");
  });

  it.each([
    "powershell Get-Credential",
    'powershell.exe -NoProfile -Command "Get-Credential"',
    "pwsh -ExecutionPolicy Bypass -Command '$c = Get-Credential -UserName me -Message hi'",
    'cd app && powershell -c "Connect-Thing -Credential (Get-Credential)"',
  ])("is not started, because its window would wait for ever: %s", async (command) => {
    on("win32");
    const { ran, result } = await shell(command);
    expect(ran).toEqual([]);
    expect(result).toMatchObject({ exitCode: 1, timedOut: false });
    expect(result["stderr"]).toContain("Get-Credential asks for a password");
  });

  it.each([
    "powershell -NonInteractive -Command Get-Credential",
    'powershell -Command "Get-Help Get-Credential"',
    "powershell -Command \"Write-Output 'Get-Credential'\"",
    'powershell -Command "Get-Credential $saved"',
    "grep -rn Get-Credential scripts",
    "grep -rn powershell docs | grep Get-Credential",
    'powershell -Command "Get-Date"',
  ])("runs as before: %s", async (command) => {
    on("win32");
    expect((await shell(command)).ran).toHaveLength(1);
  });

  it.each([
    ["my-tool login", { stdout: "Password for me: " }],
    ["ssh-keygen -f k", { stderr: "Enter passphrase (empty for no passphrase): " }],
    ["npx thing", { stdout: "Ok to proceed? (y/n) " }],
  ])(
    "a command that waited for an answer is not told to wait longer: %s",
    async (command, printed) => {
      on("win32");
      const { result } = await shell(command, { exitCode: 1, timedOut: true, ...printed });
      expect(result["timeoutHint"]).toContain("waiting for an answer");
      expect(result["timeoutHint"]).not.toContain(LONGER);
    },
  );

  it("a silent git or ssh may have waited for a sign-in: that comes before more time", async () => {
    on("win32");
    for (const command of ["git -C app push", "cd x && ssh host uptime"]) {
      const { result } = await shell(command, { exitCode: 1, timedOut: true });
      expect(result["timeoutHint"]).toContain("sign in once");
      expect(result["timeoutHint"]).not.toContain(LONGER);
    }
  });

  it.each([
    ["pnpm build", {}],
    ["git push", { stderr: "Writing objects:  12% (30/250)" }],
    ["git status", {}],
  ])("a slow command still gets the advice to use a longer limit: %s", async (command, printed) => {
    on("win32");
    const { result } = await shell(command, { exitCode: 1, timedOut: true, ...printed });
    expect(result["timeoutHint"]).toContain(LONGER);
  });
});

it.each([
  ["another system", "linux", { mode: "local" }],
  ["a container on Windows", "win32", { mode: "docker" }],
])("%s: nothing changes", async (_name, system, sandbox) => {
  on(system);
  const stderr = "Host key verification failed.";
  const { ran, result } = await shell("ssh me@new ls", { exitCode: 255, stderr }, sandbox);
  expect(ran[0]).not.toHaveProperty("env");
  expect(result["stderr"]).toBe(stderr);
  expect((await shell("powershell Get-Credential", {}, sandbox)).ran).toHaveLength(1);
});

it.skipIf(process.platform === "win32")(
  "a real sandbox starts a line with these variables and asks nobody about them",
  async () => {
    const sandbox = new LocalSandbox(process.cwd());
    const line = {
      command: "bash",
      args: ["-lc", 'git --version >/dev/null; echo "$SSH_ASKPASS $GIT_TERMINAL_PROMPT"'],
      env: NOBODY,
    };
    expect(await sandbox.inspectCommand(line)).toEqual(
      await sandbox.inspectCommand({ ...line, env: {} }),
    );
    expect((await sandbox.run(line)).stdout).toBe("false 0\n");
  },
);
